import type { SyncMonitorPage, SyncMonitorPageRequest } from './SyncMonitorPage';
import type { LargeMasterSyncV3Store } from '../sync/LargeMasterSyncV3Types';

export type DurableOutboxStatus =
    | 'PENDING'
    | 'SENDING'
    | 'RETRY_WAIT'
    | 'SYNCED_MASTER'
    | 'APPLIED_ERP'
    | 'REJECTED';

export interface DurableDocumentMutation {
    collectionName: string;
    document: { id: string; [key: string]: any };
    /** Verified original provenance: native restoration checks retirement inside its writer transaction. */
    recoveryOriginal?: import('../recovery/PendingOperationsRecovery').OriginalRecord;
    requireAbsent?: boolean;
    expectedDocument?: string;
    /** Native CAS-only append path; remote ACK retained-upsert cannot modify these fields. */
    v3FiscalMetadataOperation?: 'FISCAL_DISPATCH_CLAIM' | 'CLASSIFICATION_PROJECTION_APPEND' | 'CLASSIFICATION_ATTEMPT_CONSUME' | 'PRESUBMIT_EVIDENCE_REPAIR' | 'FISCAL_SUBMISSION_SCOPE_APPEND' | 'FISCAL_LOOKUP_APPROVAL_APPEND' | 'FISCAL_STATUS_RECONCILE' | 'FISCAL_PRINT_EVIDENCE_APPEND';
    /** Verified V3 sale demand; checked against scoped baseline + ledger inside the write transaction. */
    v3CurrentCatalog?: { syncId: string; syncVersion: number; binding: string };
    /** Narrow native CAS disposition for an already expired local stamped reservation. */
    v3ReservationExpiration?: true;
    inventoryPresentationPrecondition?: import('../inventoryPresentations/runtime').PresentationCommitProof;
    v3ExpectedRetainedDocument?: { collection: string; id: string; expected: string };
    v3StockRequirements?: Array<{ baseline: string; productId: string; warehouseId: string; quantity: number; quantityScale?: 4|6 }>;
}

export interface V3ConfigPushAuthorityPrecondition {
    expectedConfig: import('../../types').BusinessConfig;
    /** Pure synchronous storage/credential check; no public DB reads under native ownership. */
    assertIdentity: () => void;
}

export interface ConfigPushInventoryReceipt {
    binding: string;
    eventId: string;
    snapshotId: string;
    versionHash: string;
    inventoryVersion: number;
}

export interface ConfigPushInventoryAckDisposition {
    receipt: ConfigPushInventoryReceipt;
    outcome: 'OUTBOX_FORBIDDEN' | 'ERP_FAILED';
}

export interface ConfigPushInventoryReceiptStore {
    read(binding: string): Promise<ConfigPushInventoryReceipt | null>;
    isSuperseded(binding: string, eventId: string): Promise<boolean>;
    commit(receipt: ConfigPushInventoryReceipt, writes: {
        collection: string; value: unknown;
    }[], assertBinding: () => void, supersede?: ConfigPushInventoryAckDisposition): Promise<void>;
    confirm(receipt: ConfigPushInventoryReceipt, assertBinding: () => void): Promise<void>;
}

export interface DurableOutboxEventInput {
    eventId: string;
    eventType: string;
    aggregateType: string;
    aggregateId: string;
    schemaVersion: number;
    payload: Record<string, any>;
    createdAt: string;
}

export interface FinancialCommitInput {
    dispatchCommit?:{checkoutId:string;transactionId:string};
    trackingCommits?:Array<{checkoutId:string;transactionId:string;selections:import('../tracking/TrackingAuthority').TrackingSelection[]}>;
    fiscalAllocationPreconditions?:Array<{collection:string;id:string;expected:string|null}>;
    fiscalWorkflowCommits?: Array<{checkoutId:string;transactionId:string;birth:import('../fiscal/FiscalWorkflowV2Types').FiscalWorkflowBirthV2|null}>;
    documents: DurableDocumentMutation[];
    outboxEvent: DurableOutboxEventInput;
    additionalOutboxEvents?: DurableOutboxEventInput[];
    paymentIntentIds?: string[];
}

