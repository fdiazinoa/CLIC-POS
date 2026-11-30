import { ABSOLUTE_FISCAL_FOLLOWUP_PREFIX, ABSOLUTE_FISCAL_INCIDENT_28260DE7_PREFIX, ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID, ABSOLUTE_FISCAL_OFFLINE_NCF, absoluteFiscalRecoveryIdentity, isAbsoluteFiscalIncident28260de7 } from '../fiscal/AbsoluteFiscalRecoveryIdentity';
import { verifyAbsoluteFiscalConfirmation } from '../fiscal/AbsoluteFiscalRecoveryConfirmation';
import { cartDigest } from '../fiscal/FiscalWorkflowRetirement';
import { fiscalWorkflowScopeKey, offlineFiscalAllocationRefillKey, type FiscalWorkflowCheckoutV2, type FiscalWorkflowScope } from '../fiscal/FiscalWorkflowV2Types';
import { allocationHash, type OfflineFiscalAllocation } from '../fiscal/OfflineFiscalAllocation';
import { offlineFiscalAuthorityFromConfig } from '../fiscal/OfflineFiscalLeaseContext';
import { assertRetirementHasNoEffects, FISCAL_RETIREMENT_WRITER_SCHEMA } from './FiscalWorkflowRetirementStore';
import { NATIVE_FISCAL_HISTORY_FIELDS } from './NativeFiscalReservation';
import { assertAllocationCheckout } from './OfflineFiscalAllocationStore';

type SQL = { query(sql: string, values?: any[]): Promise<{ values?: any[] }>; run(sql: string, values?: any[], transaction?: boolean): Promise<any> };
type Identity = NonNullable<ReturnType<typeof absoluteFiscalRecoveryIdentity>>;
export type AbsoluteFiscalRecoveryCandidate = Identity & { snapshotHash: string };

const markerPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:payment:0$/i;
const fail = (reason: string): never => { throw Error(`ABSOLUTE_FISCAL_RECOVERY_HELD: ${reason}`); };
const one = async (sql: SQL, statement: string, values: any[] = []) => (await sql.query(statement, values)).values?.[0];

const firstRecoveryTable = 'pos_absolute_fiscal_recovery_v2';
const followupRecoveryTable = 'pos_absolute_fiscal_recovery_73896d01_v3';
const offlineEvidenceTable = 'pos_absolute_fiscal_offline_attestation_73896d01_v1';
const recovery28260de7Table = 'pos_absolute_fiscal_recovery_28260de7_v4';
const offline28260de7EvidenceTable = 'pos_absolute_fiscal_offline_attestation_28260de7_v1';
const offlineReason = 'SUPERVISOR_CONFIRMED_UNPAID_ERP_ABSENT_NO_LOCAL_EFFECTS';

