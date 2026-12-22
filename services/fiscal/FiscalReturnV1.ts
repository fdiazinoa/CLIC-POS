import type { Transaction, CartItem } from '../../types';
import type { FiscalWorkflowScope, FiscalWorkflowCheckoutV2, FiscalWorkflowPermitV2 } from './FiscalWorkflowV2Types';
import { sha256Utf8 } from '../sync/LargeMasterSyncV3Client';
export const RETURN_PROFILE = 'ORDINARY_RETURN_DOP_V1' as const;
export const canonicalReturn = (v: any): any => Array.isArray(v) ? v.map(canonicalReturn) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, canonicalReturn(v[k])])) : v;
export const returnJSON = (v: unknown) => JSON.stringify(canonicalReturn(v));
export const returnDigest = (value: unknown) => sha256Utf8(returnJSON({ schemaVersion: 1, source: 'ERP_POS_FISCAL_RETURN_V1', value }));
export const returnNeed = (ok: unknown, code = 'FISCAL_RETURN_PROOF_INVALID'): void => { if (!ok)
    throw Error(code); };
export type ReturnReference = NonNullable<FiscalWorkflowPermitV2['originalReference']>;
export type ReturnSettlementDestination = 'ORIGINAL_PAYMENT' | 'CUSTOMER_CREDIT';
export interface ReturnSettlementSelection { schemaVersion: 1; destination: ReturnSettlementDestination; }
export interface ReturnSettlementAuthorization extends ReturnSettlementSelection {
 currency: 'DOP'; total: number; debtReduction: number; refundAmount: number; customerCreditAmount: number;
 customerId: string | null; advanceAccount: string | null; fundingPayments: Array<{id:string;methodId:string;method:string;amount:number;currency:'DOP'}>;
}
export const RETURN_CREDIT_PATH = '/api/sync/fiscal/workflow/v2/return/credit/apply';
export function assertReturnSettlementCapability(c: ReturnCapability, scope: FiscalWorkflowScope) {
 assertReturnAdmission(c, scope);
 returnNeed(c.settlement?.schemaVersion===1 && c.settlement.enabled===true && c.settlement.defaultDestination==='ORIGINAL_PAYMENT'
  && sameReturn(c.settlement.destinations,['ORIGINAL_PAYMENT','CUSTOMER_CREDIT']) && c.settlement.requiresEmptyPayments===true
  && c.settlement.creditApplicationPath===RETURN_CREDIT_PATH,'FISCAL_RETURN_SETTLEMENT_DISABLED');
}
const cents = (n:any) => { returnNeed(typeof n==='number'&&Number.isFinite(n)&&n>=0&&Number.isSafeInteger(Math.round(n*100))&&Math.abs(n*100-Math.round(n*100))<1e-6,'FISCAL_RETURN_SETTLEMENT_INVALID');return Math.round(n*100); };
const erpUuid = (n:any) => typeof n==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(n);
export function assertReturnSettlement(s:any, selection:ReturnSettlementSelection) {
 const a=s.settlement as ReturnSettlementAuthorization;
 returnNeed(selection?.schemaVersion===1&&['ORIGINAL_PAYMENT','CUSTOMER_CREDIT'].includes(selection.destination)
  &&a?.schemaVersion===1&&a.destination===selection.destination&&a.currency==='DOP','FISCAL_RETURN_SETTLEMENT_INVALID');
 returnNeed(cents(a.total)===cents(s.total)&&cents(a.total)===cents(a.debtReduction)+cents(a.refundAmount)+cents(a.customerCreditAmount)
  &&cents(s.pendingBalance)===cents(a.debtReduction)&&cents(s.paidAmount)===cents(a.refundAmount),'FISCAL_RETURN_SETTLEMENT_INVALID');
 returnNeed(!a.customerId||erpUuid(a.customerId),'FISCAL_RETURN_CUSTOMER_SCOPE_REQUIRED');
 returnNeed(a.customerId===(s.erpCustomerId??null),'FISCAL_RETURN_CUSTOMER_SCOPE_REQUIRED');
 const payments=(rows:any)=> {returnNeed(Array.isArray(rows),'FISCAL_RETURN_PAYMENT_INVALID');const ids=new Set();for(const p of rows){returnNeed(erpUuid(p.id)&&!ids.has(p.id)&&typeof p.methodId==='string'&&p.methodId.length>0&&typeof p.method==='string'&&p.method.length>0&&p.currency==='DOP'&&cents(p.amount)>0,'FISCAL_RETURN_PAYMENT_INVALID');ids.add(p.id);}return rows.reduce((n:number,p:any)=>n+cents(p.amount),0);};
 returnNeed(payments(a.fundingPayments)===cents(a.refundAmount)+cents(a.customerCreditAmount),'FISCAL_RETURN_PAYMENT_INVALID');
 returnNeed(payments(s.paymentCommands)===cents(a.refundAmount)&&Array.isArray(s.liquidityTargets),'FISCAL_RETURN_PAYMENT_INVALID');
 if(a.destination==='CUSTOMER_CREDIT') returnNeed(erpUuid(a.customerId)&&typeof a.advanceAccount==='string'&&a.advanceAccount.length>0&&cents(a.refundAmount)===0&&s.paymentCommands.length===0&&s.liquidityTargets.length===0,'FISCAL_RETURN_CUSTOMER_SCOPE_REQUIRED');
 else returnNeed(cents(a.customerCreditAmount)===0&&a.advanceAccount===null&&sameReturn(a.fundingPayments,s.paymentCommands),'FISCAL_RETURN_SETTLEMENT_INVALID');
 returnNeed(s.liquidityTargets.length===s.paymentCommands.length&&s.liquidityTargets.every((t:any)=>s.paymentCommands.some((p:any)=>p.id===t.paymentId&&p.methodId===t.methodId&&cents(p.amount)===cents(t.amount))&&typeof t.accountCode==='string'&&t.accountCode.length>0),'FISCAL_RETURN_PAYMENT_INVALID');
}
export interface ReturnCommand {
    schemaVersion: 1;
    settlement?: ReturnSettlementSelection;
    capability: 'fiscalReturnV1';
    operationId: string;
    checkoutId: string;
    transactionId: string;
    authorizationId: string;
    authorityHash: string;
    originalReference: ReturnReference;
    lines: Array<{
        cartId: string;
        quantity: number;
        stockDisposition: 'RESTOCK' | 'DAMAGED' | 'SERVICE';
    }>;
    payments: Array<{
        id: string;
        methodId: string;
        amount: number;
        currency: 'DOP';
    }>;
    financialEventId: string;
    inventoryMovementIds: string[];
}
export interface ReturnContract {
    schemaVersion: 1;
    profile: typeof RETURN_PROFILE;
    preparationId: string;
    returnSnapshotDigest: string;
    originalReference: ReturnReference;
    localCommittedAt: string;
}
export const RETURN_DIGEST_WIRE_SCHEME = 'ERP_POS_FISCAL_RETURN_V1_PG_CANONICAL_UTF8_SHA256_V1';
export interface ReturnDigestProof { returnSnapshotDigestScheme: string; returnSnapshotDigestInput: string; }
export interface ReturnPreparation {
    returnSnapshotDigestScheme?: string;
    returnSnapshotDigestInput?: string;
    schemaVersion: 1;
    profile: typeof RETURN_PROFILE;
    preparationId: string;
    operationId: string;
    checkoutId: string;
    transactionId: string;
    financialEventId: string;
    inventoryMovementIds: string[];
    authorizationId: string;
    authorityHash: string;
    scope: FiscalWorkflowScope;
    environment: number;
    issuerRnc: string;
    originalReference: ReturnReference;
    originalProofDigest: string;
    returnSnapshot: Record<string, any>;
    returnSnapshotDigest: string;
    reservationState: 'PREPARED';
    preparedAt: string;
    expiresAt: string;
}
export interface ReturnAttempt {
    id: string;
    slot: string;
    scope: FiscalWorkflowScope;
    intent: string;
    operationId: string;
    replacementOperationId?: string;
    financialEventId: string;
    paymentEventId: string;
    paymentIds: string[];
    phase: 'WAITING_AUTHORITY' | 'PREPARING' | 'PREPARED' | 'SEALED' | 'COMMITTED';
    checkout?: FiscalWorkflowCheckoutV2;
    commandBytes?: string;
    preparation?: ReturnPreparation;
    preparationDigestProof?: ReturnDigestProof;
    localCommittedAt?: string;
    admission?: any;
    settlementSelection?: ReturnSettlementSelection;
    source?: Transaction;
    committedSource?: Transaction;
}
export interface ReturnCapability {
    settlement?: {schemaVersion:1;enabled:boolean;defaultDestination:ReturnSettlementDestination;destinations:ReturnSettlementDestination[];requiresEmptyPayments:true;creditApplicationPath:string};
    schemaVersion: 1;
    version: 1;
    capability: 'fiscalReturnV1';
    profile: typeof RETURN_PROFILE;
    enabled: boolean;
    ready: boolean;
    operationKind: 'RETURN';
    ncfType: 'E34';
    birthSchemaVersion: 3;
    eventSchemaVersion: 1;
    scope: FiscalWorkflowScope;
    bindingAuthorityHash: string;
    authorizationId: string;
    authorityHash: string;
    environment: number;
    issuerRnc: string;
    requiresOnlinePreparation: true;
    readiness: {
        admission: boolean;
        recovery: boolean;
        bank: boolean;
    };
    transport: {
        requiresPreservedOuterContract: boolean;
        batch: {
            path: string;
            enabled: boolean;
        };
        singular: {
            path: string;
            enabled: boolean;
        };
    };
}
export const sameReturn = (a: unknown, b: unknown) => returnJSON(a) === returnJSON(b);
const uuid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(v);
const loyaltySnapshotOk = (s: any) => s?.loyaltyDisposition === 'NO_EFFECT_VERIFIED' || (s?.loyaltyDisposition === 'REVERSED' && uuid(s?.loyaltyReversal?.movementId) && Number.isInteger(s?.loyaltyReversal?.points) && s.loyaltyReversal.points > 0);
/** The ERP creates the preparation before the POS receives it. Allow for the grant clock's sampling drift. */
export function returnFiscalTime(preparation: ReturnPreparation, clockMs: number): number {
    const preparedAt = Date.parse(preparation.preparedAt);
    return preparedAt > clockMs && preparedAt - clockMs <= 1000 ? preparedAt : clockMs;
}
export function assertReturnAdmission(c: ReturnCapability, scope: FiscalWorkflowScope, p?: ReturnPreparation, now = Date.now()) {
    returnNeed(c?.schemaVersion === 1 && c.version === 1 && c.capability === 'fiscalReturnV1' && c.profile === RETURN_PROFILE && c.enabled === true && c.ready === true && c.readiness?.admission === true && c.operationKind === 'RETURN' && c.ncfType === 'E34' && c.birthSchemaVersion === 3 && c.eventSchemaVersion === 1 && c.requiresOnlinePreparation === true && sameReturn(c.scope, scope) && uuid(c.authorizationId) && /^[a-f0-9]{64}$/.test(c.authorityHash) && /^[a-f0-9]{64}$/.test(c.bindingAuthorityHash) && [0, 1, 2].includes(c.environment) && /^\d{9}(?:\d{2})?$/.test(c.issuerRnc), 'FISCAL_RETURN_AUTHORITY_REQUIRED');
    returnNeed(c.transport?.requiresPreservedOuterContract === true && ((c.transport.batch?.enabled === true && c.transport.batch.path === '/api/sync/inbox/batch') || (c.transport.singular?.enabled === true && c.transport.singular.path === '/api/sync/inbox')), 'FISCAL_RETURN_TRANSPORT_REQUIRED');
    if (!p) return;
    returnNeed(p.authorizationId === c.authorizationId && p.authorityHash === c.authorityHash && p.environment === c.environment
        && p.issuerRnc === c.issuerRnc && sameReturn(p.scope, scope), 'FISCAL_RETURN_AUTHORITY_REQUIRED');
    const preparedAt = Date.parse(p.preparedAt);
    const expiresAt = Date.parse(p.expiresAt);
    returnNeed(Number.isFinite(now) && Number.isFinite(preparedAt) && Number.isFinite(expiresAt) && preparedAt <= expiresAt);
    returnNeed(preparedAt <= now, 'FISCAL_RETURN_POS_CLOCK_BEHIND');
    returnNeed(now <= expiresAt, 'FISCAL_RETURN_PREPARATION_EXPIRED');
}
/** Verify the exact PostgreSQL UTF-8 input before interpreting any snapshot values. */
export async function assertReturnSnapshotDigest(p: Pick<ReturnPreparation, 'returnSnapshot' | 'returnSnapshotDigest' | 'returnSnapshotDigestScheme' | 'returnSnapshotDigestInput'>, supplement?: ReturnDigestProof): Promise<void> {
    const proof = supplement || p;
    if (supplement) {
        returnNeed(Object.keys(supplement).sort().join(',') === 'returnSnapshotDigestInput,returnSnapshotDigestScheme', 'FISCAL_RETURN_DIGEST_WIRE_INVALID');
        returnNeed(p.returnSnapshotDigestScheme === undefined && p.returnSnapshotDigestInput === undefined, 'FISCAL_RETURN_DIGEST_WIRE_CONFLICT');
    }
    returnNeed(proof.returnSnapshotDigestScheme === RETURN_DIGEST_WIRE_SCHEME, 'FISCAL_RETURN_DIGEST_WIRE_SCHEME_REQUIRED');
    const raw = proof.returnSnapshotDigestInput;
    returnNeed(typeof raw === 'string' && raw.length <= 1000000 && typeof p.returnSnapshotDigest === 'string' && /^[a-f0-9]{64}$/.test(p.returnSnapshotDigest), 'FISCAL_RETURN_DIGEST_WIRE_REQUIRED');
    returnNeed(await sha256Utf8(raw!) === p.returnSnapshotDigest, 'FISCAL_RETURN_DIGEST_WIRE_HASH_MISMATCH');
    let envelope: any;
    try { envelope = JSON.parse(raw!); } catch { throw Error('FISCAL_RETURN_DIGEST_WIRE_ENVELOPE_INVALID'); }
    const object = (value: any) => value !== null && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
    returnNeed(object(envelope) && Object.keys(envelope).sort().join(',') === 'schemaVersion,source,value' && envelope.schemaVersion === 1 && envelope.source === 'ERP_POS_FISCAL_RETURN_V1' && object(envelope.value) && object(p.returnSnapshot), 'FISCAL_RETURN_DIGEST_WIRE_ENVELOPE_INVALID');
    // Iterative traversal avoids stack overflow on hostile/deep JSON. The response-size
    // limit bounds work; types/own keys/array order are compared without coercion.
    const pending: Array<[any, any]> = [[envelope.value, p.returnSnapshot]];
    while (pending.length) {
        const [a, b] = pending.pop()!;
        returnNeed(typeof a === typeof b, 'FISCAL_RETURN_DIGEST_WIRE_VALUE_MISMATCH');
        if (typeof a === 'number') {
            returnNeed(Number.isFinite(a) && Number.isFinite(b) && (!Number.isInteger(a) || Number.isSafeInteger(a)) && (!Number.isInteger(b) || Number.isSafeInteger(b)), 'FISCAL_RETURN_DIGEST_WIRE_NUMBER_UNSUPPORTED');
            returnNeed(a === b, 'FISCAL_RETURN_DIGEST_WIRE_VALUE_MISMATCH');
        } else if (a === null || b === null || typeof a !== 'object') {
            returnNeed((a === null || ['string', 'boolean'].includes(typeof a)) && a === b, 'FISCAL_RETURN_DIGEST_WIRE_VALUE_MISMATCH');
        } else {
            returnNeed(Array.isArray(a) === Array.isArray(b) && (Array.isArray(a) || object(a) && object(b)), 'FISCAL_RETURN_DIGEST_WIRE_VALUE_MISMATCH');
            const ak = Object.keys(a), bk = Object.keys(b);
            returnNeed(ak.length === bk.length && (!Array.isArray(a) || a.length === b.length) && ak.every(k => Object.hasOwn(b, k)), 'FISCAL_RETURN_DIGEST_WIRE_VALUE_MISMATCH');
            for (const key of ak) pending.push([a[key], b[key]]);
        }
    }
}
/** The ERP assigns this profile only from the sealed, accepted original E32. */
export function isConsumerFinalE32Return(p: ReturnPreparation): boolean {
    const s = p.returnSnapshot;
    return s?.consumerFinalE32 === true && /^E32\d{10}$/.test(p.originalReference?.ncf)
        && sameReturn(s.originalReference, p.originalReference)
        && !s.buyer?.taxId;
}

