import { fiscalWorkflowScopeKey } from '../fiscal/FiscalWorkflowV2Types';
import type { FiscalWorkflowCheckoutV2, IngenicoAlternativeTenders, OfflineMarkerSupervisorApproval, ParkedIngenicoPayment } from '../fiscal/FiscalWorkflowV2Types';
import { validateOfflineFiscalPermit } from '../fiscal/OfflineFiscalLease';
import { localTenderSnapshot } from '../fiscal/LocalOfflinePaymentEvidence';
import { allowsDefaultPaymentMethods } from '../../utils/erpPaymentMethods';
import { resolvePaymentMethodTypeForRuntime } from '../../utils/creditRules';
import { isLoyaltyRedeemMethod } from '../../utils/loyaltyEngine';
import type { BusinessConfig, PaymentEntry, Transaction } from '../../types';
import { assertDeclinedAzulPayment, assertRetirementHasNoEffects, FISCAL_RETIREMENT_WRITER_SCHEMA } from './FiscalWorkflowRetirementStore';
import { markerSupervisor } from './OfflineFiscalAllocationRetirementStore';

type SQL = {
    query(sql: string, params?: any[]): Promise<{ values?: any[] }>;
    run(sql: string, params?: any[], transaction?: boolean): Promise<any>;
};

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const uuidOnly = new RegExp(`^${uuid}$`, 'i');
const firstPayment = new RegExp(`^${uuid}:payment:0$`, 'i');
const holdTable = 'pos_ingenico_review_holds_v1';
const resolutionTable = 'pos_ingenico_review_resolutions_v1';
const alternativeTable = 'pos_ingenico_alternative_sales_v1';
const held = 'INGENICO_PAYMENT_HELD_FOR_REVIEW';
const alternativeRequired = 'INGENICO_ALTERNATIVE_TENDER_REQUIRED';
const matchesHeldCart = `(NOT EXISTS(SELECT 1 FROM ${resolutionTable} WHERE checkout_id=h.checkout_id)
 OR EXISTS(SELECT 1 FROM ${alternativeTable} a WHERE a.held_checkout_id=h.checkout_id AND NOT EXISTS(SELECT 1 FROM pos_offline_fiscal_abandoned_v1 r WHERE r.checkout_id=a.checkout_id)))
 AND (h.cart_identity=NEW.cart_identity OR EXISTS(SELECT 1 FROM json_each(h.cart_identity,'$.items') original
 JOIN json_each(CASE WHEN json_valid(NEW.cart_identity) THEN NEW.cart_identity ELSE '{}' END,'$.items') incoming
 ON CASE WHEN original.type='object' THEN json_extract(original.value,'$.cartId') END
  = CASE WHEN incoming.type='object' THEN json_extract(incoming.value,'$.cartId') END))`.replaceAll('\n', ' ');