const firstRecoverySchema = `
CREATE TABLE IF NOT EXISTS pos_absolute_fiscal_recovery_v2 (
 incident INTEGER PRIMARY KEY CHECK(incident=1), checkout_id TEXT NOT NULL UNIQUE REFERENCES pos_fiscal_checkouts_v2(checkout_id),
 transaction_id TEXT NOT NULL UNIQUE, scope_key TEXT NOT NULL, operation_id TEXT NOT NULL, authorization_id TEXT NOT NULL,
 issuer_rnc TEXT NOT NULL CHECK(issuer_rnc='131397662'), environment INTEGER NOT NULL CHECK(environment=2),
 allocation_id TEXT NOT NULL, buffer_id TEXT NOT NULL, authority_hash TEXT NOT NULL CHECK(length(authority_hash)=64), ncf TEXT NOT NULL CHECK(ncf GLOB 'E32[0-9]*' AND length(ncf)=13),
 sequence INTEGER NOT NULL, payment_id TEXT NOT NULL UNIQUE, checkout_json TEXT NOT NULL, actor TEXT NOT NULL,
 created_at TEXT NOT NULL, remote_reference TEXT NOT NULL CHECK(length(remote_reference)=64 AND remote_reference NOT GLOB '*[^0-9a-f]*'), reason TEXT NOT NULL CHECK(reason='SUPERVISOR_CONFIRMED_UNPAID_AND_REMOTE_ABSENT'),
 CHECK(substr(checkout_id,1,9)='496e3827-' AND json_extract(scope_key,'$.tenantId') IS 'b2e01916-309a-414f-b9f0-636352d25318' AND json_extract(scope_key,'$.companyId') IS '39ac760d-bd18-4611-8251-84eaec00dea1' AND json_extract(scope_key,'$.storeId') IS '7f3a2d1a-4d10-4f9c-afed-9b4d55f417c2' AND json_extract(scope_key,'$.terminalId') IS '31d2162e-1767-4f74-8e72-7c73a3341e96')
);
CREATE TRIGGER IF NOT EXISTS pos_absolute_recovery_immutable_update_v2 BEFORE UPDATE ON pos_absolute_fiscal_recovery_v2 BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_recovery_immutable_delete_v2 BEFORE DELETE ON pos_absolute_fiscal_recovery_v2 BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_recovery_immutable_replace_v2 BEFORE INSERT ON pos_absolute_fiscal_recovery_v2 WHEN EXISTS(SELECT 1 FROM pos_absolute_fiscal_recovery_v2) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_recovery_checkout_insert_v2 BEFORE INSERT ON pos_fiscal_checkouts_v2 WHEN EXISTS(SELECT 1 FROM pos_absolute_fiscal_recovery_v2 WHERE checkout_id=NEW.checkout_id COLLATE NOCASE OR transaction_id=NEW.transaction_id COLLATE NOCASE OR (scope_key=NEW.scope_key AND operation_id=json_extract(NEW.checkout_json,'$.operationId') COLLATE NOCASE)) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_recovery_checkout_update_v2 BEFORE UPDATE ON pos_fiscal_checkouts_v2 WHEN EXISTS(SELECT 1 FROM pos_absolute_fiscal_recovery_v2 WHERE checkout_id=OLD.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_recovery_pointer_insert_v2 BEFORE INSERT ON pos_fiscal_checkout_current_v2 WHEN EXISTS(SELECT 1 FROM pos_absolute_fiscal_recovery_v2 WHERE checkout_id=NEW.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_recovery_pointer_update_v2 BEFORE UPDATE ON pos_fiscal_checkout_current_v2 WHEN EXISTS(SELECT 1 FROM pos_absolute_fiscal_recovery_v2 WHERE checkout_id=OLD.checkout_id COLLATE NOCASE OR checkout_id=NEW.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;
`;

// Keep the installed ledger and its writer fences intact while granting exactly one new incident.
const incidentSchema = (schema: string, table: string, suffix: string) => schema
    .replaceAll(firstRecoveryTable, table)
    .replace(/CREATE TRIGGER IF NOT EXISTS ([a-z0-9_]+)/g, `CREATE TRIGGER IF NOT EXISTS $1_${suffix}`);
const followupSchema = (schema: string) => incidentSchema(schema, followupRecoveryTable, '73896d01');
const recovery28260de7Schema = (schema: string) => incidentSchema(schema, recovery28260de7Table, '28260de7');