export async function assertReturnPreparation(p: ReturnPreparation, a: ReturnAttempt) {
    const c: ReturnCommand = JSON.parse(a.commandBytes!);
    returnNeed(p?.schemaVersion === 1 && p.profile === RETURN_PROFILE && uuid(p.preparationId) && p.reservationState === 'PREPARED' && ['operationId', 'checkoutId', 'transactionId', 'financialEventId', 'authorizationId', 'authorityHash'].every(k => (p as any)[k] === (c as any)[k]) && sameReturn(p.scope, a.scope) && sameReturn(p.originalReference, c.originalReference) && sameReturn(p.inventoryMovementIds, c.inventoryMovementIds) && p.environment === c.originalReference.environment && p.issuerRnc === c.originalReference.issuerRnc && /^[a-f0-9]{64}$/.test(p.originalProofDigest) && Date.parse(p.preparedAt) < Date.parse(p.expiresAt));
    const s = p.returnSnapshot;
    await assertReturnSnapshotDigest(p, a.preparationDigestProof);
    if (Object.hasOwn(s || {}, 'consumerFinalE32'))
        returnNeed(isConsumerFinalE32Return(p), 'FISCAL_RETURN_CONSUMER_FINAL_PROFILE_INVALID');
    returnNeed(s?.schemaVersion === 1 && s.profile === RETURN_PROFILE && s.currency === 'DOP' && s.exchangeRate === 1 && loyaltySnapshotOk(s) && /^[a-f0-9]{64}$/.test(s.loyaltyProofDigest) && sameReturn(s.originalReference, c.originalReference));
    returnNeed(Array.isArray(s.lines) && s.lines.length === c.lines.length && new Set(s.lines.map((l: any) => l.cartId)).size === s.lines.length && Array.isArray(s.paymentCommands) && (c.settlement ? c.payments.length===0 : s.paymentCommands.length === c.payments.length));
    for (const l of s.lines) {
        const requested = c.lines.find(x => x.cartId === l.cartId);
        returnNeed(requested && l.quantity === requested.quantity && l.stockDisposition === requested.stockDisposition && l.originalItem?.id === l.itemId && l.originalItem?.cartId === l.cartId && Array.isArray(l.inventoryEntries) && l.inventoryEntries.length <= 1 && l.inventoryEntries.every((e: any) => e.itemId === l.itemId && Number.isFinite(e.quantity) && e.quantity > 0 && Number.isFinite(e.unitCost) && e.unitCost >= 0));
    }
    if(c.settlement) assertReturnSettlement(s,c.settlement);
    for (const payment of c.settlement ? [] : s.paymentCommands) {
        const requested = c.payments.find(x => x.id === payment.id);
        returnNeed(requested && sameReturn({ ...payment, method: undefined }, requested) && ['CASH', 'CARD', 'TRANSFER', 'CREDIT', 'OTHER'].includes(payment.method), 'FISCAL_RETURN_PAYMENT_INVALID');
    }
    const money = (n: any) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && Number.isSafeInteger(Math.round(n * 100)) && Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
    returnNeed(['netAmount', 'taxAmount', 'total', 'discountAmount', 'pendingBalance', 'paidAmount'].every(k => money(s[k])) && Math.round((s.netAmount + s.taxAmount) * 100) === Math.round(s.total * 100) && Math.round((s.pendingBalance + s.paidAmount + (c.settlement ? s.settlement.customerCreditAmount : 0)) * 100) === Math.round(s.total * 100) && Math.round(s.paymentCommands.reduce((n: number, x: any) => n + x.amount, 0) * 100) === Math.round(s.paidAmount * 100));
}
export function buildReturnSource(a: ReturnAttempt, original: Transaction, seriesId: string, user: {
    id: string;
    name: string;
}): Transaction {
    const p = a.preparation!, s = p.returnSnapshot, c = a.checkout!;
    const items = s.lines.map((l: any) => ({ ...l.originalItem, id: l.itemId, cartId: l.cartId, quantity: l.quantity, price: l.unitPrice, discountAmount: l.discountAmount,
        netAmount: l.netAmount, taxAmount: l.taxAmount, totalAmount: l.totalAmount, cost: l.inventoryEntries[0]?.unitCost ?? 0,
        ...(l.originalItem.inventoryPresentation ? { inventoryPresentation: { ...l.originalItem.inventoryPresentation, commercialQuantity: l.quantity, baseQuantity: l.inventoryEntries[0]?.quantity } } : {}) })) as CartItem[];
    return { terminalId: p.scope.terminalId, isTaxIncluded: original.isTaxIncluded, serviceType: original.serviceType, serviceTaxPolicySnapshot: original.serviceTaxPolicySnapshot, id: c.transactionId, displayId: undefined, seriesId, seriesNumber: undefined, globalSequence: undefined, date: c.offlineSaleDate!, documentType: 'REFUND', status: 'REFUNDED', items,
        ...(s.settlement?{returnSettlementV1:structuredClone(s.settlement)}:{}),
        refundReason: JSON.parse(a.intent).reason, total: s.total, netAmount: s.netAmount, taxAmount: s.taxAmount, discountAmount: s.discountAmount, serviceChargeAmount: s.sourceServiceChargeAmount,
        customerId: s.sourceCustomerId ?? undefined, customerSnapshot: s.buyer, customerName: s.buyer?.name, payments: s.paymentCommands as any, currency: 'DOP', exchangeRate: 1,
        pendingBalance: s.pendingBalance, paidAmount: s.paidAmount, taxBreakdown: s.taxBreakdown, userId: user.id, userName: user.name,
        relatedTransactions: [], zReportId: undefined, originalTransactionId: p.originalReference.transactionId, original_transaction_id: p.originalReference.transactionId,
        affectedNCF: p.originalReference.ncf, affectedInvoiceNumber: s.originalDisplayId, affectedInvoiceDate: s.originalDate, modificationCode: s.modificationCode,
        fiscalMode: 'ECF', fiscalProvider: 'MSELLER', ncf: c.allocation!.ncf, ncfType: 'E34', electronicNcf: c.allocation!.ncf, legacyNcf: undefined, fiscalIssuance: c.allocationIssuance,
        fiscalEnvironment: p.environment, fiscalWorkflowCheckoutId: c.checkoutId, fiscalAllocationAuthorizationId: p.authorizationId,
        fiscalSyncStatus: 'PENDING', fiscalSyncError: undefined, fiscalReferenceId: undefined, fiscalCertifiedNcf: undefined, fiscalStatusProof: undefined,
        fiscalPrintProof: undefined, fiscalQrUrl: undefined, fiscalSecurityCode: undefined, fiscalSignedAt: undefined, fiscalProviderStatus: undefined,
        fiscalSubmissionScope: undefined, fiscalLookupApproval: undefined, syncStatus: 'PENDING' } as Transaction;
}
/** RETURN_V1 carries stock through the sealed snapshot and movement IDs.
 * The inventory presentation extension is only negotiated for sales. Keep the
 * descriptor on the local transaction and project the same wire copy for status. */