export type MasterNumberRangeEntityType = 'CUSTOMER' | 'SUPPLIER' | 'ITEM';

export interface MasterNumberRangeRecord {
    id: string;
    entityType: MasterNumberRangeEntityType;
    prefix: string;
    startNumber: number;
    endNumber: number;
    nextNumber: number;
    lastIssuedNumber: number | null;
    padding: number;
    status: string;
    updatedAt: string;
    lastReportedNumber: number | null;
    progressPending: boolean;
    blockedReason?: string | null;
    /** Local ownership scope, taken from the validated terminal snapshot context. */
    terminalId?: string | null;
}

export interface CustomerEditCommitInput {
    customer: import('../../types').Customer;
    mutation: import('../sync/CustomerSyncQueue').CustomerMutation;
    scope: import('../sync/customerDuplicatePolicy').CustomerDuplicateScope;
}

export interface NumberedMasterCommitInput {
    entityType: MasterNumberRangeEntityType;
    collectionName: 'customers' | 'suppliers' | 'products';
    document: { id: string; [key: string]: any };
    sourceTerminalId: string;
    localTerminalId?: string;
    customerDuplicateScope?: import('../sync/customerDuplicatePolicy').CustomerDuplicateScope;
    customerLan?: import('../sync/CustomerLanTransport').CustomerLanContext;
}

export interface NumberedMasterCommitResult {
    document: { id: string; [key: string]: any };
    range: MasterNumberRangeRecord | null;
    issuedNumber: number | null;
    code: string;
}

export interface FinancialNumberReservation {
    /** Durable, scoped retry identity; persisted atomically with the counters. */
    retryKey?: string;
    retryFingerprint?: string;
    fiscalIssuance?: import('../../types').FiscalIssuanceSnapshot;
    seriesId?: string;
    documentType?: string;
    global: boolean;
    fiscal?: {terminalId:string;type:import('../../types').FiscalDocumentCode;ncf:string;
        expectedConfig:string;expectedBuffer:string;expectedAllocation:string;expectedRange:string};
}
export interface FinancialNumberResult {
    reservedAt?: string;
    fiscalIssuance?: import('../../types').FiscalIssuanceSnapshot;
    ncf?: string;
    globalSequence?: number;
    seriesNumber?: number;
    displayId?: string;
    series?: { id: string; [key: string]: any };
}

export type V3AuthorityReadStage = 'QUEUE_START' | 'QUEUE_END' | 'CONFIG_START' | 'CONFIG_END' | 'SNAPSHOT_START' | 'SNAPSHOT_END';

export interface DatabaseAdapter {
    readonly configPushInventoryReceiptStore?: ConfigPushInventoryReceiptStore;
    readonly fiscalCreditApplicationStore?: import('./NativeFiscalCreditApplicationStore').NativeFiscalCreditApplicationStore;
    readonly fiscalReturnStore?: import('./NativeFiscalReturnStore').NativeFiscalReturnStore;
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    articleFormatSQL?():import('../articleFormats/store').FormatSQL;
    articleFormatFinancialSQL?():import('../articleFormats/store').FormatSQL;
    inventoryPresentationsSQL?():import('../inventoryPresentations/store').PresentationSQL;
    readonly fiscalWorkflowStore?: import('../fiscal/FiscalWorkflowV2Types').FiscalWorkflowStore;
    readonly terminalAuthEvidenceStore?: import('./TerminalAuthEvidenceStore').TerminalAuthEvidenceStore;
    readonly adapterType: 'local' | 'network';
    /** Present only on native adapters supporting the typed fiscal metadata CAS protocol. */
    readonly supportsV3FiscalMetadataCAS?: boolean;
    /** Readonly, all-status exact original SALE/PAYMENT rows for prepared fiscal readiness. */
    getFiscalAppliedSourceRows?(transactionId:string):Promise<import('../fiscal/FiscalAppliedReceiptV2').FiscalOutboxAnchor[]>;
    /** Android-only, dark V3 staging store. Its presence does not announce a network capability. */
    readonly masterSyncV3Store?: LargeMasterSyncV3Store;

    getFiscalStatusCandidates?(binding: string, afterId: string, limit: number): Promise<string[]>;