export const ABSOLUTE_FISCAL_RECOVERY_SCHEMA = firstRecoverySchema
    + followupSchema(firstRecoverySchema).replace("496e3827-", ABSOLUTE_FISCAL_FOLLOWUP_PREFIX)
    + recovery28260de7Schema(firstRecoverySchema).replace("496e3827-", ABSOLUTE_FISCAL_INCIDENT_28260DE7_PREFIX)
        .replace('SUPERVISOR_CONFIRMED_UNPAID_AND_REMOTE_ABSENT', offlineReason)
    + `
CREATE VIEW IF NOT EXISTS pos_absolute_fiscal_recovery_audit_v3 AS
    SELECT * FROM ${firstRecoveryTable} UNION ALL SELECT * FROM ${followupRecoveryTable};
CREATE TABLE IF NOT EXISTS ${offlineEvidenceTable} (
 checkout_id TEXT PRIMARY KEY NOT NULL CHECK(checkout_id='${ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID}') REFERENCES ${followupRecoveryTable}(checkout_id),
 ncf TEXT NOT NULL CHECK(ncf='${ABSOLUTE_FISCAL_OFFLINE_NCF}'), confirmation TEXT NOT NULL CHECK(length(confirmation)=150 AND substr(confirmation,1,8)='offline.' AND substr(confirmation,9,13) NOT GLOB '*[^0-9]*' AND substr(confirmation,22,1)='.' AND substr(confirmation,23) NOT GLOB '*[^0-9a-f]*'),
 confirmation_sha256 TEXT NOT NULL CHECK(length(confirmation_sha256)=64 AND confirmation_sha256 NOT GLOB '*[^0-9a-f]*'),
 reason TEXT NOT NULL CHECK(reason='SUPERVISOR_CONFIRMED_UNPAID_ERP_ABSENT_NO_LOCAL_EFFECTS')
);
CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_attestation_insert_73896d01 BEFORE INSERT ON ${offlineEvidenceTable} WHEN EXISTS(SELECT 1 FROM ${offlineEvidenceTable}) OR NOT EXISTS(SELECT 1 FROM ${followupRecoveryTable} r WHERE r.checkout_id=NEW.checkout_id AND r.ncf=NEW.ncf AND r.remote_reference=NEW.confirmation_sha256) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_attestation_update_73896d01 BEFORE UPDATE ON ${offlineEvidenceTable} BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_attestation_delete_73896d01 BEFORE DELETE ON ${offlineEvidenceTable} BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_IMMUTABLE');END;
CREATE VIEW IF NOT EXISTS pos_absolute_fiscal_recovery_audit_v4 AS
    SELECT * FROM pos_absolute_fiscal_recovery_audit_v3 UNION ALL SELECT * FROM ${recovery28260de7Table};
CREATE TABLE IF NOT EXISTS ${offline28260de7EvidenceTable} (
 checkout_id TEXT PRIMARY KEY NOT NULL REFERENCES ${recovery28260de7Table}(checkout_id),
 ncf TEXT NOT NULL, device_id TEXT NOT NULL CHECK(length(trim(device_id))>0),
 confirmation TEXT NOT NULL CHECK(length(confirmation)=158 AND substr(confirmation,1,16)='offline28260de7.' AND substr(confirmation,17,13) NOT GLOB '*[^0-9]*' AND substr(confirmation,30,1)='.' AND substr(confirmation,31) NOT GLOB '*[^0-9a-f]*'),
 confirmation_sha256 TEXT NOT NULL CHECK(length(confirmation_sha256)=64 AND confirmation_sha256 NOT GLOB '*[^0-9a-f]*'),
 reason TEXT NOT NULL CHECK(reason='${offlineReason}')
);
CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_attestation_insert_28260de7 BEFORE INSERT ON ${offline28260de7EvidenceTable} WHEN EXISTS(SELECT 1 FROM ${offline28260de7EvidenceTable}) OR NOT EXISTS(SELECT 1 FROM ${recovery28260de7Table} r WHERE r.checkout_id=NEW.checkout_id AND r.ncf=NEW.ncf AND r.remote_reference=NEW.confirmation_sha256 AND json_extract(r.scope_key,'$.deviceId')=NEW.device_id) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_attestation_update_28260de7 BEFORE UPDATE ON ${offline28260de7EvidenceTable} BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_attestation_delete_28260de7 BEFORE DELETE ON ${offline28260de7EvidenceTable} BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_IMMUTABLE');END;
`;

