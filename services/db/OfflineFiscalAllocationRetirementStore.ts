import type { PaymentEntry } from '../../types';
import { isRecoverableManualCash } from '../fiscal/OfflineManualCashPayment';
import { offlineFiscalAuthorityFromConfig } from '../fiscal/OfflineFiscalLeaseContext';
import { allocationHash, type OfflineFiscalAllocation } from '../fiscal/OfflineFiscalAllocation';
import { fiscalWorkflowScopeKey, type FiscalWorkflowCheckoutV2 } from '../fiscal/FiscalWorkflowV2Types';
import { assertRetirementHasNoEffects, FISCAL_RETIREMENT_WRITER_SCHEMA } from './FiscalWorkflowRetirementStore';
import { NATIVE_FISCAL_HISTORY_FIELDS } from './NativeFiscalReservation';
import { abandonDispatchPrecharge } from './CompanyDispatchEscrowStore';
import { abandonTrackingCheckout } from './TrackingAllocationStore';
import { retireTrackingOperation } from './TrackingCheckoutOperation';

type SQL = {
    query(sql: string, values?: any[]): Promise<{ values?: any[] }>;
    run(sql: string, values?: any[], transaction?: boolean): Promise<any>;
};

export const allocationRetirementTable = 'pos_offline_allocation_retirements_v1';
const table = allocationRetirementTable;
const reject = (): never => { throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE'); };
const one = async (sql: SQL, query: string, values: any[]) => (await sql.query(query, values)).values?.[0];
const paymentPrefix = (paymentId: string) => paymentId.replace(/:payment:[0-9]+$/, ':payment:');

export const OFFLINE_ALLOCATION_RETIREMENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS ${table} (
 checkout_id TEXT PRIMARY KEY NOT NULL REFERENCES pos_fiscal_checkouts_v2(checkout_id),
 scope_key TEXT NOT NULL, operation_id TEXT NOT NULL, transaction_id TEXT NOT NULL UNIQUE,
 ncf TEXT NOT NULL, original_identity TEXT NOT NULL, payment_prefix TEXT,
 actor TEXT, retired_at TEXT NOT NULL, reason TEXT NOT NULL,
 UNIQUE(scope_key, operation_id),
 CHECK((reason='PREPARED_WITHOUT_EFFECTS' AND actor IS NULL AND payment_prefix IS NULL)
    OR (reason='SUPERVISOR_CONFIRMED_UNPAID' AND actor IS NOT NULL AND payment_prefix IS NOT NULL))
);
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_update_v1 BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_delete_v1 BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_replace_v1 BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=NEW.checkout_id OR transaction_id=NEW.transaction_id OR (scope_key=NEW.scope_key AND operation_id=NEW.operation_id)) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_checkout_insert_v1 BEFORE INSERT ON pos_fiscal_checkouts_v2 WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=NEW.checkout_id COLLATE NOCASE OR transaction_id=NEW.transaction_id COLLATE NOCASE OR (scope_key=NEW.scope_key AND operation_id=json_extract(NEW.checkout_json,'$.operationId') COLLATE NOCASE)) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_checkout_update_v1 BEFORE UPDATE ON pos_fiscal_checkouts_v2 WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=OLD.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_pointer_insert_v1 BEFORE INSERT ON pos_fiscal_checkout_current_v2 WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=NEW.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_pointer_update_v1 BEFORE UPDATE ON pos_fiscal_checkout_current_v2 WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=NEW.checkout_id COLLATE NOCASE OR checkout_id=OLD.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
`;

export const OFFLINE_ALLOCATION_RETIREMENT_WRITER_SCHEMA = FISCAL_RETIREMENT_WRITER_SCHEMA
    .replaceAll('retired_', 'offline_alloc_retired_')
    .replaceAll('pos_fiscal_checkout_retirements_v1', table)
    .replaceAll('permit_id', 'operation_id')
    .replaceAll("'$.fiscalWorkflowBirth.permitId'", "'$.transaction.fiscalCheckoutOperationId'")
    .replaceAll("'wallet_transactions','recoveryOriginals'", "'wallet_transactions','nativeFiscalReservations','recoveryOriginals'")
    .replaceAll('IN (r.transaction_id,r.checkout_id,r.operation_id)', "IN (r.transaction_id,r.checkout_id,r.operation_id,r.payment_prefix || '0')")
    .replaceAll('FISCAL_WORKFLOW_RETIREMENT_FENCED', 'OFFLINE_FISCAL_ABANDONED')
    + ['INSERT', 'UPDATE'].map(event => `
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_payment_${event.toLowerCase()}_v1 BEFORE ${event} ON payment_intents_v2
WHEN EXISTS(SELECT 1 FROM ${table} WHERE payment_prefix IS NOT NULL AND substr(NEW.payment_id,1,length(payment_prefix))=payment_prefix COLLATE NOCASE)
BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;`).join('\n');

export function supportsOfflineCashRetirement(checkout: FiscalWorkflowCheckoutV2): boolean {
    const cart = JSON.parse(checkout.cartIdentity);
    return Boolean(checkout.allocation && ['E31', 'E32'].includes(checkout.allocation.ncfType)
        && checkout.permit === null && !checkout.fiscalSaleContext && !cart.fiscalSaleContext
        && !cart.serviceType && !cart.originalTransactionId
        && Array.isArray(cart.items) && cart.items.length
        && cart.items.every((line: any) => line && !line.articleFormat && !line.trackingData?.length && !line.recipeDetails?.length));
}

export function sameRetainedManualCash(retained: PaymentEntry, payment: PaymentEntry | undefined): boolean {
    if (!isRecoverableManualCash(payment, retained.id)) return false;
    const terms = (p: PaymentEntry) => [p.methodId ?? null, p.amount, p.amountOriginal ?? p.amount,
        p.exchangeRate ?? p.exchange_rate ?? 1, p.amountApplied ?? p.appliedAmount ?? p.applied_amount ?? p.amount,
        p.changeAmount ?? p.change_amount ?? 0, p.changeCurrencyCode ?? p.change_currency_code ?? 'DOP', new Date(p.timestamp).getTime()];
    return JSON.stringify(terms(retained)) === JSON.stringify(terms(payment));
}

async function abandonLinkedPreparations(sql: SQL, checkout: FiscalWorkflowCheckoutV2, possibleCash: boolean): Promise<void> {
    const identity = [checkout.transactionId, checkout.checkoutId];
    const where = 'transaction_id=? COLLATE NOCASE OR checkout_id=? COLLATE NOCASE';
    const dispatch = (await sql.query(`SELECT * FROM pos_dispatch_precharge_v1 WHERE ${where}`, identity)).values ?? [];
    if (await one(sql, `SELECT 1 FROM pos_dispatch_native_capture_v1 WHERE ${where} LIMIT 1`, identity)
        || await one(sql, 'SELECT 1 FROM pos_dispatch_effect_clock_v2 WHERE checkout_id=? COLLATE NOCASE LIMIT 1', [checkout.checkoutId])) reject();
    const isSameCheckout = (row: any) => row.checkout_id === checkout.checkoutId && row.transaction_id === checkout.transactionId;
    const noEffects = (row: any) => ['PREPARED', 'ABANDONED'].includes(row.phase);
    if (dispatch.some(row => possibleCash || !isSameCheckout(row) || !noEffects(row)
        || row.effect_digest !== null || row.effects_json !== null || row.event_id !== null)) reject();

    const tracked = (await sql.query(`SELECT * FROM pos_tracking_checkout_v1 WHERE ${where}`, identity)).values ?? [];
    const tracking = (await sql.query(`SELECT * FROM pos_tracking_operations_v1 WHERE ${where}`, identity)).values ?? [];
    if (tracked.some(row => possibleCash || !isSameCheckout(row) || !noEffects(row) || row.effect_at_ms !== null)
        || tracking.some(row => possibleCash || !isSameCheckout(row) || row.payment_ids_json !== '[]')
        || (tracked.length > 0 && tracking.length !== 1)) reject();

    if (dispatch.length) await abandonDispatchPrecharge(sql, checkout.checkoutId);
    if (tracking.length) {
        await abandonTrackingCheckout(sql, checkout.checkoutId);
        await retireTrackingOperation(sql, checkout.checkoutId);
    }
}

/** The caller owns one SQLite writer transaction. Retirement consumes no number. */
export async function retireOfflineAllocation(sql: SQL, expected: FiscalWorkflowCheckoutV2, confirmedUnpaidBy?: string): Promise<void> {
    const checkout = await one(sql, `SELECT c.* FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c
        ON c.checkout_id=p.checkout_id AND c.scope_key=p.scope_key WHERE p.scope_key=? AND p.checkout_id=?`, [expected.scopeKey, expected.checkoutId]);
    const { allocation, allocationIssuance, phase, paymentIds } = expected;
    if (!checkout || checkout.checkout_json !== JSON.stringify(expected) || checkout.phase !== phase
        || checkout.transaction_id !== expected.transactionId || checkout.cart_identity !== expected.cartIdentity || checkout.permit_id !== null
        || expected.permit !== null || expected.committedNumbering || !allocation || !allocationIssuance || !Array.isArray(paymentIds)) reject();
    const cart = JSON.parse(expected.cartIdentity);
    if (allocation.ncfType === 'E34' || allocation.ncfType !== cart.fiscalType || cart.originalTransactionId
        || (cart.documentType !== undefined && cart.documentType !== 'TICKET')) reject();

    const payment = expected.manualCashPayment;
    const cash = phase === 'EFFECT_POSSIBLE';
    if (cash) {
        if (!supportsOfflineCashRetirement(expected) || !confirmedUnpaidBy || confirmedUnpaidBy.length < 2 || confirmedUnpaidBy.length > 120
            || paymentIds.length !== 1 || !isRecoverableManualCash(payment, paymentIds[0])
            || !Number.isFinite(Date.parse(expected.offlineEffectAt ?? '')) || expected.offlineEffectAt !== expected.offlineSaleDate) reject();
    } else if (phase !== 'PREPARED' || paymentIds.length || payment || expected.offlineEffectAt) reject();

    const config = await one(sql, "SELECT data FROM documents WHERE collection_name='config' AND doc_id='current'", []);
    const local = await offlineFiscalAuthorityFromConfig(JSON.parse(config?.data ?? 'null'));
    if (expected.scopeKey !== fiscalWorkflowScopeKey(local.scope) || allocationIssuance.issuerRnc !== local.issuerRnc
        || allocationIssuance.tenantId !== local.scope.tenantId || allocationIssuance.companyId !== local.scope.companyId
        || allocationIssuance.terminalId !== local.scope.terminalId || allocationIssuance.ncf !== allocation.ncf
        || allocationIssuance.ncfType !== allocation.ncfType || allocationIssuance.sequence !== allocation.sequence
        || allocationIssuance.fiscalRangeId !== allocation.fiscalRangeId || allocationIssuance.fiscalAllocationId !== allocation.allocationId) reject();
    const persisted = await one(sql, 'SELECT authority_json FROM pos_offline_fiscal_allocations_v2 WHERE authorization_id=? AND scope_key=?',
        [allocation.authorizationId, expected.scopeKey]);
    if (!persisted) reject();
    // An old or revoked authorization proves only the historical ownership of this attempt.
    const grant: OfflineFiscalAllocation = JSON.parse(persisted.authority_json);
    const { authorityHash, ...unsigned } = grant;
    if (grant.authorizationId !== allocation.authorizationId || grant.contractVersion !== 2 || grant.authorizationKind !== 'OFFLINE_FISCAL_ALLOCATION_V2'
        || grant.issuerRnc !== local.issuerRnc || grant.environment !== local.environment || grant.provider !== 'MSELLER'
        || fiscalWorkflowScopeKey(grant.scope) !== expected.scopeKey || authorityHash !== allocation.authorityHash || await allocationHash(unsigned) !== authorityHash
        || !grant.allocations.some(member => member.allocationId === allocation.allocationId && member.fiscalRangeId === allocation.fiscalRangeId
            && member.ncfType === allocation.ncfType && allocation.sequence >= member.start && allocation.sequence <= member.end
            && allocation.ncf === `${member.prefix}${String(allocation.sequence).padStart(member.padding, '0')}`)) reject();

    const claim = await one(sql, 'SELECT * FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?', [expected.checkoutId]);
    const account = expected.fiscalSaleContext?.accountId;
    const accountKey = account ? JSON.stringify([local.scope.tenantId, local.scope.companyId, local.scope.storeId, account]) : null;
    if (!claim || claim.state !== phase || claim.transaction_id !== expected.transactionId || claim.authorization_id !== allocation.authorizationId
        || claim.issuer_rnc !== local.issuerRnc || claim.environment !== local.environment || claim.account_key !== accountKey
        || claim.allocation_id !== allocation.allocationId || claim.buffer_id !== allocation.bufferId
        || claim.ncf !== allocation.ncf || claim.sequence !== allocation.sequence) reject();

    if (await one(sql, 'SELECT 1 FROM pos_fiscal_permits_v2 WHERE transaction_id=? COLLATE NOCASE OR checkout_id=? COLLATE NOCASE LIMIT 1',
        [expected.transactionId, expected.checkoutId])) reject();
    if (await one(sql, 'SELECT 1 FROM pos_fiscal_return_attempts_v1 WHERE transaction_id=? COLLATE NOCASE LIMIT 1', [expected.transactionId])) reject();
    const prefix = cash ? paymentPrefix(paymentIds[0]) : null;
    if (prefix && await one(sql, 'SELECT 1 FROM payment_intents_v2 WHERE substr(payment_id,1,length(?))=? COLLATE NOCASE LIMIT 1', [prefix, prefix])) reject();

    const aliases = [...new Set(Array.from({ length: 10 }, (_, index) => `${allocation.ncfType}${String(allocation.sequence).padStart(index + 1, '0')}`))];
    const placeholders = aliases.map(() => '?').join(',');
    if (await one(sql, `SELECT 1 FROM documents WHERE collection_name='nativeFiscalReservations' AND UPPER(TRIM(json_extract(data,'$.ncf'))) IN (${placeholders})
        AND (json_extract(data,'$.issuerRnc') IS NULL OR json_extract(data,'$.issuerRnc')=?)
        AND (json_extract(data,'$.environment') IS NULL OR json_extract(data,'$.environment')=?) LIMIT 1`, [...aliases, local.issuerRnc, local.environment])) reject();
    for (const field of NATIVE_FISCAL_HISTORY_FIELDS) {
        if (await one(sql, `SELECT 1 FROM documents WHERE collection_name IN ('transactions','transactionHistory') AND UPPER(TRIM(json_extract(data,'$.${field}'))) IN (${placeholders}) LIMIT 1`, aliases)) reject();
    }
    const identity = { checkoutId: expected.checkoutId, transactionId: expected.transactionId };
    await assertRetirementHasNoEffects(sql, { ...identity, permitId: expected.operationId }, { targetedQueues: true, fiscalNumberAliases: aliases });
    if (cash) await assertRetirementHasNoEffects(sql, { ...identity, permitId: paymentIds[0] }, { targetedQueues: true });
    await abandonLinkedPreparations(sql, expected, cash);

    await sql.run(`INSERT INTO ${table}(checkout_id,scope_key,operation_id,transaction_id,ncf,original_identity,payment_prefix,actor,retired_at,reason)
        VALUES(?,?,?,?,?,?,?,?,?,?)`, [expected.checkoutId, expected.scopeKey, expected.operationId, expected.transactionId, allocation.ncf,
        checkout.checkout_json, prefix, cash ? confirmedUnpaidBy : null, new Date().toISOString(), cash ? 'SUPERVISOR_CONFIRMED_UNPAID' : 'PREPARED_WITHOUT_EFFECTS'], false);
    await sql.run("UPDATE pos_fiscal_pending_numbers_v2 SET state='ABANDONED' WHERE checkout_id=? AND state=?", [expected.checkoutId, phase], false);
    if (Number((await one(sql, 'SELECT changes() AS n', []))?.n) !== 1) reject();
    await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=? AND checkout_id=?', [expected.scopeKey, expected.checkoutId], false);
    if (Number((await one(sql, 'SELECT changes() AS n', []))?.n) !== 1) reject();
}