    getSyncMonitorPage?(request: SyncMonitorPageRequest): Promise<SyncMonitorPage>;

    /** Shared native transaction for global and document-series issuance. Never broadcasts inside SQL. */
    reserveFinancialNumbers?(input: FinancialNumberReservation): Promise<FinancialNumberResult>;

    /** Native-only setup projection: canonical CAS, taxes/tariffs/taxRate only; no generic save fallback. */
    /** Update only the existing canonical config when the stored document still matches. */
    saveConfigIfUnchanged?(expected: import('../../types').BusinessConfig, next: import('../../types').BusinessConfig): Promise<boolean>;
    compareAndSwapV3SetupConfig?(expected: import('../../types').BusinessConfig,
        projected: import('../../types').BusinessConfig, assertIdentity: () => void): Promise<void>;

    /** Strict durable read of security checkpoints; no fallback backend or floor reset. */
    readPosSecurityState?(): Promise<unknown[]>;

    // Generic CRUD
    getCollection<T>(collectionName: string, queryParams?: Record<string, string>): Promise<T[]>;
    saveCollection<T>(collectionName: string, data: T[]): Promise<void>;

    // Document operations (simulated in LocalStorage, real in SQLite)
    saveDocument<T extends { id: string }>(collectionName: string, doc: T): Promise<void>;
    bulkUpsert<T extends { id: string }>(collectionName: string, docs: T[]): Promise<void>; // NEW: Efficient bulk upsert
    bulkUpdateProducts(productIds: string[], updates: any, userId?: string, userName?: string): Promise<void>; // NEW: Bulk specific handling
    getDocument<T>(collectionName: string, id: string): Promise<T | null>;
    readV3OperationalAuthority?(
        runtime: import('../sync/LargeMasterSyncV3Types').LargeMasterSyncV3RuntimeVersion,
        assertConfig: (config: import('../sync/LargeMasterSyncV3OperationalConfigScope').V3OperationalAuthorityConfig) => void,
        observe: (stage: V3AuthorityReadStage) => void,
    ): ReturnType<NonNullable<import('../sync/LargeMasterSyncV3Types').LargeMasterSyncV3Store['readOperationalSnapshot']>>;
    readV3OperationalAuthorityConfig?(): Promise<import('../sync/LargeMasterSyncV3OperationalConfigScope').V3OperationalAuthorityConfig | null>;
    readOfflineFiscalAuthorityConfig?(): Promise<Pick<import('../../types').BusinessConfig, 'companyInfo' | 'terminals'> | null>;
    getDocumentsByIds?<T>(collectionName: string, ids: readonly string[]): Promise<T[]>;
    deleteDocument(collectionName: string, id: string): Promise<void>;
    /** Raw persisted config fields needed by the automatic fiscal-status reader. */
    readFiscalStatusConfig?(terminalId: string, deviceId: string): Promise<unknown>;

    // Raw Query (for SQLite specific optimizations later)
    executeSQL?(query: string, params?: any[]): Promise<any>;