const firstRecoveryWriterSchema = FISCAL_RETIREMENT_WRITER_SCHEMA
    .replaceAll('retired_', 'absolute_recovered_')
    .replaceAll('pos_fiscal_checkout_retirements_v1', 'pos_absolute_fiscal_recovery_v2')
    .replaceAll('permit_id', 'operation_id')
    .replaceAll("'$.fiscalWorkflowBirth.permitId'", "'$.transaction.fiscalCheckoutOperationId'")
    .replaceAll("'wallet_transactions','recoveryOriginals'", "'wallet_transactions','nativeFiscalReservations','recoveryOriginals'")
    .replaceAll('IN (r.transaction_id,r.checkout_id,r.operation_id)', 'IN (r.transaction_id,r.checkout_id,r.operation_id,r.payment_id)')
    .replaceAll('FISCAL_WORKFLOW_RETIREMENT_FENCED', 'ABSOLUTE_FISCAL_RECOVERY_FENCED')
    + ['INSERT', 'UPDATE'].map(event => `CREATE TRIGGER IF NOT EXISTS pos_absolute_recovery_payment_${event.toLowerCase()}_v2 BEFORE ${event} ON payment_intents_v2 WHEN EXISTS(SELECT 1 FROM pos_absolute_fiscal_recovery_v2 WHERE payment_id=NEW.payment_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;`).join('\n');

const offlinePaymentWriterSchema = ['INSERT', 'UPDATE'].map(event => `
CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_payment_${event.toLowerCase()}_73896d01 BEFORE ${event} ON payment_intents_v2
WHEN EXISTS(SELECT 1 FROM ${offlineEvidenceTable} a JOIN ${followupRecoveryTable} r ON r.checkout_id=a.checkout_id
 WHERE NEW.transaction_id=r.transaction_id COLLATE NOCASE OR substr(NEW.payment_id,1,length(r.payment_id)-1)=substr(r.payment_id,1,length(r.payment_id)-1) COLLATE NOCASE)
BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;`).join('\n');

const retiredNamespaceMatches = (value: string) =>
    `substr(${value},1,length(r.payment_id)-1)=substr(r.payment_id,1,length(r.payment_id)-1) COLLATE NOCASE`;
const incident28260de7Writers = ['INSERT', 'UPDATE'].flatMap(event => {
    const suffix = event.toLowerCase() + '_28260de7';
    return [
        `CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_pos_fiscal_permits_v2_${suffix} BEFORE ${event} ON pos_fiscal_permits_v2
 WHEN EXISTS(SELECT 1 FROM ${recovery28260de7Table} r WHERE r.checkout_id=NEW.checkout_id COLLATE NOCASE OR r.transaction_id=NEW.transaction_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;`,
        `CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_payment_${suffix} BEFORE ${event} ON payment_intents_v2
 WHEN EXISTS(SELECT 1 FROM ${recovery28260de7Table} r WHERE ${retiredNamespaceMatches('NEW.payment_id')}) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;`,
        `CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_queue_${suffix} BEFORE ${event} ON sync_queue
 WHEN EXISTS(SELECT 1 FROM ${recovery28260de7Table} r JOIN json_tree(NEW.payload) j ON j.type='text' AND ${retiredNamespaceMatches('j.value')}) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;`,
        `CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_outbox_${suffix} BEFORE ${event} ON sync_outbox_v2
 WHEN EXISTS(SELECT 1 FROM ${recovery28260de7Table} r WHERE NEW.aggregate_id COLLATE NOCASE IN (r.transaction_id,r.checkout_id,r.operation_id) OR ${retiredNamespaceMatches('NEW.aggregate_id')}
 OR EXISTS(SELECT 1 FROM json_tree(NEW.payload_json) j WHERE j.type='text' AND (j.value COLLATE NOCASE IN (r.transaction_id,r.checkout_id,r.operation_id) OR ${retiredNamespaceMatches('j.value')}))) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;`,
        `CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_doc_${suffix} BEFORE ${event} ON documents
 WHEN NEW.collection_name IN ('transactions','transactionHistory','inventoryLedger','inventoryTracking','collections','cashMovements','wallet_transactions','nativeFiscalReservations','recoveryOriginals','recoveryStage','recoveryState','v3RestoredTicketSources','fiscalDispatchClaims')
 AND EXISTS(SELECT 1 FROM ${recovery28260de7Table} r WHERE NEW.doc_id COLLATE NOCASE IN (r.transaction_id,r.checkout_id,r.operation_id) OR ${retiredNamespaceMatches('NEW.doc_id')}
 OR EXISTS(SELECT 1 FROM json_tree(NEW.data) j WHERE j.type='text' AND (j.value COLLATE NOCASE IN (r.transaction_id,r.checkout_id,r.operation_id) OR ${retiredNamespaceMatches('j.value')}))) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;`,
    ];
}).join('\n');

