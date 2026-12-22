import { fiscalNow } from './FiscalClock';
import type { Transaction } from '../../types';
import { createUuid } from '../../utils/uuid';
import { assertReturnPreparation, assertReturnAdmission, buildReturnSource, returnWireTransaction, returnContract, returnFiscalTime, returnJSON, sameReturn, returnNeed, type ReturnAttempt } from '../fiscal/FiscalReturnV1';
import { fiscalWorkflowScopeKey, type FiscalWorkflowCheckoutV2, type FiscalWorkflowScope } from '../fiscal/FiscalWorkflowV2Types';
import type { DurableDocumentMutation, FinancialCommitInput } from './DatabaseAdapter';
import { planFinancialNumbers } from './FinancialNumberReservation';
import { assertRetirementHasNoEffects } from './FiscalWorkflowRetirementStore';
import { financialIdentity } from './LargeMasterSyncV3FinancialRetention';
import { settleOriginalReturnAnnulment } from '../fiscal/ReturnFiscalState';
import { assertSealedReturnOriginalLines } from '../fiscal/RetainedReturnLine';
type SQL = {
    query: (sql: string, values?: any[]) => Promise<{
        values?: any[];
    }>;
    run: (sql: string, values?: any[], transaction?: boolean) => Promise<any>;
};