export const PARKED_INGENICO_IDENTITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS ${holdTable}(
 checkout_id TEXT PRIMARY KEY REFERENCES pos_fiscal_checkouts_v2(checkout_id),
 transaction_id TEXT NOT NULL UNIQUE,permit_id TEXT NOT NULL UNIQUE,scope_key TEXT NOT NULL,operation_id TEXT NOT NULL,
 cart_identity TEXT NOT NULL,payment_id TEXT NOT NULL UNIQUE,original_identity TEXT NOT NULL,intent_json TEXT NOT NULL,created_at TEXT NOT NULL,
 UNIQUE(scope_key,operation_id)
);
CREATE INDEX IF NOT EXISTS pos_ingenico_review_scope_v1 ON ${holdTable}(scope_key,created_at);
CREATE TABLE IF NOT EXISTS ${resolutionTable}(
 checkout_id TEXT PRIMARY KEY REFERENCES ${holdTable}(checkout_id),actor_id TEXT NOT NULL,actor_role_id TEXT NOT NULL,
 created_at TEXT NOT NULL,reason TEXT NOT NULL CHECK(reason='SUPERVISOR_CONFIRMED_NO_CHARGE')
);
CREATE TABLE IF NOT EXISTS ${alternativeTable}(
 held_checkout_id TEXT NOT NULL REFERENCES ${holdTable}(checkout_id),
 checkout_id TEXT PRIMARY KEY NOT NULL REFERENCES pos_fiscal_checkouts_v2(checkout_id) DEFERRABLE INITIALLY DEFERRED,
 transaction_id TEXT NOT NULL UNIQUE,operation_id TEXT NOT NULL UNIQUE,permit_id TEXT NOT NULL UNIQUE,
 scope_key TEXT NOT NULL,cart_identity TEXT NOT NULL,payments_json TEXT NOT NULL CHECK(json_valid(payments_json)),created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pos_ingenico_alternative_held_v1 ON ${alternativeTable}(held_checkout_id);
CREATE TRIGGER IF NOT EXISTS pos_ingenico_alternative_open_v1 BEFORE INSERT ON ${alternativeTable} WHEN EXISTS(SELECT 1 FROM ${alternativeTable} a WHERE a.held_checkout_id=NEW.held_checkout_id AND NOT EXISTS(SELECT 1 FROM pos_offline_fiscal_abandoned_v1 r WHERE r.checkout_id=a.checkout_id)) BEGIN SELECT RAISE(ABORT,'${held}');END;
${[holdTable,resolutionTable,alternativeTable].flatMap(table => ['UPDATE','DELETE'].map(action =>
    `CREATE TRIGGER IF NOT EXISTS ${table}_${action.toLowerCase()} BEFORE ${action} ON ${table} BEGIN SELECT RAISE(ABORT,'${held}');END;`,
)).join('\n')}
DROP TRIGGER IF EXISTS pos_ingenico_review_checkout_insert_v1;
CREATE TRIGGER IF NOT EXISTS pos_ingenico_review_checkout_insert_v2 BEFORE INSERT ON pos_fiscal_checkouts_v2 WHEN EXISTS(SELECT 1 FROM ${holdTable} h WHERE h.checkout_id=NEW.checkout_id COLLATE NOCASE OR h.transaction_id=NEW.transaction_id COLLATE NOCASE OR h.permit_id=NEW.permit_id COLLATE NOCASE OR (h.scope_key=NEW.scope_key AND (h.operation_id=json_extract(NEW.checkout_json,'$.operationId') COLLATE NOCASE OR ((${matchesHeldCart}) AND NOT EXISTS(SELECT 1 FROM ${alternativeTable} a WHERE a.held_checkout_id=h.checkout_id AND a.checkout_id=NEW.checkout_id AND a.transaction_id=NEW.transaction_id AND a.permit_id=NEW.permit_id AND a.scope_key=NEW.scope_key AND a.cart_identity=NEW.cart_identity AND a.operation_id=json_extract(NEW.checkout_json,'$.operationId') AND a.held_checkout_id=json_extract(NEW.checkout_json,'$.ingenicoAlternative.heldCheckoutId') AND json_extract(h.intent_json,'$.amount')=json_extract(NEW.checkout_json,'$.ingenicoAlternative.amount') AND a.payments_json=json_extract(NEW.checkout_json,'$.ingenicoAlternative.payments')))))) BEGIN SELECT RAISE(ABORT,'${held}');END;
CREATE TRIGGER IF NOT EXISTS pos_ingenico_review_checkout_update_v1 BEFORE UPDATE ON pos_fiscal_checkouts_v2 WHEN EXISTS(SELECT 1 FROM ${holdTable} WHERE checkout_id=OLD.checkout_id COLLATE NOCASE OR (scope_key=NEW.scope_key AND operation_id=json_extract(NEW.checkout_json,'$.operationId') COLLATE NOCASE)) BEGIN SELECT RAISE(ABORT,'${held}');END;
CREATE TRIGGER IF NOT EXISTS pos_ingenico_alternative_checkout_update_v1 BEFORE UPDATE ON pos_fiscal_checkouts_v2 WHEN EXISTS(SELECT 1 FROM ${alternativeTable} a JOIN ${holdTable} h ON h.checkout_id=a.held_checkout_id WHERE a.checkout_id=OLD.checkout_id AND (a.operation_id IS NOT json_extract(NEW.checkout_json,'$.operationId') OR a.held_checkout_id IS NOT json_extract(NEW.checkout_json,'$.ingenicoAlternative.heldCheckoutId') OR json_extract(h.intent_json,'$.amount') IS NOT json_extract(NEW.checkout_json,'$.ingenicoAlternative.amount') OR a.payments_json IS NOT json_extract(NEW.checkout_json,'$.ingenicoAlternative.payments'))) BEGIN SELECT RAISE(ABORT,'${held}');END;
${['pos_offline_fiscal_abandoned_v1','pos_fiscal_attempt_releases_v1','pos_fiscal_checkout_retirements_v1'].map(table =>
    `CREATE TRIGGER IF NOT EXISTS ${table}_ingenico_alternative_v1 BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM ${alternativeTable} a JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=a.checkout_id WHERE a.checkout_id=NEW.checkout_id COLLATE NOCASE AND (c.phase<>'PREPARED' OR json_array_length(c.checkout_json,'$.paymentIds') IS NOT 0)) BEGIN SELECT RAISE(ABORT,'${held}');END;`,
).join('\n')}
CREATE TRIGGER IF NOT EXISTS pos_ingenico_review_permit_v1 BEFORE UPDATE ON pos_fiscal_permits_v2 WHEN EXISTS(SELECT 1 FROM ${holdTable} WHERE checkout_id=OLD.checkout_id COLLATE NOCASE OR permit_id=OLD.permit_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'${held}');END;
CREATE TRIGGER IF NOT EXISTS pos_ingenico_review_pointer_insert_v1 BEFORE INSERT ON pos_fiscal_checkout_current_v2 WHEN EXISTS(SELECT 1 FROM ${holdTable} WHERE checkout_id=NEW.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'${held}');END;
CREATE TRIGGER IF NOT EXISTS pos_ingenico_review_pointer_update_v1 BEFORE UPDATE ON pos_fiscal_checkout_current_v2 WHEN EXISTS(SELECT 1 FROM ${holdTable} WHERE checkout_id=OLD.checkout_id COLLATE NOCASE OR checkout_id=NEW.checkout_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'${held}');END;
`;

// The existing retirement fences also cover the local journal and the ordinary financial sinks.
// An opaque retained-original promotion additionally checks the hold in assertRetirementRecoveryPromotion.
export const PARKED_INGENICO_WRITER_SCHEMA = FISCAL_RETIREMENT_WRITER_SCHEMA.split('\n')
    .filter(statement => !statement.includes(' ON payment_intents_v2 '))
    .join('\n')
    .replaceAll('retired_', 'ingenico_review_')
    .replaceAll('pos_fiscal_checkout_retirements_v1', holdTable)
    .replaceAll("'wallet_transactions','recoveryOriginals'", "'wallet_transactions','nativeFiscalReservations','fiscalDispatchClaims','reservations','parkedTickets','recoveryOriginals'")
    .replaceAll('IN (r.transaction_id,r.checkout_id,r.permit_id)', 'IN (r.transaction_id,r.checkout_id,r.permit_id,r.payment_id,r.operation_id)')
    .replaceAll('FISCAL_WORKFLOW_RETIREMENT_FENCED', held) + `
CREATE TRIGGER IF NOT EXISTS pos_ingenico_review_intent_insert_v1 BEFORE INSERT ON payment_intents_v2 WHEN EXISTS(SELECT 1 FROM ${holdTable} WHERE transaction_id=NEW.transaction_id COLLATE NOCASE OR payment_id=NEW.payment_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'${held}');END;
CREATE TRIGGER IF NOT EXISTS pos_ingenico_review_intent_delete_v1 BEFORE DELETE ON payment_intents_v2 WHEN EXISTS(SELECT 1 FROM ${holdTable} WHERE transaction_id=OLD.transaction_id COLLATE NOCASE OR payment_id=OLD.payment_id COLLATE NOCASE) BEGIN SELECT RAISE(ABORT,'${held}');END;
CREATE TRIGGER IF NOT EXISTS pos_ingenico_review_intent_update_v1 BEFORE UPDATE ON payment_intents_v2 WHEN EXISTS(SELECT 1 FROM ${holdTable} h WHERE (h.transaction_id=OLD.transaction_id COLLATE NOCASE OR h.transaction_id=NEW.transaction_id COLLATE NOCASE OR h.payment_id=OLD.payment_id COLLATE NOCASE OR h.payment_id=NEW.payment_id COLLATE NOCASE) AND NOT EXISTS(SELECT 1 FROM ${resolutionTable} r WHERE r.checkout_id=h.checkout_id AND h.payment_id=OLD.payment_id AND h.transaction_id=OLD.transaction_id AND OLD.status='RECONCILIATION_REQUIRED' AND NEW.status='DECLINED' AND NEW.response_code='SUPERVISOR_NO_CHARGE' AND NEW.updated_at=r.created_at AND NEW.last_error=OLD.last_error || ' | Confirmado sin cobro por ' || r.actor_id AND NEW.intent_id IS OLD.intent_id AND NEW.idempotency_key IS OLD.idempotency_key AND NEW.payment_id IS OLD.payment_id AND NEW.transaction_id IS OLD.transaction_id AND NEW.provider IS OLD.provider AND NEW.integration_id IS OLD.integration_id AND NEW.amount IS OLD.amount AND NEW.currency_code IS OLD.currency_code AND NEW.provider_reference IS OLD.provider_reference AND NEW.authorization_code IS OLD.authorization_code AND NEW.authorized_at IS OLD.authorized_at AND NEW.committed_at IS OLD.committed_at AND NEW.created_at IS OLD.created_at)) BEGIN SELECT RAISE(ABORT,'${held}');END;
${['INSERT','UPDATE'].map(action => `CREATE TRIGGER IF NOT EXISTS pos_ingenico_alternative_intent_${action.toLowerCase()}_v1 BEFORE ${action} ON payment_intents_v2 WHEN EXISTS(SELECT 1 FROM ${alternativeTable} a WHERE a.transaction_id=NEW.transaction_id COLLATE NOCASE OR EXISTS(SELECT 1 FROM json_each(a.payments_json) p WHERE json_extract(p.value,'$.id')=NEW.payment_id COLLATE NOCASE)) BEGIN SELECT RAISE(ABORT,'${alternativeRequired}');END;`).join('\n')}
`;

const row = async (sql: SQL, query: string, params: unknown[]) => (await sql.query(query, params)).values?.[0];
const parse = (text: string) => { try { return JSON.parse(text); } catch { return null; } };

function record(hold: any): ParkedIngenicoPayment {
    const intent = JSON.parse(hold.intent_json);
    return {
        checkoutId: hold.checkout_id, scopeKey: hold.scope_key, operationId: hold.operation_id,
        transactionId: hold.transaction_id, cartIdentity: hold.cart_identity, paymentId: hold.payment_id,
        amount: intent.amount, currencyCode: intent.currency_code, createdAt: hold.created_at,
    };
}

function isOrdinaryCheckout(checkout: FiscalWorkflowCheckoutV2 | null, scopeKey: string, paymentId?: string): checkout is FiscalWorkflowCheckoutV2 & { permit: NonNullable<FiscalWorkflowCheckoutV2['permit']> } {
    if (!checkout || checkout.scopeKey !== scopeKey || checkout.phase !== 'EFFECT_POSSIBLE'
        || !checkout.permit?.leaseId || checkout.permit.operationKind !== 'SALE' || checkout.permit.originalReference
        || checkout.permit.transactionId !== checkout.transactionId || fiscalWorkflowScopeKey(checkout.permit.scope) !== scopeKey
        || ![checkout.checkoutId,checkout.operationId,checkout.transactionId,checkout.permit.permitId].every(id => uuidOnly.test(id))
        || checkout.allocation || checkout.fiscalSaleContext || checkout.manualCashPayment || checkout.localTenderDraft || checkout.localConfirmedPayments
        || !Array.isArray(checkout.paymentIds) || checkout.paymentIds.length !== 1 || !firstPayment.test(checkout.paymentIds[0])
        || paymentId && checkout.paymentIds[0] !== paymentId) return false;
    const cart = parse(checkout.cartIdentity);
    return !!cart && !cart.fiscalSaleContext && !cart.originalTransactionId && (!cart.documentType || cart.documentType === 'SALE')
        && cart.fiscalType !== 'E34' && Array.isArray(cart.items) && cart.items.length > 0
        && cart.items.every((item: any) => item && Number.isFinite(item.quantity) && item.quantity > 0
            && typeof item.cartId === 'string' && !!item.cartId.trim() && !item.isReturnLine && !item.articleFormat && !item.inventoryPresentation);
}

async function readIntent(sql: SQL, checkout: FiscalWorkflowCheckoutV2) {
    const [paymentId] = checkout.paymentIds;
    const intents = (await sql.query('SELECT * FROM payment_intents_v2 WHERE transaction_id=? COLLATE NOCASE OR payment_id=? COLLATE NOCASE LIMIT 2',
        [checkout.transactionId,paymentId])).values || [];
    const intent = intents[0];
    return intents.length === 1 && intent.intent_id && intent.transaction_id === checkout.transactionId
        && intent.payment_id === paymentId && intent.idempotency_key === `pos-payment:${paymentId}`
        && intent.provider === 'INGENICO_AZUL_WEBAPI' && intent.status === 'RECONCILIATION_REQUIRED'
        && !intent.provider_reference && !intent.authorization_code && !intent.authorized_at && !intent.committed_at
        && Number.isFinite(intent.amount) && intent.amount > 0 && /^[A-Z]{3}$/.test(intent.currency_code)
        && typeof intent.last_error === 'string' && intent.last_error.trim() ? intent : null;
}

async function hasReservedPermit(sql: SQL, checkout: FiscalWorkflowCheckoutV2 & { permit: NonNullable<FiscalWorkflowCheckoutV2['permit']> }) {
    const permit = await row(sql, 'SELECT * FROM pos_fiscal_permits_v2 WHERE permit_id=?', [checkout.permit.permitId]);
    if (permit?.state !== 'RESERVED' || permit.checkout_id !== checkout.checkoutId || permit.transaction_id !== checkout.transactionId
        || permit.scope_key !== checkout.scopeKey || permit.expires_at !== checkout.permit.expiresAt || permit.permit_json !== JSON.stringify(checkout.permit)) return false;
    const grant = await row(sql, 'SELECT lease_json FROM pos_offline_fiscal_leases_v1 WHERE lease_id=? AND scope_key=?',
        [checkout.permit.leaseId,checkout.scopeKey]);
    const lease = grant && parse(grant.lease_json);
    if (!lease || lease.authorizationKind !== 'OFFLINE_FISCAL_LEASE_V1') return false;
    try { validateOfflineFiscalPermit(checkout.permit, lease); } catch { return false; }
    // The original effect had to begin under this grant. Expiry or revocation since then is irrelevant to parking.
    const effectAt = Date.parse(checkout.offlineEffectAt || '');
    return effectAt >= Date.parse(lease.issuedAt) && effectAt < Date.parse(lease.validUntil);
}

/** Saves the evidence and detaches it from the register in the caller's writer transaction. */
export async function parkIngenicoPayment(sql: SQL, scopeKey: string, expected?: FiscalWorkflowCheckoutV2, paymentId?: string): Promise<ParkedIngenicoPayment | null> {
    if (expected) {
        const existing = await row(sql, `SELECT * FROM ${holdTable} WHERE scope_key=? AND checkout_id=?
            AND NOT EXISTS(SELECT 1 FROM ${resolutionTable} WHERE checkout_id=${holdTable}.checkout_id)`, [scopeKey,expected.checkoutId]);
        if (existing && existing.original_identity === JSON.stringify(expected) && existing.payment_id === paymentId) return record(existing);
    }
    const current = await row(sql, `SELECT c.* FROM pos_fiscal_checkout_current_v2 p
        JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id AND c.scope_key=p.scope_key WHERE p.scope_key=?`, [scopeKey]);
    if (!current || current.phase !== 'EFFECT_POSSIBLE' || expected && current.checkout_json !== JSON.stringify(expected)) return null;
    const checkout = parse(current.checkout_json) as FiscalWorkflowCheckoutV2 | null;
    if (!isOrdinaryCheckout(checkout, scopeKey, paymentId) || current.checkout_id !== checkout.checkoutId || current.transaction_id !== checkout.transactionId
        || current.cart_identity !== checkout.cartIdentity || current.permit_id !== checkout.permit.permitId || !await hasReservedPermit(sql, checkout)) return null;
    const intent = await readIntent(sql, checkout);
    if (!intent) return null;
    const { checkoutId, transactionId, operationId, cartIdentity, permit } = checkout;
    const [parkedPaymentId] = checkout.paymentIds;
    const linked = await row(sql, `SELECT 1 FROM pos_dispatch_precharge_v1 WHERE checkout_id=? OR transaction_id=?
        UNION ALL SELECT 1 FROM pos_tracking_operations_v1 WHERE checkout_id=? OR transaction_id=?
        UNION ALL SELECT 1 FROM pos_fiscal_return_attempts_v1 WHERE transaction_id=?
        UNION ALL SELECT 1 FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=? OR transaction_id=?
        UNION ALL SELECT 1 FROM pos_fiscal_checkout_retirements_v1 WHERE checkout_id=?
        UNION ALL SELECT 1 FROM pos_offline_fiscal_abandoned_v1 WHERE checkout_id=?
        UNION ALL SELECT 1 FROM pos_fiscal_attempt_releases_v1 WHERE checkout_id=?
        UNION ALL SELECT 1 FROM documents WHERE collection_name IN ('nativeFiscalReservations','fiscalDispatchClaims','reservations','parkedTickets')
            AND EXISTS(SELECT 1 FROM json_tree(documents.data) j WHERE j.type='text' AND j.value COLLATE NOCASE IN (?,?,?,?,?)) LIMIT 1`,
        [checkoutId,transactionId,checkoutId,transactionId,transactionId,checkoutId,transactionId,checkoutId,checkoutId,checkoutId,
            checkoutId,transactionId,permit.permitId,operationId,parkedPaymentId]);
    if (linked) return null;
    await assertRetirementHasNoEffects(sql, { checkoutId, transactionId, permitId: permit.permitId }, {
        targetedQueues: true, paymentPrefix: parkedPaymentId.slice(0,-1), pendingIngenicoPaymentId: parkedPaymentId,
    });
    const createdAt = new Date().toISOString();
    await sql.run(`INSERT INTO ${holdTable}(checkout_id,transaction_id,permit_id,scope_key,operation_id,cart_identity,payment_id,original_identity,intent_json,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`, [checkoutId,transactionId,permit.permitId,scopeKey,operationId,cartIdentity,parkedPaymentId,current.checkout_json,JSON.stringify(intent),createdAt], false);
    await sql.run('DELETE FROM pos_fiscal_checkout_current_v2 WHERE scope_key=? AND checkout_id=?', [scopeKey,checkoutId], false);
    if (Number((await row(sql, 'SELECT changes() count', []))?.count) !== 1) throw Error(held);
    return { checkoutId, scopeKey, operationId, transactionId, cartIdentity, paymentId: parkedPaymentId, amount: intent.amount, currencyCode: intent.currency_code, createdAt };
}

export async function listParkedIngenicoPayments(sql: SQL, scopeKey: string): Promise<ParkedIngenicoPayment[]> {
    const { values } = await sql.query(`SELECT h.* FROM ${holdTable} h LEFT JOIN ${resolutionTable} r ON r.checkout_id=h.checkout_id
        WHERE h.scope_key=? AND r.checkout_id IS NULL ORDER BY h.created_at,h.checkout_id`, [scopeKey]);
    return (values || []).map(record);
}

export async function isParkedIngenicoOperation(sql: SQL, scopeKey: string, operationId: string): Promise<boolean> {
    return !!await row(sql, `SELECT 1 FROM ${holdTable} WHERE scope_key=? AND operation_id=? COLLATE NOCASE`, [scopeKey,operationId]);
}

export async function isParkedIngenicoPayment(sql: SQL, paymentId: string): Promise<boolean> {
    return !!await row(sql, `SELECT 1 FROM ${holdTable} WHERE payment_id=? COLLATE NOCASE
        UNION ALL SELECT 1 FROM ${alternativeTable} a JOIN pos_offline_fiscal_abandoned_v1 r ON r.checkout_id=a.checkout_id
        JOIN json_each(a.payments_json) p ON json_extract(p.value,'$.id')=? COLLATE NOCASE LIMIT 1`, [paymentId,paymentId]);
}

const cents = (amount: number) => Math.round(amount * 100);
const tenderTerms = (payments: readonly PaymentEntry[]) => JSON.stringify(payments.map(payment => ({
    id: payment.id, method: payment.method, methodId: payment.methodId, amount: payment.amount,
    currencyCode: payment.currencyCode, exchangeRate: payment.exchangeRate, amountOriginal: payment.amountOriginal,
})));

function assertManualMethods(config: BusinessConfig, payments: PaymentEntry[]): void {
    const enabled = (config.paymentMethods || []).filter(method => method.isEnabled);
    for (const payment of payments) {
        const method = enabled.find(candidate => candidate.id === payment.methodId);
        const defaultMethod = enabled.length === 0 && allowsDefaultPaymentMethods(config)
            && ['CASH', 'CARD', 'QR'].includes(payment.method) && payment.methodId === payment.method;
        if (!defaultMethod && (!method || method.integrationMode === 'INTEGRATED' || method.integrationId
            || method.integration && method.integration !== 'NONE'
            || isLoyaltyRedeemMethod(method.sourceType || method.type, method.name, method.id)
            || resolvePaymentMethodTypeForRuntime(method.type, method.name, method.id) !== payment.method)) throw Error(alternativeRequired);
    }
}

/** Admission runs under the fiscal writer before creating another checkout or reserving a permit. */
export async function planIngenicoAlternativeSale(sql: SQL, scopeKey: string, heldCheckoutId: string, cartIdentity: string,
    operationId: string, payments: readonly PaymentEntry[]): Promise<{ existing: FiscalWorkflowCheckoutV2 } | { tender: IngenicoAlternativeTenders }> {
    const snapshot = localTenderSnapshot(payments);
    if (!snapshot || !uuidOnly.test(operationId)) throw Error(alternativeRequired);
    const hold = await row(sql, `SELECT * FROM ${holdTable} WHERE scope_key=? AND checkout_id=?`, [scopeKey,heldCheckoutId]);
    if (!hold || hold.cart_identity !== cartIdentity || operationId.toLowerCase() === hold.operation_id.toLowerCase()
        || snapshot.some(payment => payment.id.toLowerCase().startsWith(hold.payment_id.slice(0,-1).toLowerCase()))) throw Error(held);
    const amount = record(hold).amount;

    const linked = await row(sql, `SELECT a.*,c.checkout_json,p.checkout_id current_id FROM ${alternativeTable} a
        JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=a.checkout_id
        LEFT JOIN pos_fiscal_checkout_current_v2 p ON p.scope_key=a.scope_key WHERE a.held_checkout_id=?
        AND NOT EXISTS(SELECT 1 FROM pos_offline_fiscal_abandoned_v1 r WHERE r.checkout_id=a.checkout_id)`, [heldCheckoutId]);
    if (linked) {
        const checkout = parse(linked.checkout_json) as FiscalWorkflowCheckoutV2;
        if (!checkout?.ingenicoAlternative || checkout.ingenicoAlternative.heldCheckoutId !== heldCheckoutId || checkout.ingenicoAlternative.amount !== amount || checkout.scopeKey !== scopeKey
            || checkout.transactionId !== linked.transaction_id || checkout.cartIdentity !== cartIdentity
            || checkout.operationId !== linked.operation_id || checkout.permit?.permitId !== linked.permit_id || !checkout.permit.leaseId
            || JSON.stringify(checkout.ingenicoAlternative.payments) !== linked.payments_json || tenderTerms(snapshot) !== tenderTerms(checkout.ingenicoAlternative.payments)) {
            throw Error('INGENICO_ALTERNATIVE_TENDER_CHANGED');
        }
        if (checkout.phase !== 'COMMITTED' && checkout.phase !== 'ACKNOWLEDGED' && linked.current_id !== checkout.checkoutId) throw Error(held);
        return { existing: checkout };
    }
    if (await row(sql, `SELECT 1 FROM ${resolutionTable} WHERE checkout_id=?`, [heldCheckoutId])) throw Error(held);
    const original = parse(hold.original_identity) as FiscalWorkflowCheckoutV2 | null;
    if (!isOrdinaryCheckout(original, scopeKey, hold.payment_id) || !await hasReservedPermit(sql, original)
        || JSON.stringify(await readIntent(sql, original)) !== hold.intent_json) throw Error(held);

    const current = await row(sql, `SELECT c.phase FROM pos_fiscal_checkout_current_v2 p
        JOIN pos_fiscal_checkouts_v2 c ON c.checkout_id=p.checkout_id WHERE p.scope_key=?`, [scopeKey]);
    if (current && current.phase !== 'ACKNOWLEDGED') throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
    const configRow = await row(sql, "SELECT data FROM documents WHERE collection_name='config' AND doc_id='current'", []);
    const config = configRow && parse(configRow.data) as BusinessConfig | null;
    if (!config || cents(snapshot.reduce((sum,payment) => sum + payment.amount,0)) < cents(amount)) throw Error(alternativeRequired);
    assertManualMethods(config, snapshot);
    const ids = JSON.stringify(snapshot.map(payment => payment.id));
    if (await row(sql, `SELECT 1 FROM json_each(?) incoming WHERE EXISTS(SELECT 1 FROM payment_intents_v2 i WHERE i.payment_id=incoming.value COLLATE NOCASE)
        OR EXISTS(SELECT 1 FROM ${alternativeTable} a JOIN json_each(a.payments_json) p ON json_extract(p.value,'$.id')=incoming.value COLLATE NOCASE) LIMIT 1`, [ids])) throw Error(alternativeRequired);
    return { tender: { heldCheckoutId, amount, payments: snapshot } };
}

export async function bindIngenicoAlternativeSale(sql: SQL, checkout: FiscalWorkflowCheckoutV2, tender: IngenicoAlternativeTenders): Promise<void> {
    if (!checkout.permit?.leaseId || checkout.allocation || checkout.fiscalSaleContext) throw Error(alternativeRequired);
    checkout.ingenicoAlternative = tender;
    await sql.run(`INSERT INTO ${alternativeTable}(held_checkout_id,checkout_id,transaction_id,operation_id,permit_id,scope_key,cart_identity,payments_json,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`, [tender.heldCheckoutId,checkout.checkoutId,checkout.transactionId,checkout.operationId,checkout.permit.permitId,
        checkout.scopeKey,checkout.cartIdentity,JSON.stringify(tender.payments),new Date().toISOString()], false);
}

export function assertIngenicoAlternativeMarker(checkout: FiscalWorkflowCheckoutV2, paymentId: string): void {
    if (checkout.ingenicoAlternative && !checkout.ingenicoAlternative.payments.some(payment => payment.id === paymentId)) throw Error(alternativeRequired);
}

/** Never trust UI metadata or gateway-looking payment fields during the atomic sale commit. */
export async function assertIngenicoAlternativeCommit(sql: SQL, checkout: FiscalWorkflowCheckoutV2, source: Transaction): Promise<void> {
    const tender = checkout.ingenicoAlternative;
    if (!tender) return;
    const hold = await row(sql, `SELECT h.* FROM ${alternativeTable} a JOIN ${holdTable} h ON h.checkout_id=a.held_checkout_id
        JOIN pos_fiscal_checkout_current_v2 p ON p.checkout_id=a.checkout_id AND p.scope_key=a.scope_key
        WHERE a.checkout_id=? AND a.held_checkout_id=? AND a.transaction_id=? AND a.operation_id=? AND a.permit_id=?
          AND a.scope_key=? AND a.cart_identity=? AND a.payments_json=?`, [checkout.checkoutId,tender.heldCheckoutId,checkout.transactionId,
        checkout.operationId,checkout.permit?.permitId,checkout.scopeKey,checkout.cartIdentity,JSON.stringify(tender.payments)]);
    if (!hold || checkout.phase !== 'EFFECT_POSSIBLE' || checkout.paymentIds.length !== tender.payments.length
        || !tender.payments.every(payment => checkout.paymentIds.includes(payment.id))) throw Error(alternativeRequired);
    const snapshot = localTenderSnapshot(source.payments);
    const voluntaryTip = source.voluntaryTipAmount ?? 0;
    if (!snapshot || tenderTerms(snapshot) !== tenderTerms(tender.payments) || !Number.isFinite(source.total)
        || !Number.isFinite(voluntaryTip) || voluntaryTip < 0 || cents(source.total + voluntaryTip) !== cents(record(hold).amount)) throw Error(alternativeRequired);
    const original = parse(hold.cart_identity);
    if (!original || (source.customerId || null) !== (original.customerId || null) || source.ncfType !== original.fiscalType
        || source.items.length !== original.items.length || !original.items.every((expected: Transaction['items'][number]) =>
            source.items.some(item => item.cartId === expected.cartId && item.id === expected.id && item.quantity === expected.quantity && item.price === expected.price))) throw Error(held);
}

/** Authorized no-charge retirement keeps the hold evidence and does not touch the active checkout. */
export async function resolveParkedIngenicoWithoutCharge(sql: SQL, scopeKey: string, checkoutId: string, approval: OfflineMarkerSupervisorApproval): Promise<boolean> {
    const hold = await row(sql, `SELECT h.* FROM ${holdTable} h LEFT JOIN ${resolutionTable} r ON r.checkout_id=h.checkout_id
        WHERE h.scope_key=? AND h.checkout_id=? AND r.checkout_id IS NULL`, [scopeKey,checkoutId]);
    if (!hold) return false;
    const checkout = parse(hold.original_identity) as FiscalWorkflowCheckoutV2 | null;
    const current = await row(sql, 'SELECT checkout_json,phase FROM pos_fiscal_checkouts_v2 WHERE checkout_id=?', [checkoutId]);
    if (!isOrdinaryCheckout(checkout, scopeKey, hold.payment_id) || current?.checkout_json !== hold.original_identity
        || current.phase !== checkout.phase || !await hasReservedPermit(sql, checkout)
        || await row(sql, 'SELECT 1 FROM pos_fiscal_checkout_current_v2 WHERE checkout_id=?', [checkoutId])
        || JSON.stringify(await readIntent(sql, checkout)) !== hold.intent_json) throw Error(held);
    const { userId,roleId } = await markerSupervisor(sql, approval);
    const now = new Date().toISOString();
    await sql.run(`INSERT INTO ${resolutionTable}(checkout_id,actor_id,actor_role_id,created_at,reason)
        VALUES(?,?,?,?,'SUPERVISOR_CONFIRMED_NO_CHARGE')`, [checkoutId,userId,roleId,now], false);
    await sql.run(`UPDATE payment_intents_v2 SET status='DECLINED',response_code='SUPERVISOR_NO_CHARGE',
        last_error=last_error || ' | Confirmado sin cobro por ' || ?,updated_at=? WHERE transaction_id=? AND payment_id=?`,
        [userId,now,checkout.transactionId,hold.payment_id], false);
    if (Number((await row(sql, 'SELECT changes() count', []))?.count) !== 1) throw Error(held);
    await assertDeclinedAzulPayment(sql, checkout, hold.payment_id);
    await assertRetirementHasNoEffects(sql, { checkoutId,transactionId: checkout.transactionId,permitId: checkout.permit.permitId }, {
        targetedQueues: true, releasedPayments: [hold.payment_id], paymentPrefix: hold.payment_id.slice(0,-1),
    });
    await sql.run(`INSERT INTO pos_offline_fiscal_abandoned_v1(checkout_id,transaction_id,permit_id,scope_key,operation_id,original_identity,created_at,reason)
        VALUES(?,?,?,?,?,?,?,'PREPARED_WITHOUT_EFFECTS')`, [checkoutId,checkout.transactionId,checkout.permit.permitId,scopeKey,checkout.operationId,hold.original_identity,now], false);
    return true;
}