/** Install after dispatch and tracking schemas have created their writer targets. */
export const ABSOLUTE_FISCAL_RECOVERY_RELATED_WRITER_SCHEMA = ['INSERT', 'UPDATE'].flatMap(event => {
    const suffix = event.toLowerCase() + '_28260de7';
    return [
        ...['pos_dispatch_precharge_v1', 'pos_dispatch_native_capture_v1', 'pos_tracking_checkout_v1', 'pos_tracking_operations_v1'].map(table =>
            `CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_${table}_${suffix} BEFORE ${event} ON ${table}
 WHEN EXISTS(SELECT 1 FROM ${recovery28260de7Table} r WHERE r.checkout_id=NEW.checkout_id COLLATE NOCASE OR r.transaction_id=NEW.transaction_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;`),
        `CREATE TRIGGER IF NOT EXISTS pos_absolute_offline_tracking_namespace_${suffix} BEFORE ${event} ON pos_tracking_operations_v1
 WHEN EXISTS(SELECT 1 FROM ${recovery28260de7Table} r JOIN json_each(NEW.payment_ids_json) j ON j.type='text' AND ${retiredNamespaceMatches('j.value')}) BEGIN SELECT RAISE(ABORT,'ABSOLUTE_FISCAL_RECOVERY_FENCED');END;`,
    ];
}).join('\n');

export const ABSOLUTE_FISCAL_RECOVERY_WRITER_SCHEMA = [
    firstRecoveryWriterSchema, followupSchema(firstRecoveryWriterSchema), offlinePaymentWriterSchema,
    recovery28260de7Schema(firstRecoveryWriterSchema), incident28260de7Writers,
].join('\n');

export async function absoluteFiscalRecoveryCandidate(checkout: FiscalWorkflowCheckoutV2 | null, scope: FiscalWorkflowScope): Promise<AbsoluteFiscalRecoveryCandidate | null> {
    const identity = absoluteFiscalRecoveryIdentity(scope, checkout);
    return identity ? { ...identity, snapshotHash: await cartDigest(JSON.stringify(checkout)) } : null;
}