export function returnWireTransaction(source: Transaction): Transaction {
    if (!source.items.some(line => line.inventoryPresentation !== undefined)) return source;
    returnNeed(source.documentType === 'REFUND' && source.ncfType === 'E34' && source.inventoryPresentationContract === undefined);
    return { ...source, items: source.items.map(({ inventoryPresentation: _presentation, ...item }) => item) };
}

export function returnContract(a: ReturnAttempt): ReturnContract { return { schemaVersion: 1, profile: RETURN_PROFILE, preparationId: a.preparation!.preparationId, returnSnapshotDigest: a.preparation!.returnSnapshotDigest, originalReference: a.preparation!.originalReference, localCommittedAt: a.localCommittedAt! }; }
/** This is authenticated identity metadata, not RETURN admission authority. */
export function validOrdinaryReturnReference(source: Transaction, state: import('./FiscalWorkflowV2Types').FiscalWorkflowStateV2): boolean {
    const reference = state.originalReference;
    return Boolean(reference && Object.keys(reference).sort().join(',') === 'documentId,environment,issuerRnc,ncf,sourceChecksum,transactionId'
        && uuid(reference.documentId) && reference.transactionId === source.id && reference.ncf === source.ncf
        && reference.ncf === state.ncf && reference.issuerRnc === state.issuerRnc && reference.environment === state.environment
        && reference.sourceChecksum === state.checksumV1 && /^[a-f0-9]{64}$/.test(reference.sourceChecksum));
}
export function originalReferencePendingCode(reason: unknown): string {
    return typeof reason === 'string' && /^FISCAL_ORIGINAL_REFERENCE_[A-Z0-9_]{1,96}$/.test(reason)
        ? reason : 'FISCAL_RETURN_ACCEPTED_ORIGINAL_REQUIRED';
}
export function returnPreparationTimingMessage(code: unknown): string | undefined {
    if (code === 'FISCAL_RETURN_POS_CLOCK_BEHIND')
        return 'El reloj de esta caja está atrasado. Ajusta la fecha y la hora y vuelve a intentar la misma nota de crédito.';
    if (code === 'FISCAL_RETURN_PREPARATION_EXPIRED')
        return 'La preparación de esta nota de crédito venció. Pide a un supervisor que revise el intento antes de continuar.';
}
export function returnOperatorMessage(error: unknown): string {
    const code = (error as Error)?.message || '';
    const timing = returnPreparationTimingMessage(code);
    if (timing) return timing;
    // A deterministic ERP validation on one line is retryable; the cashier only needs the next step.
    if (/LINE_TAX_ATTRIBUTION|TAX_ATTRIBUTION_REQUIRED/.test(code))
        return 'No se pudo preparar la nota de crédito de esta línea. Reintenta la devolución; se conserva la misma operación y no se emitió ningún comprobante.';
    if (/FISCAL_RETURN_.*(?:SETTLEMENT|CUSTOMER|ADVANCE|WALLET|DEBT|CREDIT|PAYMENT_ATTRIBUTION|PAYMENT_EXCEEDED)/.test(code))
        return 'El ERP retuvo esta liquidación. Revisa el cliente, la deuda y la configuración de saldo; se conserva la misma operación.';
    if ((error as Error)?.name === 'AbortError' || code === 'FISCAL_RETURN_REQUEST_TIMEOUT')
        return 'El ERP no respondió a tiempo. La devolución conserva su operación para continuar desde el mismo intento.';
    if (code === 'FISCAL_RETURN_RECOVERY_REQUIRED')
        return 'Hay una reserva fiscal pendiente que requiere revisión antes de continuar. Se conserva la devolución.';
    if (code === 'FISCAL_ORIGINAL_REFERENCE_STORAGE_UNAVAILABLE')
        return 'El ERP no pudo verificar la factura original. La devolución sigue pendiente; vuelve a consultar cuando haya conexión.';
    if (/CONFLICT|MISMATCH|PROOF|REFERENCE|SOURCE|BUYER/.test(code))
        return 'Esta devolución necesita revisión del documento original. No se emitió otra nota de crédito.';
    if (/PAYMENT|BANK/.test(code))
        return 'El medio de reembolso requiere revisión. La devolución sigue pendiente.';
    if (/CONSUMER_FINAL_FULL_CASH/.test(code))
        return 'Esta factura es de cliente final (sin RNC): el ERP solo permite anularla completa. Para devolver una línea, la venta debe tener un cliente identificado con RNC.';
    if (/AUTHORITY_REQUIRED|STORAGE_NOT_READY/.test(code))
        return 'La reserva fiscal de la caja no está lista para esta devolución. Reintenta en unos segundos; no se emitió ningún comprobante.';
    if (/TIMEOUT|UNAVAILABLE|NETWORK|HTTP_5/.test(code))
        return 'El ERP no respondió a tiempo. Reintenta en unos segundos; se conserva la misma operación y no se emitió ningún comprobante.';
    return 'No se pudo preparar la devolución. Reintenta; se conserva la misma operación y no se emitió ningún comprobante.';
}