function readReturnWithFiscalClock(sql: SQL, column: 'id' | 'transaction_id', value: string) {
    return sql.query(`SELECT attempt.data, allocation.authorization_id, allocation.server_offset_ms AS fiscal_offset_ms
      FROM pos_fiscal_return_attempts_v1 attempt
      LEFT JOIN pos_offline_fiscal_allocations_v2 allocation
        ON allocation.authorization_id = json_extract(attempt.data,'$.checkout.allocation.authorizationId') AND allocation.revoked = 0
      WHERE attempt.${column}=?`, [value]);
}
export const FISCAL_RETURN_SCHEMA = `
CREATE TABLE IF NOT EXISTS pos_fiscal_return_attempts_v1(id TEXT PRIMARY KEY,slot TEXT NOT NULL UNIQUE,transaction_id TEXT UNIQUE,data TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN('WAITING_AUTHORITY','PREPARING','PREPARED','SEALED','COMMITTED')));
CREATE TRIGGER IF NOT EXISTS pos_return_phase_v1 BEFORE UPDATE ON pos_fiscal_return_attempts_v1
WHEN (CASE NEW.phase WHEN 'WAITING_AUTHORITY' THEN 0 WHEN 'PREPARING' THEN 1 WHEN 'PREPARED' THEN 2 WHEN 'SEALED' THEN 3 ELSE 4 END)<(CASE OLD.phase WHEN 'WAITING_AUTHORITY' THEN 0 WHEN 'PREPARING' THEN 1 WHEN 'PREPARED' THEN 2 WHEN 'SEALED' THEN 3 ELSE 4 END)
OR NEW.phase IN('PREPARING','PREPARED','SEALED','COMMITTED') AND json_extract(NEW.data,'$.commandBytes') IS NULL
OR NEW.phase IN('PREPARED','SEALED','COMMITTED') AND json_extract(NEW.data,'$.preparation') IS NULL
OR NEW.phase IN('SEALED','COMMITTED') AND (json_extract(NEW.data,'$.source') IS NULL OR json_extract(NEW.data,'$.localCommittedAt') IS NULL)
BEGIN SELECT RAISE(ABORT,'FISCAL_RETURN_PHASE_CONFLICT');END;
CREATE TRIGGER IF NOT EXISTS pos_return_settlement_selection_v1 BEFORE UPDATE ON pos_fiscal_return_attempts_v1 WHEN json_extract(OLD.data,'$.settlementSelection') IS NOT NULL AND json_extract(OLD.data,'$.settlementSelection') IS NOT json_extract(NEW.data,'$.settlementSelection') BEGIN SELECT RAISE(ABORT,'FISCAL_RETURN_IDEMPOTENCY_CONFLICT');END;
CREATE TRIGGER IF NOT EXISTS pos_return_digest_proof_v1 BEFORE UPDATE ON pos_fiscal_return_attempts_v1
WHEN json_extract(OLD.data,'$.preparationDigestProof') IS NOT NULL AND json_extract(OLD.data,'$.preparationDigestProof') IS NOT json_extract(NEW.data,'$.preparationDigestProof')
BEGIN SELECT RAISE(ABORT,'FISCAL_RETURN_DIGEST_WIRE_CONFLICT');END;
CREATE TRIGGER IF NOT EXISTS pos_return_no_delete_v1 BEFORE DELETE ON pos_fiscal_return_attempts_v1 BEGIN SELECT RAISE(ABORT,'FISCAL_RETURN_RECOVERY_REQUIRED');END;
DROP TRIGGER IF EXISTS pos_return_replacement_operation_v1;
CREATE TRIGGER pos_return_replacement_operation_v1 BEFORE UPDATE ON pos_fiscal_return_attempts_v1
WHEN json_extract(OLD.data,'$.replacementOperationId') IS NOT json_extract(NEW.data,'$.replacementOperationId')
AND (NEW.phase<>'WAITING_AUTHORITY' OR OLD.phase<>'WAITING_AUTHORITY'
 OR json_extract(NEW.data,'$.replacementOperationId') IS NULL
 OR json_extract(OLD.data,'$.checkout') IS NOT NULL OR json_extract(OLD.data,'$.commandBytes') IS NOT NULL
 OR (json_extract(OLD.data,'$.replacementOperationId') IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM pos_fiscal_pending_numbers_v2 p JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id
  WHERE p.state='ABANDONED' AND substr(p.ncf,1,3)='E34'
   AND json_extract(c.checkout_json,'$.operationId')=json_extract(OLD.data,'$.replacementOperationId')
 )))
BEGIN SELECT RAISE(ABORT,'FISCAL_RETURN_IDENTITY_CONFLICT');END;
CREATE TRIGGER IF NOT EXISTS pos_return_identity_v1 BEFORE UPDATE ON pos_fiscal_return_attempts_v1
WHEN OLD.id<>NEW.id OR OLD.slot<>NEW.slot OR OLD.transaction_id IS NOT NULL AND OLD.transaction_id IS NOT NEW.transaction_id
OR json_extract(OLD.data,'$.intent')<>json_extract(NEW.data,'$.intent') OR json_extract(OLD.data,'$.scope')<>json_extract(NEW.data,'$.scope')
OR json_extract(OLD.data,'$.operationId')<>json_extract(NEW.data,'$.operationId') OR json_extract(OLD.data,'$.paymentIds')<>json_extract(NEW.data,'$.paymentIds')
OR json_extract(OLD.data,'$.financialEventId')<>json_extract(NEW.data,'$.financialEventId') OR json_extract(OLD.data,'$.paymentEventId')<>json_extract(NEW.data,'$.paymentEventId')
OR json_extract(OLD.data,'$.commandBytes') IS NOT NULL AND json_extract(OLD.data,'$.commandBytes') IS NOT json_extract(NEW.data,'$.commandBytes')
OR json_extract(OLD.data,'$.preparation') IS NOT NULL AND json_extract(OLD.data,'$.preparation') IS NOT json_extract(NEW.data,'$.preparation')
OR json_extract(OLD.data,'$.localCommittedAt') IS NOT NULL AND json_extract(OLD.data,'$.localCommittedAt') IS NOT json_extract(NEW.data,'$.localCommittedAt')
OR json_extract(OLD.data,'$.checkout') IS NOT NULL AND json_extract(OLD.data,'$.checkout') IS NOT json_extract(NEW.data,'$.checkout')
OR json_extract(OLD.data,'$.source') IS NOT NULL AND json_extract(OLD.data,'$.source') IS NOT json_extract(NEW.data,'$.source')
OR OLD.phase='COMMITTED' AND OLD.data<>NEW.data BEGIN SELECT RAISE(ABORT,'FISCAL_RETURN_IDENTITY_CONFLICT');END;
`;
export class NativeFiscalReturnStore {
    constructor(private connection: () => SQL, private locked: <T>(work: () => Promise<T>) => Promise<T>, private transaction: <T>(work: () => Promise<T>) => Promise<T>) { }
    private async read(column: string, value: string) { const r = (await this.connection().query(`SELECT data FROM pos_fiscal_return_attempts_v1 WHERE ${column}=?`, [value])).values?.[0]; return r ? JSON.parse(r.data) as ReturnAttempt : null; }
    get(id: string) { return this.locked(() => this.read('id', id)); }
    byTransaction(id: string) { return this.locked(() => this.read('transaction_id', id)); }
    /** Committed returns are idempotent ACK replays: boot recovery re-runs settlement/sync projection. */
    committed() {
        return this.locked(async () => {
            const rows = (await this.connection().query("SELECT data FROM pos_fiscal_return_attempts_v1 WHERE phase='COMMITTED'")).values || [];
            return rows.map(row => JSON.parse(row.data) as ReturnAttempt);
        });
    }
    active(scope: FiscalWorkflowScope, originalId: string) {
        return this.locked(async () => {
            const rows = (await this.connection().query("SELECT data FROM pos_fiscal_return_attempts_v1 r WHERE json_extract(json_extract(data,'$.intent'),'$.originalId')=? AND NOT EXISTS(SELECT 1 FROM pos_fiscal_checkouts_v2 c WHERE c.transaction_id=r.transaction_id AND c.phase='ACKNOWLEDGED')", [originalId])).values || [];
            const pending = rows.map(r => JSON.parse(r.data) as ReturnAttempt).filter(a => sameReturn(a.scope, scope));
            returnNeed(pending.length <= 1, 'FISCAL_RETURN_RECOVERY_REQUIRED');
            return pending[0] || null;
        });
    }
    releaseUnsubmittedReturn(scope: FiscalWorkflowScope, expected: FiscalWorkflowCheckoutV2) {
        return this.transaction(async () => {
            const sql = this.connection();
            const scopeKey = fiscalWorkflowScopeKey(scope);
            const row = (await sql.query(`SELECT c.checkout_json, p.state AS claim_state, p.ncf, p.transaction_id
                FROM pos_fiscal_checkout_current_v2 active
                JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=active.checkout_id
                JOIN pos_fiscal_pending_numbers_v2 p ON p.checkout_id=c.checkout_id
                WHERE active.scope_key=? AND c.scope_key=? AND c.checkout_id=? AND c.phase='PREPARED'`,
                [scopeKey, scopeKey, expected.checkoutId])).values?.[0];
            returnNeed(row?.claim_state === 'PREPARED' && row.ncf === expected.allocation?.ncf &&
                row.transaction_id === expected.transactionId && sameReturn(JSON.parse(row.checkout_json), expected) &&
                expected.phase === 'PREPARED' && expected.allocation?.ncfType === 'E34' &&
                Array.isArray(expected.paymentIds) && !expected.paymentIds.length && !expected.offlineEffectAt,
                'FISCAL_RETURN_RECOVERY_REQUIRED');
            const matches = (await sql.query(`SELECT data FROM pos_fiscal_return_attempts_v1
                WHERE coalesce(json_extract(data,'$.replacementOperationId'),json_extract(data,'$.operationId'))=?`,
                [expected.operationId])).values || [];
            const attempt = matches.length === 1 ? JSON.parse(matches[0].data) as ReturnAttempt : null;
            const originalId = JSON.parse(expected.cartIdentity).originalTransactionId;
            returnNeed(attempt?.phase === 'WAITING_AUTHORITY' && sameReturn(attempt.scope, scope)
                && !attempt.checkout && !attempt.commandBytes && !attempt.preparation && !attempt.localCommittedAt
                && typeof originalId === 'string' && originalId.length > 0 && JSON.parse(attempt.intent).originalId === originalId,
                'FISCAL_RETURN_RECOVERY_REQUIRED');

            // A RETURN command must be durable before the ERP request. An unsubmitted
            // reservation can release only its number claim and current pointer.
            await assertRetirementHasNoEffects(sql, { checkoutId: expected.checkoutId,
                transactionId: expected.transactionId, permitId: expected.checkoutId }, { targetedQueues: true });
            await sql.run("UPDATE pos_fiscal_pending_numbers_v2 SET state='ABANDONED' WHERE checkout_id=? AND state='PREPARED'", [expected.checkoutId], false);
            await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=? AND checkout_id=?', [scopeKey, expected.checkoutId], false);
            const replacement = { ...attempt!, replacementOperationId: createUuid() };
            await sql.run("UPDATE pos_fiscal_return_attempts_v1 SET data=? WHERE id=? AND phase='WAITING_AUTHORITY'",
                [JSON.stringify(replacement), attempt!.id], false);
        });
    }
    acknowledgeApplied(eventId: string) {
        return this.transaction(async () => {
            const row = (await this.connection().query("SELECT data FROM pos_fiscal_return_attempts_v1 WHERE phase='COMMITTED' AND (json_extract(data,'$.financialEventId')=? OR json_extract(data,'$.paymentEventId')=?)", [eventId, eventId])).values?.[0];
            if (!row)
                return;
            const a = JSON.parse(row.data) as ReturnAttempt;
            const ids = [a.financialEventId, ...(a.preparation!.returnSnapshot.paymentCommands.length ? [a.paymentEventId] : [])];
            for (const id of ids) {
                const event = (await this.connection().query('SELECT status,payload_json FROM sync_outbox_v2 WHERE event_id=?', [id])).values?.[0];
                if (event?.status !== 'APPLIED_ERP')
                    return;
                returnNeed(sameReturn(JSON.parse(event.payload_json).fiscalReturnContract, returnContract(a)), 'FISCAL_RETURN_ACK_CONFLICT');
            }
            // The original sale stays non-annulled until this ERP ACK; now the durable intention applies.
            const originalId = a.preparation!.originalReference.transactionId;
            for (const collection of ['transactions', 'transactionHistory']) {
                const originalRow = (await this.connection().query('SELECT data FROM documents WHERE collection_name=? AND doc_id=?', [collection, originalId])).values?.[0];
                if (!originalRow) continue;
                const original = JSON.parse(originalRow.data);
                let settled = settleOriginalReturnAnnulment(original);
                if (settled === original && original.status === 'COMPLETED') {
                    // Older builds committed the NC without persisting the local hold. The ACK gate above
                    // already proved NC+PAYMENT APPLIED_ERP, so the annulment is safe to apply now.
                    const refunded = Number(a.preparation!.returnSnapshot.total) >= Number(original.total);
                    settled = { ...original, status: refunded ? 'REFUNDED' : 'PARTIAL_REFUND' };
                }
                if (settled !== original) await this.connection().run('UPDATE documents SET data=? WHERE collection_name=? AND doc_id=?', [JSON.stringify(settled), collection, originalId], false);
            }
            const current = (await this.connection().query('SELECT checkout_json FROM pos_fiscal_checkouts_v2 WHERE checkout_id=?', [a.checkout!.checkoutId])).values?.[0];
            const checkout = current && JSON.parse(current.checkout_json);
            returnNeed(checkout && ['COMMITTED', 'ACKNOWLEDGED'].includes(checkout.phase), 'FISCAL_RETURN_COMMIT_RECEIPT_REQUIRED');
            checkout.phase = 'ACKNOWLEDGED';
            await this.connection().run("UPDATE pos_fiscal_checkouts_v2 SET phase='ACKNOWLEDGED',checkout_json=? WHERE checkout_id=?", [JSON.stringify(checkout), checkout.checkoutId], false);
            await this.connection().run("UPDATE documents SET data=json_set(data,'$.syncStatus','APPLIED_ERP') WHERE collection_name IN('transactions','transactionHistory') AND doc_id=?", [checkout.transactionId], false);
            const customerId=a.preparation!.returnSnapshot.settlement?.customerId;
            if(customerId){const request={id:`RETURN-${checkout.transactionId}`,transactionId:checkout.transactionId,scope:a.scope,customerId,state:'PENDING'};
                await this.connection().run("INSERT OR IGNORE INTO documents(collection_name,doc_id,data,sort_order,updatedAt)VALUES('fiscalReturnProjectionRequests',?,?,0,?)",[request.id,JSON.stringify(request),new Date().toISOString()],false);}

        });
    }
    fence(id: string) {
        return this.transaction(async () => {
            const attempt = (await readReturnWithFiscalClock(this.connection(), 'id', id)).values?.[0];
            const a = attempt && JSON.parse(attempt.data) as ReturnAttempt;
            returnNeed(a?.phase === 'SEALED' && a.preparation && a.admission, 'FISCAL_RETURN_PREPARATION_REQUIRED');
            returnNeed(Number.isSafeInteger(attempt.fiscal_offset_ms), 'FISCAL_RETURN_AUTHORITY_REQUIRED');
            const fiscalTime = returnFiscalTime(a!.preparation!, await fiscalNow(this.connection(),'allocation:'+attempt.authorization_id,attempt.fiscal_offset_ms));
            assertReturnAdmission(a!.admission.capability, a!.scope, a!.preparation, fiscalTime);
            const row = (await this.connection().query('SELECT checkout_json FROM pos_fiscal_checkouts_v2 WHERE checkout_id=?', [a!.checkout!.checkoutId])).values?.[0];
            const checkout = row && JSON.parse(row.checkout_json);
            returnNeed(checkout && ['PREPARED', 'EFFECT_POSSIBLE'].includes(checkout.phase) && checkout.transactionId === a!.preparation!.transactionId && checkout.operationId === (a!.replacementOperationId ?? a!.operationId) && checkout.offlineSaleDate === a!.checkout!.offlineSaleDate, 'FISCAL_RETURN_CHECKOUT_CONFLICT');
            checkout.phase = 'EFFECT_POSSIBLE';
            checkout.paymentIds = a!.preparation!.returnSnapshot.paymentCommands.map((p: any) => p.id);
            checkout.offlineEffectAt = checkout.offlineEffectAt || a!.localCommittedAt;
            await this.connection().run("UPDATE pos_fiscal_pending_numbers_v2 SET state='EFFECT_POSSIBLE' WHERE checkout_id=? AND state IN('PREPARED','EFFECT_POSSIBLE')", [checkout.checkoutId], false);
            await this.connection().run("UPDATE pos_fiscal_checkouts_v2 SET phase='EFFECT_POSSIBLE',checkout_json=? WHERE checkout_id=?", [JSON.stringify(checkout), checkout.checkoutId], false);
        });
    }
    begin(slot: string, intent: string, scope: FiscalWorkflowScope, paymentCount: number) {
        return this.transaction(async () => {
            const prior = await this.read('slot', slot);
            if (prior) {
                returnNeed(prior.intent === intent && sameReturn(prior.scope, scope), 'FISCAL_RETURN_IDEMPOTENCY_CONFLICT');
                return prior;
            }
            const attempt: ReturnAttempt = { id: createUuid(), slot, scope, intent, operationId: createUuid(), financialEventId: createUuid(), paymentEventId: createUuid(), paymentIds: Array.from({ length: paymentCount }, () => createUuid()), phase: 'WAITING_AUTHORITY' };
            await this.connection().run('INSERT INTO pos_fiscal_return_attempts_v1 VALUES(?,?,NULL,?,?)', [attempt.id, slot, JSON.stringify(attempt), attempt.phase], false);
            return attempt;
        });
    }
    save(expected: ReturnAttempt, next: ReturnAttempt) {
        return this.transaction(async () => {
            returnNeed(next.id === expected.id, 'FISCAL_RETURN_IDEMPOTENCY_CONFLICT');
            const current = await this.read('id', expected.id);
            returnNeed(sameReturn(current, expected), 'FISCAL_RETURN_IDEMPOTENCY_CONFLICT');
            await this.connection().run('UPDATE pos_fiscal_return_attempts_v1 SET transaction_id=?,data=?,phase=? WHERE id=?', [next.checkout?.transactionId || null, JSON.stringify(next), next.phase, next.id], false);
            return next;
        });
    }
}
/** Runs INSIDE the existing native financial transaction. All assertions precede durable publication. */
export async function consumeNativeFiscalReturn(sql: SQL, input: FinancialCommitInput): Promise<DurableDocumentMutation | undefined> {
    const events = [input.outboxEvent, ...(input.additionalOutboxEvents || [])];
    const source = input.documents.find(x => x.collectionName === 'transactions' && x.document.documentType === 'REFUND' && x.document.ncfType === 'E34' && !x.document.articleFormatWire);
    if (!source)
        return;
    const rows = (await readReturnWithFiscalClock(sql, 'transaction_id', source.document.id)).values || [];
    returnNeed(rows.length === 1, 'FISCAL_RETURN_PREPARATION_REQUIRED');
    const a = JSON.parse(rows[0].data) as ReturnAttempt;
    returnNeed(a.phase === 'SEALED' && a.source && a.preparation && a.localCommittedAt && a.admission, 'FISCAL_RETURN_PREPARATION_REQUIRED');
    await assertReturnPreparation(a.preparation!, a);
    const deviceNow = Date.now(), fiscalOffset = rows[0].fiscal_offset_ms;
    returnNeed(Number.isSafeInteger(fiscalOffset), 'FISCAL_RETURN_AUTHORITY_REQUIRED');
    assertReturnAdmission(a.admission.capability, a.scope, a.preparation, returnFiscalTime(a.preparation!, await fiscalNow(sql,'allocation:'+rows[0].authorization_id,fiscalOffset)));
    const admissionAge = deviceNow - Date.parse(a.admission.checkedAt);
    returnNeed(admissionAge >= 0 && admissionAge < 15000, 'FISCAL_RETURN_ADMISSION_EXPIRED');
    const local = Date.parse(a.localCommittedAt!), p = a.preparation!;
    const civil = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santo_Domingo' }).format(n);
    returnNeed(Date.parse(p.preparedAt) <= local && local <= Date.parse(p.expiresAt) && Date.parse(a.checkout!.offlineSaleDate!) <= local && civil(local) === civil(Date.parse(a.checkout!.offlineSaleDate!)), 'FISCAL_RETURN_LOCAL_COMMIT_TIME_REQUIRED');
    const originalRow = (await sql.query("SELECT collection_name,data FROM documents WHERE collection_name IN('transactions','transactionHistory') AND doc_id=? ORDER BY CASE collection_name WHEN 'transactions' THEN 0 ELSE 1 END LIMIT 1", [p.originalReference.transactionId])).values?.[0];
    returnNeed(originalRow, 'FISCAL_RETURN_ORIGINAL_REQUIRED');
    const original = JSON.parse(originalRow.data);
    assertSealedReturnOriginalLines(original, source.document as Transaction, p);
    const intent = JSON.parse(a.intent), expected = buildReturnSource(a, original, intent.seriesId, intent.user);
    const withoutNumber = (t: any) => ({ ...t, displayId: undefined, seriesNumber: undefined, globalSequence: undefined });
    returnNeed(financialIdentity(withoutNumber(source.document)) === financialIdentity(withoutNumber(a.source)) && financialIdentity(withoutNumber(source.document)) === financialIdentity(withoutNumber(expected)), 'FISCAL_RETURN_SOURCE_MISMATCH');
    const seriesRow = (await sql.query("SELECT data FROM documents WHERE collection_name='internalSequences' AND doc_id=?", [source.document.seriesId])).values?.[0];
    const series = seriesRow && JSON.parse(seriesRow.data);
    const number = planFinancialNumbers({ seriesId: source.document.seriesId, documentType: 'REFUND', global: false }, series, undefined);
    const mutation = input.documents.filter(d => d.collectionName === 'internalSequences');
    returnNeed(mutation.length === 1 && mutation[0].expectedDocument === seriesRow?.data && sameReturn(mutation[0].document, number.series) && source.document.displayId === number.result.displayId && source.document.seriesNumber === number.result.seriesNumber, 'FISCAL_RETURN_NUMBER_PLAN_CHANGED');
    const nc = events.find(e => e.eventType === 'SALES_CREDIT_NOTE_POSTED');
    returnNeed(nc?.eventId === a.financialEventId && sameReturn(nc.payload.fiscalReturnContract, returnContract(a)) && nc.payload.fiscalWorkflowBirth?.checkoutId === a.checkout!.checkoutId && sameReturn(nc.payload.inventoryMovementIds, p.inventoryMovementIds), 'FISCAL_RETURN_EVENT_MISMATCH');
    returnNeed(!events.some(e=>e.eventType==='WALLET_MOVEMENT_POSTED'),'FISCAL_RETURN_PAYMENT_INVALID');
    returnNeed(sameReturn(nc?.payload.transaction, returnWireTransaction(source.document as Transaction)), 'FISCAL_RETURN_EVENT_MISMATCH');
    const payment = events.find(e => e.eventType === 'PAYMENT_POSTED');
    returnNeed(p.returnSnapshot.paymentCommands.length ? payment?.eventId === a.paymentEventId && sameReturn(payment.payload.fiscalReturnContract, returnContract(a)) && sameReturn(payment.payload.payments, p.returnSnapshot.paymentCommands) : !payment, 'FISCAL_RETURN_PAYMENT_INVALID');
    const ledger = input.documents.filter(d => d.collectionName === 'inventoryLedger');
    returnNeed(sameReturn(ledger.map(d => d.document.id).sort(), [...p.inventoryMovementIds].sort()), 'FISCAL_RETURN_STOCK_IDENTITY_REQUIRED');
    for (const l of p.returnSnapshot.lines)
        for (const stock of l.inventoryEntries) {
            const movement = ledger.find(d => d.document.id === `V3-${p.transactionId}-${encodeURIComponent(l.cartId)}`)?.document;
            returnNeed(movement?.productId === stock.itemId && movement?.warehouseId === p.returnSnapshot.warehouseId
                && movement?.qtyIn === stock.quantity && movement?.qtyOut === 0 && movement?.unitCost === stock.unitCost, 'FISCAL_RETURN_STOCK_MISMATCH');
        }
    // The same transaction commits this receipt, source/history, counters, allocation and Outbox.
    const committed = { ...a, phase: 'COMMITTED' as const, committedSource: source.document };
    await sql.run("UPDATE pos_fiscal_return_attempts_v1 SET phase='COMMITTED',data=? WHERE id=? AND phase='SEALED'", [JSON.stringify(committed), a.id], false);
    const retained = source.v3ExpectedRetainedDocument;
    if (retained?.id === p.originalReference.transactionId && retained.collection === originalRow.collection_name
        && retained.expected === originalRow.data && source.document.v3WarehouseId === p.returnSnapshot.warehouseId) {
        return source;
    }
}