/** Runs on the already-owned native transaction. An absent or stale grant still blocks any new payment. */
export async function releaseAbsoluteFiscalAttempt(sql: SQL, scope: FiscalWorkflowScope, expected: AbsoluteFiscalRecoveryCandidate, observedNcf: string, confirmation: string, actor: string, testPublicKey?: JsonWebKey): Promise<{ cartKey: string; paymentNamespace: string }> {
    if (actor.length < 2 || actor.length > 120 || observedNcf !== expected.ncf) fail('CONFIRMATION_MISMATCH');
    const scopeKey = fiscalWorkflowScopeKey(scope);
    const row = await one(sql, `SELECT c.* FROM pos_fiscal_checkout_current_v2 p JOIN pos_fiscal_checkouts_v2 c
        ON p.checkout_id=c.checkout_id AND p.scope_key=c.scope_key WHERE p.scope_key=? AND p.checkout_id=?`, [scopeKey, expected.checkoutId]);
    const checkout: FiscalWorkflowCheckoutV2 | null = row ? JSON.parse(row.checkout_json) : null;
    const candidate = await absoluteFiscalRecoveryCandidate(checkout, scope);
    if (!checkout || !candidate || Object.keys(candidate).some(key => candidate[key as keyof AbsoluteFiscalRecoveryCandidate] !== expected[key as keyof AbsoluteFiscalRecoveryCandidate])) fail('CHECKOUT_MISMATCH');
    const incident28260de7 = isAbsoluteFiscalIncident28260de7(checkout.checkoutId);
    const previousOfflineAttestation = checkout.checkoutId === ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID;
    const offlineAttestation = incident28260de7 || previousOfflineAttestation;
    if (!await verifyAbsoluteFiscalConfirmation(candidate, confirmation, testPublicKey)) {
        fail(offlineAttestation ? 'OFFLINE_ATTESTATION_INVALID' : 'REMOTE_CONFIRMATION_INVALID');
    }
    const remoteReference = await cartDigest(confirmation);
    if (row.phase !== checkout.phase || row.transaction_id !== checkout.transactionId || row.permit_id !== null || row.cart_identity !== checkout.cartIdentity) fail('CHECKOUT_MISMATCH');
    const allocation = checkout.allocation!;
    const [marker] = checkout.paymentIds;
    if (checkout.paymentIds.length !== 1 || !markerPattern.test(marker)) fail('PAYMENT_MARKER_MISMATCH');
    const cart = JSON.parse(checkout.cartIdentity);
    if (checkout.fiscalSaleContext || cart.fiscalType !== 'E32' || cart.fiscalSaleContext || cart.serviceType || cart.originalTransactionId || (cart.documentType !== undefined && cart.documentType !== 'TICKET')
        || !Array.isArray(cart.items) || !cart.items.length || cart.items.some((line: any) => !line || line.articleFormat || line.trackingData?.length || line.recipeDetails?.length)) fail('UNSUPPORTED_RETAIL_ATTEMPT');
    const config = await one(sql, "SELECT data FROM documents WHERE collection_name='config' AND doc_id='current'");
    const local = await offlineFiscalAuthorityFromConfig(JSON.parse(config?.data ?? 'null'));
    if (fiscalWorkflowScopeKey(local.scope) !== scopeKey || local.issuerRnc !== '131397662' || local.environment !== 2) fail('LOCAL_AUTHORITY_MISMATCH');
    const followup = checkout.checkoutId.startsWith(ABSOLUTE_FISCAL_FOLLOWUP_PREFIX);
    const grantRow = await one(sql, 'SELECT * FROM pos_offline_fiscal_allocations_v2 WHERE authorization_id=? AND scope_key=?', [allocation.authorizationId, scopeKey]);
    // A revoked grant proves historical ownership for this retirement only. Issuance still
    // requires a valid current grant from the ERP, and this transaction does not renew one.
    if (!grantRow || (grantRow.revoked !== 0 && (!followup || grantRow.revoked !== 1))) fail('LOCAL_GRANT_UNAVAILABLE');
    const grant: OfflineFiscalAllocation = JSON.parse(grantRow.authority_json);
    const { authorityHash, ...unsigned } = grant;
    if (grant.contractVersion !== 2 || grant.authorizationKind !== 'OFFLINE_FISCAL_ALLOCATION_V2' || grant.provider !== 'MSELLER' || grant.issuerRnc !== local.issuerRnc || grant.environment !== local.environment
        || grant.authorizationId !== allocation.authorizationId || fiscalWorkflowScopeKey(grant.scope) !== scopeKey || authorityHash !== allocation.authorityHash || await allocationHash(unsigned) !== authorityHash
        || !grant.allocations.some(member => member.allocationId === allocation.allocationId && member.fiscalRangeId === allocation.fiscalRangeId && member.ncfType === 'E32' && allocation.sequence >= member.start && allocation.sequence <= member.end)
        || allocation.ncf !== `E32${String(allocation.sequence).padStart(10, '0')}`) fail('LOCAL_GRANT_MISMATCH');
    if (incident28260de7) await assertAllocationCheckout(sql, checkout);
    if (offlineAttestation) {
        const markedAt = Date.parse(checkout.offlineEffectAt ?? '');
        if (!/^[0-9a-f]{64}$/.test(checkout.offlineBindingHash ?? '') || !Number.isFinite(markedAt)
            || checkout.offlineSaleDate !== checkout.offlineEffectAt || !(Date.parse(grant.issuedAt) <= markedAt)) fail('OFFLINE_CHECKOUT_MISMATCH');
        if (await one(sql, 'SELECT 1 FROM pos_fiscal_permits_v2 WHERE transaction_id=? COLLATE NOCASE OR checkout_id=? COLLATE NOCASE LIMIT 1',
            [checkout.transactionId, checkout.checkoutId])) fail('ONLINE_PERMIT_EXISTS');
    }


    const claim = await one(sql, 'SELECT * FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?', [checkout.checkoutId]);
    if (!claim || claim.state !== 'EFFECT_POSSIBLE' || claim.account_key !== null || claim.transaction_id !== checkout.transactionId || claim.authorization_id !== allocation.authorizationId
        || claim.issuer_rnc !== local.issuerRnc || claim.environment !== local.environment || claim.allocation_id !== allocation.allocationId || claim.buffer_id !== allocation.bufferId
        || claim.ncf !== allocation.ncf || claim.sequence !== allocation.sequence) fail('PENDING_NUMBER_MISMATCH');
    for (const table of ['pos_dispatch_precharge_v1', 'pos_tracking_checkout_v1']) {
        if (await one(sql, `SELECT 1 FROM ${table} WHERE checkout_id=? OR transaction_id=? LIMIT 1`, [checkout.checkoutId, checkout.transactionId])) fail('RELATED_CHECKOUT_EXISTS');
    }
    if (await one(sql, 'SELECT 1 FROM pos_fiscal_return_attempts_v1 WHERE transaction_id=? LIMIT 1', [checkout.transactionId])) fail('RELATED_CHECKOUT_EXISTS');
    if (await one(sql, 'SELECT 1 FROM payment_intents_v2 WHERE transaction_id=? COLLATE NOCASE OR payment_id=? COLLATE NOCASE LIMIT 1', [checkout.transactionId, marker])) fail('PAYMENT_INTENT_EXISTS');
    const paymentNamespace = marker.slice(0, -':payment:0'.length);
    const paymentPrefix = paymentNamespace + ':payment:';
    if (incident28260de7 && (
        await one(sql, 'SELECT 1 FROM pos_dispatch_native_capture_v1 WHERE checkout_id=? COLLATE NOCASE OR transaction_id=? COLLATE NOCASE LIMIT 1', [checkout.checkoutId, checkout.transactionId])
        || await one(sql, 'SELECT 1 FROM pos_dispatch_effect_clock_v2 WHERE checkout_id=? COLLATE NOCASE LIMIT 1', [checkout.checkoutId])
        || await one(sql, `SELECT 1 FROM pos_tracking_operations_v1 operation WHERE checkout_id=? COLLATE NOCASE OR transaction_id=? COLLATE NOCASE
            OR EXISTS(SELECT 1 FROM json_each(operation.payment_ids_json) j WHERE j.type='text' AND substr(j.value,1,length(?))=? COLLATE NOCASE) LIMIT 1`,
        [checkout.checkoutId, checkout.transactionId, paymentPrefix, paymentPrefix])
        || await one(sql, `SELECT 1 FROM pos_fiscal_return_attempts_v1 attempt WHERE transaction_id=? COLLATE NOCASE
            OR EXISTS(SELECT 1 FROM json_tree(attempt.data) j WHERE j.type='text' AND (j.value COLLATE NOCASE IN (?,?,?) OR substr(j.value,1,length(?))=? COLLATE NOCASE)) LIMIT 1`,
        [checkout.transactionId, checkout.checkoutId, checkout.transactionId, checkout.operationId, paymentPrefix, paymentPrefix])
    )) fail('RELATED_CHECKOUT_EXISTS');
    if (offlineAttestation && await one(sql, 'SELECT 1 FROM payment_intents_v2 WHERE substr(payment_id,1,length(?))=? COLLATE NOCASE LIMIT 1',
        [paymentPrefix, paymentPrefix])) fail('PAYMENT_INTENT_EXISTS');

    const aliases = [...new Set(Array.from({ length: 10 }, (_, index) => `E32${String(allocation.sequence).padStart(index + 1, '0')}`))];
    const placeholders = aliases.map(() => '?').join(',');
    if (await one(sql, `SELECT 1 FROM documents WHERE collection_name='nativeFiscalReservations' AND UPPER(TRIM(json_extract(data,'$.ncf'))) IN (${placeholders})
        AND (json_extract(data,'$.issuerRnc') IS NULL OR json_extract(data,'$.issuerRnc')=?) AND (json_extract(data,'$.environment') IS NULL OR json_extract(data,'$.environment')=?) LIMIT 1`, [...aliases, local.issuerRnc, local.environment])) fail('LOCAL_RECEIPT_EXISTS');
    for (const field of NATIVE_FISCAL_HISTORY_FIELDS) {
        if (await one(sql, `SELECT 1 FROM documents WHERE collection_name IN ('transactions','transactionHistory') AND UPPER(TRIM(json_extract(data,'$.${field}'))) IN (${placeholders}) LIMIT 1`, aliases)) fail('LOCAL_RECEIPT_EXISTS');
    }
    await assertRetirementHasNoEffects(sql, { checkoutId: checkout.checkoutId, transactionId: checkout.transactionId, permitId: checkout.operationId },
        { targetedQueues: true, ...(offlineAttestation ? { fiscalNumberAliases: aliases } : {}),
            ...(incident28260de7 ? { paymentPrefix } : {}) });
    if (!incident28260de7) {
        await assertRetirementHasNoEffects(sql, { checkoutId: checkout.checkoutId, transactionId: checkout.transactionId, permitId: marker }, { targetedQueues: true });
    }

    const auditTable = incident28260de7 ? recovery28260de7Table : followup ? followupRecoveryTable : firstRecoveryTable;
    await sql.run(`INSERT INTO ${auditTable}(incident,checkout_id,transaction_id,scope_key,operation_id,authorization_id,issuer_rnc,environment,allocation_id,buffer_id,authority_hash,ncf,sequence,payment_id,checkout_json,actor,created_at,remote_reference,reason)
        VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [checkout.checkoutId, checkout.transactionId, scopeKey, checkout.operationId, allocation.authorizationId, local.issuerRnc, local.environment,
        allocation.allocationId, allocation.bufferId, authorityHash, allocation.ncf, allocation.sequence, marker, row.checkout_json, actor, new Date().toISOString(), remoteReference,
        incident28260de7 ? offlineReason : 'SUPERVISOR_CONFIRMED_UNPAID_AND_REMOTE_ABSENT'], false);
    if (incident28260de7) {
        await sql.run(`INSERT INTO ${offline28260de7EvidenceTable}(checkout_id,ncf,device_id,confirmation,confirmation_sha256,reason)
            VALUES(?,?,?,?,?,?)`, [checkout.checkoutId, allocation.ncf, scope.deviceId, confirmation, remoteReference, offlineReason], false);
    }
    if (previousOfflineAttestation) {
        await sql.run(`INSERT INTO ${offlineEvidenceTable}(checkout_id,ncf,confirmation,confirmation_sha256,reason)
            VALUES(?,?,?,?,'SUPERVISOR_CONFIRMED_UNPAID_ERP_ABSENT_NO_LOCAL_EFFECTS')`,
        [checkout.checkoutId, allocation.ncf, confirmation, remoteReference], false);
    }
    await sql.run("UPDATE pos_fiscal_pending_numbers_v2 SET state='ABANDONED' WHERE checkout_id=? AND state='EFFECT_POSSIBLE'", [checkout.checkoutId], false);
    if (Number((await one(sql, 'SELECT changes() AS n'))?.n) !== 1) fail('PENDING_NUMBER_NOT_RELEASED');
    await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=? AND checkout_id=?', [scopeKey, checkout.checkoutId], false);
    if (Number((await one(sql, 'SELECT changes() AS n'))?.n) !== 1) fail('CURRENT_CHECKOUT_NOT_RELEASED');
    // Only forget this terminal's saved request. Renewal still requires distinct ERP authority.
    if (previousOfflineAttestation) await sql.run('DELETE FROM pos_fiscal_refill_v2 WHERE scope_key=?', [offlineFiscalAllocationRefillKey(local)], false);
    return { cartKey: checkout.cartIdentity, paymentNamespace };
}