    // Android SQLite only. POS-2A uses this boundary to commit the financial
    // documents and their durable outbox events in one database transaction.
    commitFinancialTransaction?(input: FinancialCommitInput): Promise<void>;
    readDispatchCommittedReceipt?(transactionId:string):Promise<import('../../types').Transaction|null>;
    readDispatchPendingCheckout?(cartIds?:string[]):Promise<{checkoutId:string;transactionId:string;phase:string;source:Record<string,unknown>;payments:import('../../types').PaymentEntry[];receipt?:import('../../types').Transaction;fiscalCheckout?:import('../fiscal/FiscalWorkflowV2Types').FiscalWorkflowCheckoutV2}|null>;
    readDispatchCheckoutAuthority?(checkoutId?:string,items?:import('../../types').CartItem[]):Promise<import('../dispatch/DispatchCheckoutSource').DispatchCheckoutAuthority>;
    readDispatchActivePoolState?():Promise<string|null>;
    dispatchNativeSchemaHash?():Promise<string>;
    prepareDispatchBarrierProof?(snapshot:import('./CompanyDispatchPool').DispatchPoolSnapshot):Promise<Record<string,unknown>>;
    readDispatchPoolInstallation?(bindingId:string,generation:string):Promise<{witnessHash:string;nativeSchemaHash:string}|null>;
    installDispatchPoolSnapshot?(snapshot:import('./CompanyDispatchPool').DispatchPoolSnapshot,witnessHash:string,nativeSchemaHash:string,previouslySeen:boolean):Promise<string>;
    acknowledgeDispatchAdoption?(eventId:string,proof:import('./CompanyDispatchAdoption').DispatchAdoptionProof,at:string):Promise<void>;
    readDispatchQuota?(id:string):Promise<{authorityCanonical:string;authorityHash:string;witnessHash:string;availableMinor:number}|null>;
    readDispatchEffectClock?(checkoutId:string):Promise<Record<string,unknown>|null>;
    installDispatchQuota?(delivery:import('../dispatch/DispatchAuthority').DispatchQuotaDelivery,scope:import('../dispatch/DispatchAuthority').DispatchScope,poolId:string,previouslySeen:boolean,witnessHash:string,clock?:import('./CompanyDispatchEscrowStore').DispatchDeliveryClock):Promise<void>;
    prepareDispatchFiscalCheckout?(input:import('./DispatchFiscalPreparation').DispatchFiscalPreparation):Promise<import('../fiscal/FiscalWorkflowV2Types').FiscalWorkflowCheckoutV2>;
    prepareDispatchPrecharge?(input:{checkoutId:string;transactionId:string;poolId:string;demandDigest:string;source:Record<string,unknown>;demands:import('./CompanyDispatchEscrowStore').DispatchDemand[]}):Promise<void>;
    markDispatchEffectPossible?(checkoutId:string,effectDigest:string,payments:unknown[]):Promise<void>;
    abandonDispatchPrecharge?(checkoutId:string):Promise<void>;

    readTrackingCheckout?(cartIdentity:string,scope:import('./TrackingCheckoutOperation').TrackingScope):Promise<import('./TrackingCheckoutOperation').TrackingOperation|null>;
    readCommittedTrackingReceipt?(operation:import('./TrackingCheckoutOperation').TrackingOperation):Promise<import('../../types').Transaction|null>;
    readTrackingAuthority?(allocationId:string):Promise<{authorityJson:string;witnessHash:string;availableMinor:number}|null>;
    installTrackingAuthority?(authority:import('../tracking/TrackingAuthority').TrackingAuthority, previouslySeen:boolean, serverConsumedMinor?:number,deliveryWitnessHash?:string,deliveryClock?:import('./TrackingAllocationStore').TrackingDeliveryClock):Promise<void>;
    prepareTrackingCheckout?(checkoutId:string,selections:import('../tracking/TrackingAuthority').TrackingSelection[],scope:Pick<import('../tracking/TrackingAuthority').TrackingAuthority,'tenantId'|'companyId'|'storeId'|'warehouseId'|'terminalId'|'deviceId'>,operation:{transactionId:string;cartIdentity:string}):Promise<void>;
    fenceTrackingCheckout?(checkoutId:string,paymentId:string):Promise<number>;
    abandonTrackingCheckout?(checkoutId:string):Promise<void>;

    getMasterNumberRanges?(): Promise<MasterNumberRangeRecord[]>;
    upsertMasterNumberRanges?(ranges: MasterNumberRangeRecord[]): Promise<void>;
    commitCustomerEdit?(input: CustomerEditCommitInput): Promise<void>;
    commitNumberedMasterCreation?(input: NumberedMasterCommitInput): Promise<NumberedMasterCommitResult>;
    markMasterNumberRangeProgressReported?(rangeId: string, lastIssuedNumber: number): Promise<void>;
    blockMasterNumberRange?(rangeId: string, reason: string): Promise<void>;

    /** Strict all-or-nothing local publication; never falls back to a second storage backend. */
    isV3TicketClosed?(id: string): Promise<boolean>;
    readonly supportsV3ConfigPushAuthority?: true;
    saveDocumentsAtomically?(documents: DurableDocumentMutation[], requireAbsent?: boolean, replaceCollections?: string[],
        configAuthority?: V3ConfigPushAuthorityPrecondition): Promise<void>;

    // Stats
    getStats?(): Promise<{ type: string; size: number; tables: number }>;
}
