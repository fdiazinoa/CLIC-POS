import type { PaymentEntry, RoleDefinition, User } from '../../types';
import {localTenderSnapshot} from '../fiscal/LocalOfflinePaymentEvidence';
import { canAuthorizeOfflineFiscalRecovery } from '../../utils/offlineFiscalRecoveryPermission';
import { cartDigest } from '../fiscal/FiscalWorkflowRetirement';
import { isRecoverableManualCash, offlineMarkerOnlyPaymentId } from '../fiscal/OfflineManualCashPayment';
import { offlineFiscalAuthorityFromConfig } from '../fiscal/OfflineFiscalLeaseContext';
import { allocationHash, validateOfflineFiscalAllocation, type OfflineFiscalAllocation } from '../fiscal/OfflineFiscalAllocation';
import { offlineFiscalRecordIdentityMatches } from '../fiscal/OfflineFiscalLease';
import { fiscalWorkflowScopeKey, type FiscalWorkflowCheckoutV2, type OfflineAllocationRetirementApproval, type OfflineAllocationRetirementResult, type OfflineMarkerSupervisorApproval } from '../fiscal/FiscalWorkflowV2Types';
import { assertDeclinedAzulPayment, assertRetirementHasNoEffects, FISCAL_RETIREMENT_WRITER_SCHEMA } from './FiscalWorkflowRetirementStore';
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
const markerAttestation = 'pos_offline_allocation_marker_attestations_v1';
const reject = (): never => { throw Error('OFFLINE_FISCAL_ABANDON_NOT_SAFE'); };
const one = async (sql: SQL, query: string, values: any[]) => (await sql.query(query, values)).values?.[0];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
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
CREATE INDEX IF NOT EXISTS idx_pos_alloc_retirement_checkout_ci_v1 ON ${table}(checkout_id COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_pos_alloc_retirement_transaction_ci_v1 ON ${table}(transaction_id COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_pos_alloc_retirement_operation_ci_v1 ON ${table}(operation_id COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_pos_alloc_retirement_payment_ci_v1 ON ${table}(payment_prefix COLLATE NOCASE);
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_update_v1 BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_delete_v1 BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_replace_v1 BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=NEW.checkout_id OR transaction_id=NEW.transaction_id OR (scope_key=NEW.scope_key AND operation_id=NEW.operation_id)) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_checkout_insert_v1 BEFORE INSERT ON pos_fiscal_checkouts_v2 WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=NEW.checkout_id COLLATE NOCASE OR transaction_id=NEW.transaction_id COLLATE NOCASE OR (scope_key=NEW.scope_key AND operation_id=json_extract(NEW.checkout_json,'$.operationId') COLLATE NOCASE)) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_checkout_update_v1 BEFORE UPDATE ON pos_fiscal_checkouts_v2 WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=OLD.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_pointer_insert_v1 BEFORE INSERT ON pos_fiscal_checkout_current_v2 WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=NEW.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_retirement_pointer_update_v1 BEFORE UPDATE ON pos_fiscal_checkout_current_v2 WHEN EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=NEW.checkout_id COLLATE NOCASE OR checkout_id=OLD.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TABLE IF NOT EXISTS ${markerAttestation} (
 checkout_id TEXT PRIMARY KEY COLLATE NOCASE NOT NULL REFERENCES ${table}(checkout_id),
 transaction_id TEXT NOT NULL UNIQUE COLLATE NOCASE, operation_id TEXT NOT NULL COLLATE NOCASE,
 scope_key TEXT NOT NULL, device_id TEXT NOT NULL CHECK(length(device_id)>0),
 authorization_id TEXT NOT NULL, authority_hash TEXT NOT NULL CHECK(length(authority_hash)=64 AND authority_hash NOT GLOB '*[^0-9a-f]*'),
 ncf TEXT NOT NULL, payment_id TEXT NOT NULL, payment_prefix TEXT NOT NULL UNIQUE COLLATE NOCASE,
 supervisor_id TEXT NOT NULL, role_id TEXT NOT NULL,
 snapshot_sha256 TEXT NOT NULL CHECK(length(snapshot_sha256)=64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),
 reason TEXT NOT NULL CHECK(reason='SUPERVISOR_CONFIRMED_NO_PAYMENT_AND_NO_LOCAL_EFFECTS'),
 CHECK(length(payment_prefix)=45 AND payment_id=payment_prefix||'0')
);
CREATE INDEX IF NOT EXISTS idx_pos_alloc_marker_operation_v1 ON ${markerAttestation}(operation_id);
CREATE TRIGGER IF NOT EXISTS pos_alloc_marker_update_v1 BEFORE UPDATE ON ${markerAttestation} BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_marker_delete_v1 BEFORE DELETE ON ${markerAttestation} BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
CREATE TRIGGER IF NOT EXISTS pos_alloc_marker_insert_v1 BEFORE INSERT ON ${markerAttestation}
WHEN EXISTS(SELECT 1 FROM ${markerAttestation} WHERE checkout_id=NEW.checkout_id OR transaction_id=NEW.transaction_id OR payment_prefix=NEW.payment_prefix)
 OR NOT EXISTS(SELECT 1 FROM ${table} r WHERE r.checkout_id=NEW.checkout_id AND r.transaction_id=NEW.transaction_id AND r.operation_id=NEW.operation_id
 AND r.scope_key=NEW.scope_key AND json_extract(r.scope_key,'$.deviceId')=NEW.device_id AND r.ncf=NEW.ncf AND r.payment_prefix=NEW.payment_prefix
 AND json_extract(r.original_identity,'$.allocation.authorizationId')=NEW.authorization_id AND json_extract(r.original_identity,'$.allocation.authorityHash')=NEW.authority_hash
 AND json_extract(r.original_identity,'$.manualCashPayment') IS NULL AND json_array_length(r.original_identity,'$.paymentIds')=1
 AND json_extract(r.original_identity,'$.paymentIds[0]')=NEW.payment_id AND r.reason='SUPERVISOR_CONFIRMED_UNPAID')
BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;
`;

// Probe one indexed key per incoming identity. The retirement ledger is never enumerated.
const markerMatch = (value: string) => `EXISTS(SELECT 1 FROM ${markerAttestation} a
 WHERE a.checkout_id=${value} OR a.transaction_id=${value} OR a.operation_id=${value} OR a.payment_prefix=substr(${value},1,45))`;
const markerJsonMatch = (value: string) => `CASE WHEN EXISTS(SELECT 1 FROM ${markerAttestation} LIMIT 1)
 THEN EXISTS(SELECT 1 FROM json_tree(${value}) j WHERE j.type='text' AND ${markerMatch('j.value')}) ELSE 0 END`;
const markerWriter = (target: string, event: string, when: string) =>
    `CREATE TRIGGER IF NOT EXISTS pos_alloc_marker_${target}_${event.toLowerCase()}_v1 BEFORE ${event} ON ${target}
 WHEN ${when} BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;`;
const markerWriters = ['INSERT', 'UPDATE'].flatMap(event => [
    markerWriter('documents', event, `NEW.collection_name IN ('transactions','transactionHistory','inventoryLedger','inventoryTracking','collections','cashMovements','wallet_transactions','nativeFiscalReservations','recoveryOriginals','recoveryStage','recoveryState','v3RestoredTicketSources','fiscalDispatchClaims')
     AND (${markerMatch('NEW.doc_id')} OR ${markerJsonMatch('NEW.data')})`),
    markerWriter('sync_queue', event, markerJsonMatch('NEW.payload')),
    markerWriter('sync_outbox_v2', event, `${markerMatch('NEW.aggregate_id')} OR ${markerJsonMatch('NEW.payload_json')}`),
    markerWriter('pos_fiscal_permits_v2', event, `${markerMatch('NEW.checkout_id')} OR ${markerMatch('NEW.transaction_id')}`),
    markerWriter('pos_fiscal_return_attempts_v1', event, `${markerMatch('NEW.transaction_id')} OR ${markerJsonMatch('NEW.data')}`),
]).join('\n');

/** Dispatch and tracking must be installed before these triggers. */
export const OFFLINE_ALLOCATION_MARKER_RELATED_WRITER_SCHEMA = ['INSERT', 'UPDATE'].flatMap(event => [
    ...['pos_dispatch_precharge_v1', 'pos_dispatch_native_capture_v1', 'pos_tracking_checkout_v1', 'pos_tracking_operations_v1'].map(tableName => {
        const identity = `${markerMatch('NEW.checkout_id')} OR ${markerMatch('NEW.transaction_id')}`;
        return markerWriter(tableName, event, tableName === 'pos_tracking_operations_v1' ? `${identity} OR ${markerJsonMatch('NEW.payment_ids_json')}` : identity);
    }),
    markerWriter('pos_dispatch_effect_clock_v2', event, markerMatch('NEW.checkout_id')),
]).join('\n');

const legacyAllocationWriters = FISCAL_RETIREMENT_WRITER_SCHEMA
    .replaceAll('retired_', 'offline_alloc_retired_')
    .replaceAll('pos_fiscal_checkout_retirements_v1', table)
    .replaceAll('permit_id', 'operation_id')
    .replaceAll("'$.fiscalWorkflowBirth.permitId'", "'$.transaction.fiscalCheckoutOperationId'")
    .replaceAll("'wallet_transactions','recoveryOriginals'", "'wallet_transactions','nativeFiscalReservations','recoveryOriginals'")
    .replaceAll('IN (r.transaction_id,r.checkout_id,r.operation_id)', "IN (r.transaction_id,r.checkout_id,r.operation_id,r.payment_prefix || '0')")
    .replaceAll('FISCAL_WORKFLOW_RETIREMENT_FENCED', 'OFFLINE_FISCAL_ABANDONED')
    .split('\n').filter(statement=>!statement.includes('offline_alloc_retired_documents_') && !statement.includes('offline_alloc_retired_legacy_queue_')).join('\n');

const parentIdentityMatch = (value: string) => `EXISTS(SELECT 1 FROM ${table} r
 WHERE checkout_id=${value} COLLATE NOCASE OR transaction_id=${value} COLLATE NOCASE OR operation_id=${value} COLLATE NOCASE
 OR (payment_prefix=substr(${value},1,45) COLLATE NOCASE
     AND (substr(${value},46)='0' OR json_type(r.original_identity,'$.localTenderDraft')='array')))`;
const parentJsonMatch = (value: string) => `CASE WHEN EXISTS(SELECT 1 FROM ${table} LIMIT 1)
 THEN EXISTS(SELECT 1 FROM json_tree(${value}) j WHERE j.type='text' AND ${parentIdentityMatch('j.value')}) ELSE 0 END`;
const upgradedAllocationWriters = ['INSERT', 'UPDATE'].flatMap(event => {
    const kind=event.toLowerCase();
    const documentId = `EXISTS(SELECT 1 FROM ${table} WHERE checkout_id=NEW.doc_id COLLATE NOCASE
     OR transaction_id=NEW.doc_id COLLATE NOCASE OR operation_id=NEW.doc_id COLLATE NOCASE)`;
    return [
        `DROP TRIGGER IF EXISTS offline_alloc_retired_documents_${kind}_v2;`,
        `CREATE TRIGGER offline_alloc_retired_documents_${kind}_v2 BEFORE ${event} ON documents
 WHEN NEW.collection_name IN ('transactions','transactionHistory','inventoryLedger','inventoryTracking','collections','cashMovements','wallet_transactions','nativeFiscalReservations','recoveryOriginals','recoveryStage','recoveryState','v3RestoredTicketSources')
 AND (${documentId} OR ${parentJsonMatch('NEW.data')}) BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;`,
        `DROP TRIGGER IF EXISTS offline_alloc_retired_legacy_queue_${kind}_v2;`,
        `CREATE TRIGGER offline_alloc_retired_legacy_queue_${kind}_v2 BEFORE ${event} ON sync_queue
 WHEN ${parentJsonMatch('NEW.payload')} BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;`,
        `DROP TRIGGER IF EXISTS pos_alloc_retirement_payment_${kind}_v1;`,
        `CREATE TRIGGER pos_alloc_retirement_payment_${kind}_v1 BEFORE ${event} ON payment_intents_v2
 WHEN EXISTS(SELECT 1 FROM ${table} WHERE payment_prefix=substr(NEW.payment_id,1,45) COLLATE NOCASE)
 BEGIN SELECT RAISE(ABORT,'OFFLINE_FISCAL_ABANDONED');END;`,
    ];
}).join('\n');

export const OFFLINE_ALLOCATION_RETIREMENT_WRITER_SCHEMA = [legacyAllocationWriters, upgradedAllocationWriters, markerWriters].join('\n');

export async function isRetiredOfflineMarkerPayment(sql: SQL, paymentId: string): Promise<boolean> {
    const match = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:payment:)\d+$/i.exec(paymentId);
    return Boolean(match && await one(sql, `SELECT 1 FROM ${markerAttestation} WHERE payment_prefix=?
        UNION ALL SELECT 1 FROM ${table} WHERE payment_prefix=? COLLATE NOCASE
            AND json_type(original_identity,'$.localTenderDraft')='array' LIMIT 1`, [match[1], match[1]]));
}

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

export async function markerSupervisor(sql: SQL, approval: OfflineMarkerSupervisorApproval) {
    if (approval.confirmedNoPayment !== true || typeof approval.userId !== 'string'
        || !approval.userId.trim() || approval.userId.length > 256 || typeof approval.pin !== 'string'
        || !approval.pin.trim() || approval.pin.length > 120) reject();
    const userRow = await one(sql, "SELECT data FROM documents WHERE collection_name='users' AND doc_id=?", [approval.userId]);
    const user: User | null = userRow ? JSON.parse(userRow.data) : null;
    if (!user || user.id !== approval.userId || user.syncSource !== 'ERP_SNAPSHOT' || user.isActive === false
        || typeof user.pin !== 'string' || user.pin !== approval.pin || typeof user.name !== 'string' || !user.name.trim()) reject();
    const roleId = user.roleId || user.role;
    const roleRow = await one(sql, "SELECT data FROM documents WHERE collection_name='roles' AND doc_id=?", [roleId]);
    const role: RoleDefinition | null = roleRow ? JSON.parse(roleRow.data) : null;
    if (!role || role.id !== roleId || role.syncSource !== 'ERP_SNAPSHOT' || role.permissionContractVersion !== user.permissionContractVersion
        || !canAuthorizeOfflineFiscalRecovery(user, [role])) reject();
    const actor = `${user.name} (${user.id})`;
    if (actor.length > 120) reject();
    return { actor, userId: user.id, roleId };
}

async function assertNoRelatedMarkerEffects(sql: SQL, checkout: FiscalWorkflowCheckoutV2, prefix: string) {
    const keys = [checkout.checkoutId, checkout.transactionId, checkout.operationId];
    if (await one(sql, `SELECT 1 FROM pos_fiscal_return_attempts_v1 a WHERE EXISTS(
          SELECT 1 FROM json_tree(a.data) j WHERE j.type='text' AND (j.value COLLATE NOCASE IN (?,?,?) OR substr(j.value,1,45)=? COLLATE NOCASE)) LIMIT 1`, [...keys, prefix])
        || await one(sql, `SELECT 1 FROM pos_tracking_operations_v1 a WHERE EXISTS(
          SELECT 1 FROM json_each(a.payment_ids_json) j WHERE j.type='text' AND substr(j.value,1,45)=? COLLATE NOCASE) LIMIT 1`, [prefix])) reject();
}

/** The caller owns one SQLite writer transaction. Retirement consumes no number. */
export async function retireOfflineAllocation(sql: SQL, expected: FiscalWorkflowCheckoutV2, approval?: OfflineAllocationRetirementApproval, declinedAzulPaymentId?: string): Promise<void | OfflineAllocationRetirementResult> {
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
    const possiblePayment = phase === 'EFFECT_POSSIBLE';
    const marker = offlineMarkerOnlyPaymentId(expected);
    const staged = expected.localTenderDraft === undefined ? null : localTenderSnapshot(expected.localTenderDraft);
    if (expected.localTenderDraft !== undefined && !staged) reject();
    let supervisor: Awaited<ReturnType<typeof markerSupervisor>> | undefined;
    let confirmedUnpaidBy = typeof approval === 'string' ? approval : undefined;
    if (declinedAzulPaymentId) {
        if (approval || !supportsOfflineCashRetirement(expected)) reject();
        await assertDeclinedAzulPayment(sql, expected, declinedAzulPaymentId);
    } else if (possiblePayment) {
        if (!supportsOfflineCashRetirement(expected) || paymentIds.length !== 1
            || !Number.isFinite(Date.parse(expected.offlineEffectAt ?? '')) || expected.offlineEffectAt !== expected.offlineSaleDate) reject();
        if (marker) {
            const markerApproval = approval && typeof approval === 'object' ? approval : reject();
            supervisor = await markerSupervisor(sql, markerApproval);
            confirmedUnpaidBy = supervisor.actor;
        } else if (!confirmedUnpaidBy || confirmedUnpaidBy.length < 2 || confirmedUnpaidBy.length > 120
            || !isRecoverableManualCash(payment, paymentIds[0])) reject();
    } else {
        if (phase !== 'PREPARED' || paymentIds.length || payment || expected.localConfirmedPayments || expected.offlineEffectAt) reject();
        if (staged) {
            if (!supportsOfflineCashRetirement(expected)) reject();
            supervisor = await markerSupervisor(sql, approval && typeof approval === 'object' ? approval : reject());
            confirmedUnpaidBy = supervisor.actor;
        } else if (typeof approval === 'object') reject();
    }
    const audited = !declinedAzulPaymentId && (possiblePayment || Boolean(staged));

    const config = await one(sql, "SELECT data FROM documents WHERE collection_name='config' AND doc_id='current'", []);
    const local = await offlineFiscalAuthorityFromConfig(JSON.parse(config?.data ?? 'null'));
    if (expected.scopeKey !== fiscalWorkflowScopeKey(local.scope) || allocationIssuance.issuerRnc !== local.issuerRnc
        || allocationIssuance.tenantId !== local.scope.tenantId || allocationIssuance.companyId !== local.scope.companyId
        || allocationIssuance.terminalId !== local.scope.terminalId || allocationIssuance.ncf !== allocation.ncf
        || allocationIssuance.ncfType !== allocation.ncfType || allocationIssuance.sequence !== allocation.sequence
        || allocationIssuance.fiscalRangeId !== allocation.fiscalRangeId || allocationIssuance.fiscalAllocationId !== allocation.allocationId) reject();
    const persisted = await one(sql, 'SELECT authority_json, binding_hash, revoked FROM pos_offline_fiscal_allocations_v2 WHERE authorization_id=? AND scope_key=?',
        [allocation.authorizationId, expected.scopeKey]);
    if (!persisted) reject();
    if (marker && (persisted.binding_hash !== local.bindingHash || expected.offlineBindingHash !== local.bindingHash)) reject();
    if ((marker || staged) && (persisted.revoked !== 0 || allocation.environment !== local.environment || !/^E(?:31|32)\d{10}$/.test(allocation.ncf)
        || ![expected.checkoutId, expected.transactionId, expected.operationId].every(value => uuid.test(value))
        || cart.items.some((line: any) => line.isReturnLine || line.inventoryPresentation || !(Number(line.quantity)>0)))) reject();
    // An old or revoked authorization proves only the historical ownership of this attempt.
    const grant: OfflineFiscalAllocation = JSON.parse(persisted.authority_json);
    if (staged) {
        // Use the same historical-binding proof as allocation reads. The exact native checkout,
        // issuer/device scope and immutable signed grant must still match.
        const legacyBinding = persisted.binding_hash !== local.bindingHash;
        if (legacyBinding ? !offlineFiscalRecordIdentityMatches(local, grant)
            : expected.offlineBindingHash !== local.bindingHash) reject();
        await validateOfflineFiscalAllocation(grant, local);
    }
    const { authorityHash, ...unsigned } = grant;
    if (grant.authorizationId !== allocation.authorizationId || grant.contractVersion !== 2 || grant.authorizationKind !== 'OFFLINE_FISCAL_ALLOCATION_V2'
        || grant.issuerRnc !== local.issuerRnc || grant.environment !== local.environment || grant.provider !== 'MSELLER'
        || fiscalWorkflowScopeKey(grant.scope) !== expected.scopeKey || authorityHash !== allocation.authorityHash || await allocationHash(unsigned) !== authorityHash
        || !grant.allocations.some(member => member.allocationId === allocation.allocationId && member.fiscalRangeId === allocation.fiscalRangeId
            && member.ncfType === allocation.ncfType && allocation.sequence >= member.start && allocation.sequence <= member.end
            && allocation.ncf === `${member.prefix}${String(allocation.sequence).padStart(member.padding, '0')}`)) reject();
    if (marker && !(Date.parse(grant.issuedAt) <= Date.parse(expected.offlineEffectAt!))) reject();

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
    const prefix = declinedAzulPaymentId ? null : staged ? paymentPrefix(staged[0].id) : possiblePayment ? paymentPrefix(paymentIds[0]) : null;
    if (!declinedAzulPaymentId && (marker || staged)) await assertNoRelatedMarkerEffects(sql, expected, prefix!);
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
    await assertRetirementHasNoEffects(sql, { ...identity, permitId: expected.operationId }, {
        targetedQueues: true, fiscalNumberAliases: aliases, releasedPayments: declinedAzulPaymentId ? [declinedAzulPaymentId] : undefined, ...(!declinedAzulPaymentId && (marker || staged) ? { paymentPrefix: prefix! } : {}),
    });
    if (possiblePayment && !marker && !declinedAzulPaymentId) await assertRetirementHasNoEffects(sql, { ...identity, permitId: paymentIds[0] }, { targetedQueues: true });
    await abandonLinkedPreparations(sql, expected, possiblePayment);

    await sql.run(`INSERT INTO ${table}(checkout_id,scope_key,operation_id,transaction_id,ncf,original_identity,payment_prefix,actor,retired_at,reason)
        VALUES(?,?,?,?,?,?,?,?,?,?)`, [expected.checkoutId, expected.scopeKey, expected.operationId, expected.transactionId, allocation.ncf,
        checkout.checkout_json, prefix, audited ? confirmedUnpaidBy : null, new Date().toISOString(), audited ? 'SUPERVISOR_CONFIRMED_UNPAID' : 'PREPARED_WITHOUT_EFFECTS'], false);
    if (!declinedAzulPaymentId && marker && supervisor) await sql.run(`INSERT INTO ${markerAttestation}
        (checkout_id,transaction_id,operation_id,scope_key,device_id,authorization_id,authority_hash,ncf,payment_id,payment_prefix,supervisor_id,role_id,snapshot_sha256,reason)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'SUPERVISOR_CONFIRMED_NO_PAYMENT_AND_NO_LOCAL_EFFECTS')`,
        [expected.checkoutId, expected.transactionId, expected.operationId, expected.scopeKey, local.scope.deviceId, grant.authorizationId, authorityHash, allocation.ncf,
            marker, prefix, supervisor.userId, supervisor.roleId, await cartDigest(checkout.checkout_json)], false);
    await sql.run("UPDATE pos_fiscal_pending_numbers_v2 SET state='ABANDONED' WHERE checkout_id=? AND state=?", [expected.checkoutId, phase], false);
    if (Number((await one(sql, 'SELECT changes() AS n', []))?.n) !== 1) reject();
    await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=? AND checkout_id=?', [expected.scopeKey, expected.checkoutId], false);
    if (Number((await one(sql, 'SELECT changes() AS n', []))?.n) !== 1) reject();
    if (marker || staged) return { paymentId: marker ?? staged![0].id };
}
