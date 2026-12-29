import { appliedEventSql, appliedTicketSource } from '../AppliedTicket';
import { isOpenDayImport, openDayApprovalGuard } from '../../recovery/CommercialOpenDay';
import { attributeCheckoutDocumentRead, captureCheckoutDocumentReader, withCheckoutDocumentReadTrace } from '../../CheckoutDocumentReadTrace';
import { recordCheckoutDiagnostic } from '../../CheckoutDiagnostics';
import { markSettingsReturnQa, measureSettingsReturnQa, settingsReturnQaEnabled } from '../../../settingsReturnQaTrace';
import { BaselineReferenceConnectionUncertainError } from '../../diagnostics/BaselineReferenceInventory';
import {NativeFiscalCreditApplicationStore,FISCAL_CREDIT_APPLICATION_SCHEMA} from '../NativeFiscalCreditApplicationStore';
import {NativeFiscalReturnStore,FISCAL_RETURN_SCHEMA,consumeNativeFiscalReturn} from '../NativeFiscalReturnStore';
import {DISPATCH_STORE_POLICY_SCHEMA_V2,DISPATCH_POOL_INSTALL_SCHEMA,installDispatchPoolSnapshot,prepareDispatchBarrierProof,type DispatchPoolSnapshot,dispatchPoolId} from '../CompanyDispatchPool';
import {DISPATCH_ADOPTION_SCHEMA,acknowledgeDispatchAdoption,type DispatchAdoptionProof} from '../CompanyDispatchAdoption';
import {assertDispatchFinancedSource} from '../../dispatch/DispatchFinancedSource';
import {verifyDispatchQuotaDelivery,type DispatchQuotaDelivery,type DispatchScope} from '../../dispatch/DispatchAuthority';
import {COMPANY_DISPATCH_ESCROW_SCHEMA,DISPATCH_TRACKING_CLOCK_SCHEMA_V2,DISPATCH_QUERY_INDEX_SCHEMA,installDispatchDeliveryClock,readDispatchEffectClock,dispatchTrackingClockAvailable,DISPATCH_FINANCIAL_SOURCE_GUARDS,installDispatchQuota,prepareDispatchPrecharge,markDispatchEffectPossible,commitDispatchPrecharge,sealDispatchNativeCapture,dispatchFinancialIntentDigest,snapshotDispatchFinancialPlan,canonicalDispatchJSON,abandonDispatchPrecharge,type DispatchDemand} from '../CompanyDispatchEscrowStore';
import {TRACKING_OPERATION_SCHEMA,prepareTrackingOperation,readTrackingOperation,recordTrackingPaymentEffect,assertTrackingOperationCommit,readCommittedTrackingReceipt,retireTrackingOperation,type TrackingOperation,type TrackingScope} from '../TrackingCheckoutOperation';
import {base6,readV3Base6Stock} from '../V3Base6Stock';
import {TRACKING_ALLOCATION_SCHEMA,installTrackingAllocation,prepareTrackingCheckout,fenceTrackingCheckout,abandonTrackingCheckout,consumeTrackingCheckout} from '../TrackingAllocationStore';
import type {Transaction} from '../../../types';
import type { ConfigPushInventoryReceipt, ConfigPushInventoryReceiptStore } from '../DatabaseAdapter';
import type {TrackingAuthority,TrackingSelection} from '../../tracking/TrackingAuthority';
import {OFFLINE_FISCAL_ALLOCATION_WRITER_SCHEMA,prepareAllocationCheckout} from '../OfflineFiscalAllocationStore';
import {FISCAL_RETIREMENT_WRITER_SCHEMA,OFFLINE_FISCAL_ABANDON_WRITER_SCHEMA,assertRetirementRecoveryPromotion} from '../FiscalWorkflowRetirementStore';
import {assertTableFiscalSaleContext} from '../../fiscal/OfflineTableFiscalCheckout';
import {assertPresentationCommit} from '../../inventoryPresentations/nativeGuard';
import { NativeFiscalWorkflowV2Store,FISCAL_WORKFLOW_V2_SCHEMA,reserveFiscalWorkflowCheckoutInTransaction,consumeFiscalWorkflowBirth } from '../FiscalWorkflowV2Store';
import { ABSOLUTE_FISCAL_RECOVERY_RELATED_WRITER_SCHEMA, ABSOLUTE_FISCAL_RECOVERY_WRITER_SCHEMA } from '../AbsoluteFiscalRecoveryStore';
import { OFFLINE_ALLOCATION_MARKER_RELATED_WRITER_SCHEMA, OFFLINE_ALLOCATION_RETIREMENT_WRITER_SCHEMA } from '../OfflineFiscalAllocationRetirementStore';
import {NativeTerminalAuthEvidenceStore,TERMINAL_AUTH_EVIDENCE_SCHEMA} from '../TerminalAuthEvidenceStore';
import {FISCAL_OUTBOX_SOURCE_SQL,fiscalOutboxSourceParams,captureFiscalOutboxAnchors,type FiscalOutboxAnchor} from '../../fiscal/FiscalAppliedReceiptV2';
import {assertV3ReservationSource,assertV3ReservationLines,assertV3ReservationInvoice,reservationClaimId} from '../../sync/LargeMasterSyncV3ReservationAuthority';
import {reconcileInventoryPoolIndex,isInventoryPoolDDL} from '../../articleFormats/inventoryPoolIndex';
import {assertNoReconciledOrdinaryWriter} from '../../articleFormats/inventoryJournal';
import {readV3Base4Stock,base4} from '../V3Base4Stock';
import {Money} from '../../articleFormats/wire';
import {NATIVE_FISCAL_RECEIPTS_SCHEMA,planNativeFiscalReceipt} from '../NativeFiscalReservation';
import {LargeMasterSyncV3Error,type LargeMasterSyncV3Store} from '../../sync/LargeMasterSyncV3Types';
import {validateFiscalBufferReservation,isDeferredFiscalBufferUsable} from '../../../utils/fiscalBufferAuthority';
import {clearDeferredFiscalReservation,isDeferredFiscalReservation} from '../../fiscal/DeferredFiscalReservation';
import { ARTICLE_FORMAT_RETAINED_UPSERT_SQL } from '../ArticleFormatFinancialRetention';
import { planFinancialNumbers, FINANCIAL_COUNTER_UPSERT_SQL } from '../FinancialNumberReservation';
import { ARTICLE_FORMATS_SCHEMA } from '../../articleFormats/schema';
import type { FormatSQL,FormatStatement } from '../../articleFormats/store';
import { getEffectiveFiscalComplianceConfig, getProviderEnvironment } from '../../../utils/fiscal/fiscalHelpers';
import { validateV3FiscalMetadataMutation,validateFiscalDispatchClaimBatch } from '../LargeMasterSyncV3FiscalMetadata';
import { sameV3RetainedLine, v3ArticleSemantics } from '../../sync/LargeMasterSyncV3StockAuthority';
import { v3RestaurantContract } from '../../../utils/v3RestaurantContract';
import { SYNC_MONITOR_PAGE_SQL, syncMonitorPageParams, decodeSyncMonitorPage, type SyncMonitorPageRequest } from '../SyncMonitorPage';
import { Capacitor } from '@capacitor/core';
import type {
    DatabaseAdapter,
    DurableDocumentMutation,
    FinancialCommitInput,
    FinancialNumberReservation,
    FinancialNumberResult,
    MasterNumberRangeRecord,
    NumberedMasterCommitInput,
    NumberedMasterCommitResult,
} from '../DatabaseAdapter';
import { DURABLE_OUTBOX_SCHEMA_SQL } from '../../sync/DurableOutboxSchema';
import { applyMasterNumberToDocument, buildNumberedCustomerMutation } from '../../sync/masterNumberRangeContract';
import { compactStoredTerminalCatalog } from '../../../utils/compactTerminalCatalogSnapshot';
import { LARGE_MASTER_SYNC_V3_SCHEMA_SQL, ensureLargeMasterSyncV3ContractColumns, backfillLargeMasterSyncV3Categories } from '../LargeMasterSyncV3Schema';
import { LargeMasterSyncV3SqliteStore } from '../LargeMasterSyncV3SqliteStore';
import { V3_FINANCIAL_RETAINED_UPSERT_SQL,financialIdentity } from '../LargeMasterSyncV3FinancialRetention';

const DB_NAME = 'clic_pos_native';
const DB_VERSION = 1;
const DOCUMENT_READ_BATCH_SIZE = 15;
const MAX_DOCUMENT_JSON_BYTES = 4 * 1024 * 1024;
const CONFIG_READ_CHUNK_SIZE = 256 * 1024;
const DOCUMENT_SCHEMA_MIGRATION_KEY = 'documents_schema_v2_migrated';
const STRICT_DURABLE_COLLECTIONS = ['kdsDispatchQueue', 'productionPrintQueue'] as const;
const DOCUMENT_UPSERT_SQL = `
    INSERT INTO documents (collection_name, doc_id, data, sort_order, updatedAt)
    VALUES (
        ?,
        ?,
        ?,
        COALESCE(
            (SELECT sort_order FROM documents WHERE collection_name = ? AND doc_id = ?),
            (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM documents WHERE collection_name = ?)
        ),
        ?
    )
    ON CONFLICT(collection_name, doc_id) DO UPDATE SET
        data = ${FINANCIAL_COUNTER_UPSERT_SQL.replace('__FINANCIAL_DOCUMENT__', ARTICLE_FORMAT_RETAINED_UPSERT_SQL.replace('__V3_FINANCIAL_DOCUMENT__',V3_FINANCIAL_RETAINED_UPSERT_SQL))},
        updatedAt = excluded.updatedAt
`;

// Identical canonical config need not be updated, except when its write can run a
// fiscal authority or format guard. The replacement's deletes and UPSERT share one transaction.
const CONFIG_REPLACE_UPSERT_SQL = `${DOCUMENT_UPSERT_SQL}
    WHERE documents.data IS NOT excluded.data
       OR json_extract(documents.data, '$.articleFormatEventId') IS NOT NULL
       OR EXISTS (SELECT 1 FROM pos_offline_fiscal_allocations_v2 WHERE revoked = 0)
`;

type SQLiteBridgeModule = typeof import('@capacitor-community/sqlite');
type SQLiteConnectionInstance = InstanceType<SQLiteBridgeModule['SQLiteConnection']>;
type SQLiteDBConnectionInstance = InstanceType<SQLiteBridgeModule['SQLiteDBConnection']>;

export const NATIVE_V3_METHOD_CONCURRENCY = {
    getInventoryAuthority: 'read',
    assertCanReplaceUnusedBaseline: 'read',
    activateUnusedBaseline: 'write',
    prepareCatalogOnly: 'write',
    activateCatalogOnly: 'write',
    getCatalogReceipt: 'read',
    readAdministrativeCatalogPage: 'read',
    readLabelCatalogArticles: 'read',
    readProductionCatalogPage: 'read',
    prepare: 'write',
    readProgress: 'read',
    findIncomplete: 'read',
    applyChunk: 'write',
    markDatasetValidated: 'write',
    validateStaging: 'write',
    activate: 'write',
    rollback: 'write',
    readBaselineReferenceInventory: 'read',
    getActiveRuntimeVersion: 'read',
    readOperationalSnapshot: 'read',
    getPragmaSnapshot: 'read',
    getDatabaseSizeBytes: 'read',
    listArticlesPage: 'read',
    searchOperationalArticles: 'read',
    getOperationalCategories: 'read',
    getOperationalArticle: 'read',
    getOperationalTariffs: 'read',
    getAdministrativeTariff: 'read',
    getOperationalTaxes: 'read',
    getOperationalVariants: 'read',
    getPrices: 'read',
    findBarcode: 'read',
    findOperationalCode: 'read',
    getOperationalOwner: 'read',
    setOperationalOwner: 'write',
    getOperationalStockProjection: 'read',
    getLocalInventoryDelta: 'read',
    assertCanRefresh: 'read',
    getLocalInventoryDeltas: 'read',
    readOperationalCatalogSale: 'read',
    getOperationalSupports: 'read',
    replaceInventorySnapshot: 'write',
    getInventorySnapshotVersion: 'read',
    getInventoryBalance: 'read',
    cleanupExpiredVersions: 'write',
} satisfies Record<keyof LargeMasterSyncV3Store,'read'|'write'>;

export class CapacitorSQLiteAdapter implements DatabaseAdapter {
    readonly supportsV3ConfigPushAuthority = true as const;
    readonly supportsV3FiscalMetadataCAS = true;
    private sqliteConnection: SQLiteConnectionInstance | null = null;
    private db: SQLiteDBConnectionInstance | null = null;
    private isReady = false;
    private financialConnectionError:Error|null=null;
    private connectPromise: Promise<void> | null = null;
    private disconnectPromise: Promise<void> | null = null;
    private writeQueue: Promise<unknown> = Promise.resolve();
    public readonly adapterType = 'local';
    public readonly fiscalWorkflowStore=new NativeFiscalWorkflowV2Store(()=>this.ensureDb() as any,work=>this.withWriteLock(work));
    public readonly fiscalCreditApplicationStore=new NativeFiscalCreditApplicationStore(()=>this.ensureDb() as any,work=>this.withWriteLock(work),work=>this.withWriteLock(()=>this.withNativeTransaction(work)));
    public readonly fiscalReturnStore=new NativeFiscalReturnStore(()=>this.ensureDb() as any,work=>this.withWriteLock(work),work=>this.withWriteLock(()=>this.withNativeTransaction(work)));
    public readonly terminalAuthEvidenceStore=new NativeTerminalAuthEvidenceStore(()=>this.ensureDb() as any,work=>this.withWriteLock(work),work=>this.withNativeTransaction(work));
    private readonly ownedMasterSyncV3Store = this.createMasterStore();
    public readonly masterSyncV3Store = this.serializedMasterStore(this.ownedMasterSyncV3Store);

    private createMasterStore(): LargeMasterSyncV3SqliteStore {
        return new LargeMasterSyncV3SqliteStore(()=>this.ensureDb() as any,operation=>this.withWriteLock(async()=>{
            try { return await operation(); }
            catch(error) {
                if(error instanceof LargeMasterSyncV3Error && error.code==='SYNC_V3_CONNECTION_UNCERTAIN') this.financialConnectionError=error;
                throw error;
            }
        }),undefined,()=>this.readConfigOwned());
    }

    private serializedMasterStore(store: LargeMasterSyncV3SqliteStore): LargeMasterSyncV3SqliteStore {
        return new Proxy(store,{get:(target,key)=>{
            const value=Reflect.get(target,key);
            if(typeof value!=='function') return value;
            // Internal calls retain the raw target and explicit connection. Public observers wait for committed state.
            const mode=NATIVE_V3_METHOD_CONCURRENCY[key as keyof typeof NATIVE_V3_METHOD_CONCURRENCY];
            if(!mode) throw new Error('NATIVE_MASTER_STORE_METHOD_UNCLASSIFIED:'+String(key));
            if (mode === 'write') return value.bind(target);
            if (key === 'readOperationalCatalogSale') {
                return (...args: Parameters<LargeMasterSyncV3SqliteStore['readOperationalCatalogSale']>) => {
                    const observe = args[3];
                    observe?.('QUEUE_START');
                    return measureSettingsReturnQa('sqlite.read.catalogPrimary', () => this.withWriteLock(() => {
                        observe?.('QUEUE_END');
                        return measureSettingsReturnQa('sqlite.lane.read.catalogPrimary', () => target.readOperationalCatalogSale(...args));
                    }));
                };
            }
            return (...args:any[])=>this.withWriteLock(async()=>{
                try { return await value.apply(target,args); }
                catch(error) {
                    if(error instanceof BaselineReferenceConnectionUncertainError) this.financialConnectionError=error;
                    throw error;
                }
            });
        }});
    }

    connect(): Promise<void> {
        if (this.disconnectPromise) return this.disconnectPromise.then(() => this.connect());
        if (this.isReady) return Promise.resolve();
        if (this.connectPromise) return this.connectPromise;

        // A caller's timeout does not cancel native open/schema work. All callers,
        // including startup retries, must await that same operation.
        this.connectPromise = this.connectOnce().finally(() => {
            this.connectPromise = null;
        });
        return this.connectPromise;
    }

    private loadSQLiteBridge(): Promise<SQLiteBridgeModule> {
        return import('@capacitor-community/sqlite');
    }

    private async connectOnce(): Promise<void> {

        if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
            throw new Error('CapacitorSQLiteAdapter is only available on Android native runtime.');
        }

        // If cleanup failed, retain and close that manager before replacing it.
        if (this.sqliteConnection) await this.closeRegisteredConnection();

        const { CapacitorSQLite, SQLiteConnection } = await this.loadSQLiteBridge();
        this.sqliteConnection = new SQLiteConnection(CapacitorSQLite);

        try {
            const consistency = await this.sqliteConnection.checkConnectionsConsistency();
            const hasConnection = await this.sqliteConnection.isConnection(DB_NAME, false);

            if (consistency.result && hasConnection.result) {
                this.db = await this.sqliteConnection.retrieveConnection(DB_NAME, false);
            } else {
                this.db = await this.sqliteConnection.createConnection(DB_NAME, false, 'no-encryption', DB_VERSION, false);
            }

            if (settingsReturnQaEnabled) {
                const query = this.db.query.bind(this.db);
                this.db.query = (...args) => /^\s*(SELECT|WITH)\b/i.test(args[0])
                    ? measureSettingsReturnQa('sqlite.read', () => query(...args), args[0], args[1])
                    : query(...args);
            }
            this.db.query = withCheckoutDocumentReadTrace(this.db.query.bind(this.db));
            if (!(await this.db.isDBOpen()).result) await this.db.open();
            // A write blocked by another connection must fail (and be retried) instead of hanging
            // forever: an unsettled native write stalls the whole write queue and the cashier can
            // no longer close a sale.
            await this.db.query('PRAGMA busy_timeout = 5000;');
            await this.initSchema();
            this.isReady = true;
            console.log('[CapacitorSQLiteAdapter] Connected');
        } catch (error) {
            // Release the registered handle after a failed open or migration,
            // before a later retry creates another manager for the same file.
            await this.closeRegisteredConnection().catch(cleanupError => {
                console.warn('[CapacitorSQLiteAdapter] startup cleanup failed:', cleanupError);
            });
            throw error;
        }
    }

    disconnect(): Promise<void> {
        if (this.disconnectPromise) return this.disconnectPromise;
        const connecting = this.connectPromise;
        this.disconnectPromise = (async () => {
            await connecting?.catch(() => undefined);
            await this.closeRegisteredConnection();
        })().finally(() => {
            this.disconnectPromise = null;
        });
        return this.disconnectPromise;
    }

    private async closeRegisteredConnection(): Promise<void> {
        this.isReady = false;
        // End a failed schema transaction on the native thread before closing.
        // Retain the handle on cleanup failure so retry cannot abandon its lock.
        if (this.db && this.sqliteConnection) {
            if ((await this.db.isDBOpen()).result && (await this.db.isTransactionActive()).result) {
                await this.db.rollbackTransaction();
            }
            // closeConnection also closes an open database; never delete/reset it.
            await this.sqliteConnection.closeConnection(DB_NAME, false);
        }

        this.db = null;
        this.financialConnectionError = null;
        this.sqliteConnection = null;
        this.isReady = false;
    }

    async getSyncMonitorPage(request: SyncMonitorPageRequest) {
        const result = await this.withWriteLock(() => this.ensureDb().query(SYNC_MONITOR_PAGE_SQL, syncMonitorPageParams(request)));
        return decodeSyncMonitorPage(result.values?.[0]);
    }

    async getCollection<T>(collectionName: string, _queryParams?: Record<string, string>): Promise<T[] | any> {
        const reader = captureCheckoutDocumentReader('getCollection');
        const docs = await this.withWriteLock(() => collectionName === 'config'
            ? measureSettingsReturnQa('sqlite.lane.read.fullConfig', () => this.readStoredDocuments(collectionName, reader))
            : this.readStoredDocuments(collectionName, reader));
        return this.fromStoredDocuments(collectionName, docs);
    }

    /** Same decoder, compaction and current-document selection as getCollection, under an existing owner. */
    private async readConfigOwned():Promise<import('../../../types').BusinessConfig> {
        const docs = await measureSettingsReturnQa('sqlite.lane.read.ownedFullConfig', () => this.readStoredDocuments('config'));
        if(!docs.some(doc=>doc&&typeof doc==='object'&&!Array.isArray(doc)&&doc.id!=='_db_initialized'&&doc.id!=='config_metadata')){
            throw new Error('SYNC_V3_BINDING_CHANGED');
        }
        return this.fromStoredDocuments('config',docs);
    }

    async saveCollection<T>(collectionName: string, data: T[]): Promise<void> {
        const docs = this.toStoredDocuments(collectionName, data);
        await this.replaceStoredDocuments(collectionName, docs);
    }

    readonly configPushInventoryReceiptStore: ConfigPushInventoryReceiptStore = {
        read: binding => this.withWriteLock(async () => {
            const entry = await this.readConfigPushInventoryReceipt(binding);
            return entry?.confirmed ? null : entry?.receipt ?? null;
        }),
        isSuperseded: (binding, eventId) => this.withWriteLock(async () =>
            Boolean(await this.getMetaValue(this.configPushInventorySupersededKey(binding, eventId)))),
        commit: (receipt, writes, assertBinding, supersede) => this.withWriteLock(async () => {
            const collections = new Set(writes.map(write => write.collection));
            if (!collections.has('productStocks') || collections.size !== writes.length
                || writes.some(({ collection, value }) => !['productStocks', 'warehouses'].includes(collection) || !Array.isArray(value))) {
                throw new Error('CONFIG_PUSH_V2_INVENTORY_RECEIPT_INVALID');
            }
            const now = new Date().toISOString();
            const statements = writes.flatMap(({ collection, value }) => {
                const rows = this.toDocumentRows(collection, this.toStoredDocuments(collection, value));
                return [
                    ...this.collectionReplacementStatements(collection, rows.map(row => row.docId), now),
                    ...rows.map(row => ({
                        statement: DOCUMENT_UPSERT_SQL,
                        values: [collection, row.docId, row.data, collection, row.docId, collection, now],
                    })),
                ];
            });
            statements.push(this.writeConfigPushInventoryReceipt(receipt, false, now));
            await this.executeUnlocked(statements, async () => {
                assertBinding();
                const current = await this.readConfigPushInventoryReceipt(receipt.binding);
                if (current?.receipt.eventId === receipt.eventId) {
                    if (JSON.stringify(current.receipt) !== JSON.stringify(receipt)) {
                        throw new Error('CONFIG_PUSH_V2_INVENTORY_RECEIPT_CONFLICT');
                    }
                    return false;
                }
                if (await this.getMetaValue(this.configPushInventorySupersededKey(receipt.binding, receipt.eventId))) {
                    throw new Error('CONFIG_PUSH_V2_INVENTORY_RECEIPT_SUPERSEDED');
                }
                if (!current || current.confirmed) {
                    if (supersede) throw new Error('CONFIG_PUSH_V2_INVENTORY_RECEIPT_CONFLICT');
                    return;
                }
                if (!supersede || JSON.stringify(current.receipt) !== JSON.stringify(supersede.receipt)
                    || receipt.inventoryVersion <= current.receipt.inventoryVersion) {
                    throw new Error('CONFIG_PUSH_V2_INVENTORY_ACK_PENDING');
                }
                await this.ensureDb().run('INSERT INTO storage_meta (key, value, updatedAt) VALUES (?, ?, ?)', [
                    this.configPushInventorySupersededKey(receipt.binding, current.receipt.eventId),
                    JSON.stringify(supersede), now,
                ], false);
            }, true, async () => assertBinding(), 'configPushInventoryReceipt');
        }),
        confirm: (receipt, assertBinding) => this.withWriteLock(() => this.executeUnlocked([
            this.writeConfigPushInventoryReceipt(receipt, true, new Date().toISOString()),
        ], async () => {
            assertBinding();
            const current = await this.readConfigPushInventoryReceipt(receipt.binding);
            if (JSON.stringify(current?.receipt) !== JSON.stringify(receipt)) {
                throw new Error('CONFIG_PUSH_V2_INVENTORY_RECEIPT_CONFLICT');
            }
            if (current?.confirmed) return false;
        }, true, async () => assertBinding(), 'configPushInventoryAck')),
    };

    private configPushInventorySupersededKey(binding: string, eventId: string): string {
        return `config_push_inventory_ack_superseded:${binding}:${eventId}`;
    }

    private async readConfigPushInventoryReceipt(binding: string): Promise<{
        receipt: ConfigPushInventoryReceipt; confirmed: boolean;
    } | null> {
        const value = await this.getMetaValue(`config_push_inventory_ack:${binding}`);
        return value ? JSON.parse(value) : null;
    }

    private writeConfigPushInventoryReceipt(receipt: ConfigPushInventoryReceipt, confirmed: boolean, now: string) {
        return {
            statement: 'INSERT OR REPLACE INTO storage_meta (key, value, updatedAt) VALUES (?, ?, ?)',
            values: [`config_push_inventory_ack:${receipt.binding}`, JSON.stringify({ receipt, confirmed }), now],
        };
    }

    async saveConfigIfUnchanged(expected: import('../../../types').BusinessConfig,
        next: import('../../../types').BusinessConfig): Promise<boolean> {
        const expectedJson = JSON.stringify(expected);
        const updatedJson = JSON.stringify({ ...compactStoredTerminalCatalog(next), id: 'current' });
        return this.withWriteLock(() => this.withNativeTransaction(async () => {
            const db = this.ensureDb();
            await db.run(
                "UPDATE documents SET data=?,updatedAt=? WHERE collection_name='config' AND doc_id='current' AND data=?",
                [updatedJson, new Date().toISOString(), expectedJson], false,
            );
            const changed = await db.query('SELECT changes() AS changed');
            return Number(changed.values?.[0]?.changed) === 1;
        }));
    }

    async compareAndSwapV3SetupConfig(expected: import('../../../types').BusinessConfig,
        projected: import('../../../types').BusinessConfig, assertIdentity: () => void): Promise<void> {
        // Freeze inputs before waiting on the lane; callers cannot mutate a queued precondition.
        const expectedJson = JSON.stringify(expected);
        const next = JSON.parse(JSON.stringify(projected));
        const original = JSON.parse(expectedJson);
        const withoutProjection = (value: any) => {
            const { taxes: _taxes, tariffs: _tariffs, taxRate: _taxRate, ...rest } = value;
            return JSON.stringify(rest);
        };
        if (withoutProjection(next) !== withoutProjection(original) || next.taxRate !== 0
            || !Array.isArray(next.taxes) || !Array.isArray(next.tariffs)) {
            throw new Error('SYNC_V3_SETUP_PROJECTION_INVALID');
        }
        return this.withWriteLock(() => this.withNativeTransaction(async () => {
            if (JSON.stringify(await this.readConfigOwned()) !== expectedJson) {
                throw new Error('SYNC_V3_BINDING_CHANGED');
            }
            const now = new Date().toISOString();
            const rows = this.toDocumentRows('config', this.toStoredDocuments('config', next));
            const statements = [
                ...this.collectionReplacementStatements('config', rows.map(row => row.docId), now),
                ...rows.map(row => ({ statement: DOCUMENT_UPSERT_SQL,
                    values: ['config', row.docId, row.data, 'config', row.docId, 'config', now] })),
            ];
            // This hook must never call public DB/runtime APIs or return asynchronous work.
            assertIdentity();
            for (const entry of statements) await this.ensureDb().run(entry.statement, entry.values, false);
        }));
    }

    async saveDocument<T extends { id: string }>(collectionName: string, doc: T): Promise<void> {
        const deferredFiscal=collectionName==='transactions'&&(doc as any)?.fiscalIssuance&&!(doc as any)?.fiscalAllocationAuthorizationId;
        if(!deferredFiscal){await this.upsertStoredDocuments(collectionName,[doc]);return;}
        // La venta y sus efectos fiscales (recibo/buffer/puntero) son una sola transacción:
        // si la venta no se guarda, el NCF no queda quemado y la siguiente venta lo reutiliza.
        await this.withWriteLock(async()=>{
            const now=new Date().toISOString();
            const statements=this.toDocumentRows(collectionName,[doc]).map(row=>({statement:DOCUMENT_UPSERT_SQL,values:[collectionName,row.docId,row.data,collectionName,row.docId,collectionName,now]}));
            const fiscalStatements=await this.planLegacyFiscalCommit(doc as any);
            await this.executeUnlocked([...statements,...fiscalStatements],undefined,true);
            clearDeferredFiscalReservation(String((doc as any).fiscalIssuance?.ncf||''));
        });
    }

    async getFiscalStatusCandidates(binding: string, afterId: string, limit: number): Promise<string[]> {
        return this.withWriteLock(async()=>{
      const result = await this.ensureDb().query(`SELECT doc_id FROM documents WHERE collection_name='transactions'
        AND doc_id>? AND json_extract(data,'$.v3Binding')=? AND json_extract(data,'$.fiscalProvider')='MSELLER'
        AND COALESCE(json_extract(data,'$.fiscalSyncStatus'),'PENDING') IN ('PENDING','ERROR')
        AND (json_type(data,'$.fiscalSubmissionScope')='object' OR json_type(data,'$.fiscalLookupApproval')='object')
        AND (json_extract(data,'$.fiscalProviderStatus')='V3_ISSUE_REQUESTED' OR json_extract(data,'$.fiscalClassificationAttemptedAt') IS NOT NULL
          OR json_extract(data,'$.fiscalReferenceId') IS NOT NULL OR json_extract(data,'$.fiscalCertifiedNcf') IS NOT NULL) ORDER BY doc_id LIMIT ?`,[afterId,binding,Math.min(10,Math.max(1,limit))]);
      return (result.values || []).map(row=>String(row.doc_id));

        });
    }

    async getFiscalAppliedSourceRows(transactionId:string):Promise<FiscalOutboxAnchor[]>{
      return this.withWriteLock(async()=> (await this.ensureDb().query(FISCAL_OUTBOX_SOURCE_SQL,fiscalOutboxSourceParams(transactionId))).values as FiscalOutboxAnchor[] || []);
    }

    async readPosSecurityState(): Promise<unknown[]> {
        return this.withWriteLock(async () => {
            const result = await this.ensureDb().query("SELECT doc_id, CASE WHEN length(data) <= ? THEN data ELSE NULL END AS data FROM documents WHERE collection_name = 'syncMetadata' AND doc_id LIKE 'pos-security-state:%'", [MAX_DOCUMENT_JSON_BYTES]);
            return (result.values || []).map((row: { doc_id: string; data: unknown }) => {
                if (typeof row.data !== 'string') throw new Error('POS_SECURITY_DURABLE_READ_UNAVAILABLE');
                const value = JSON.parse(row.data);
                if (!value || value.id !== row.doc_id) throw new Error('POS_SECURITY_PERSISTED_STATE_INVALID');
                return value;
            });
        });
    }

    async saveDocumentsAtomically(documents: DurableDocumentMutation[], requireAbsent = false, replaceCollections: string[] = [],
        configAuthority?: import('../DatabaseAdapter').V3ConfigPushAuthorityPrecondition): Promise<void> {
        if (!documents.length && !replaceCollections.length) return;
        const expectedConfigJson = configAuthority ? JSON.stringify(configAuthority.expectedConfig) : undefined;
        const assertConfigIdentity = configAuthority?.assertIdentity;
        if (configAuthority && documents.some(row => row.v3FiscalMetadataOperation || row.recoveryOriginal
            || row.document.v3InventoryBaseline || row.requireAbsent || row.expectedDocument !== undefined || row.v3StockRequirements)) {
            throw new Error('SYNC_V3_CONFIG_PUSH_PRECONDITION_INCOMPATIBLE');
        }
        await this.withWriteLock(async () => {
            const db = this.ensureDb();
            const now = new Date().toISOString();
            const approval = openDayApprovalGuard(documents);
            if (approval) {
                if (requireAbsent || replaceCollections.length || configAuthority) throw Error('OPEN_DAY_STORAGE');
                await this.executeUnlocked(documents.map(({collectionName,document,expectedDocument}) => ({
                    statement: 'UPDATE documents SET data=?, updatedAt=? WHERE collection_name=? AND doc_id=? AND data=?',
                    values:[JSON.stringify(document), now, collectionName, document.id, expectedDocument],
                })), async () => { approval(); }, false, async () => {
                    for (const {collectionName,document} of documents) {
                        const saved = await db.query('SELECT data FROM documents WHERE collection_name=? AND doc_id=?',
                            [collectionName,document.id]);
                        if (saved.values?.[0]?.data !== JSON.stringify(document)) throw Error('OPEN_DAY_LOCAL_CONFLICT');
                    }
                    approval();
                },'openDayApproval');
                return;
            }
            if (isOpenDayImport(documents)) {
                // A received document retains its original inventory stamp. It is not
                // a sale against the newly installed catalog or a new fiscal issue.
                if (!requireAbsent || replaceCollections.length || configAuthority) throw Error('OPEN_DAY_STORAGE');
                await this.executeUnlocked(documents.map(({collectionName, document}) => ({
                    statement: 'INSERT INTO documents(collection_name,doc_id,data,sort_order,updatedAt) VALUES(?,?,?,0,?)',
                    values: [collectionName, document.id, JSON.stringify(document), now],
                })), undefined, false, undefined, 'openDayImport');
                return;
            }
            if (documents.some(row=>row.v3FiscalMetadataOperation==='FISCAL_DISPATCH_CLAIM')) {
              if(requireAbsent||replaceCollections.length)throw Error('SYNC_V3_FISCAL_METADATA_MUTATION_DENIED');
              await validateFiscalDispatchClaimBatch(documents);
              await this.executeUnlocked(documents.map(row=>({statement:row.collectionName==='fiscalDispatchClaims'
                ? 'INSERT INTO documents(collection_name,doc_id,data,sort_order,updatedAt) VALUES(?,?,?,0,?)'
                : 'UPDATE documents SET data=?,updatedAt=? WHERE collection_name=? AND doc_id=? AND data=?',
                values:row.collectionName==='fiscalDispatchClaims'?[row.collectionName,row.document.id,JSON.stringify(row.document),now]
                  :[JSON.stringify(row.document),now,row.collectionName,row.document.id,row.expectedDocument]})),async()=>{
                await this.assertV3FinancialBaseline(documents);
                const claim=documents.find(row=>row.collectionName==='fiscalDispatchClaims')!.document;
                if(claim.schemaVersion===2){
                  const rows=(await db.query(FISCAL_OUTBOX_SOURCE_SQL,fiscalOutboxSourceParams(claim.sourceTransactionId))).values as FiscalOutboxAnchor[] || [];
                  const actual=captureFiscalOutboxAnchors(rows,claim.sourceTransactionId);
                  if(JSON.stringify(actual)!==JSON.stringify(claim.outboxAnchors))throw Error('FISCAL_V3_ORIGINAL_OUTBOX_CHANGED');
                }
                const source=documents.find(row=>row.collectionName==='transactions')!,scope=source.document.fiscalSubmissionScope;
                const config=documents.find(row=>row.collectionName==='config')!.document;
                const terminals=(config.terminals||[]).filter((row:any)=>row.id===scope.terminalId),terminal=terminals[0];
                const binding=terminal?.config?.erpBinding;
                if(terminals.length!==1||binding?.tenantId!==scope.tenantId||binding?.companyId!==scope.companyId||binding?.storeId!==scope.storeId
                  ||terminal.config?.currentDeviceId!==scope.deviceId||String(config.companyInfo?.rnc||'').replace(/\D/g,'')!==scope.issuerRnc
                  ||getProviderEnvironment(getEffectiveFiscalComplianceConfig(config as any,terminal.config),'MSELLER')!==scope.environment)throw Error('SYNC_V3_FISCAL_METADATA_MUTATION_DENIED');
              });
              return;
            }
            if (documents.some(row => row.v3FiscalMetadataOperation)) {
              if (requireAbsent || replaceCollections.length || documents.some(row => !row.v3FiscalMetadataOperation)) {
                throw new Error('SYNC_V3_FISCAL_METADATA_MUTATION_DENIED');
              }
              if (documents.some(row => ['FISCAL_STATUS_RECONCILE','FISCAL_PRINT_EVIDENCE_APPEND'].includes(row.v3FiscalMetadataOperation!))) {
                const transaction = documents.find(row => row.collectionName === 'transactions');
                const history = documents.find(row => row.collectionName === 'transactionHistory');
                if (documents.length !== 2 || !transaction || !history
                  || documents.some(row => row.v3FiscalMetadataOperation !== documents[0].v3FiscalMetadataOperation)
                  || transaction.document.id !== history.document.id
                  || JSON.stringify(transaction.document.fiscalStatusProof) !== JSON.stringify(history.document.fiscalStatusProof)
                  || JSON.stringify(transaction.document.fiscalPrintProof) !== JSON.stringify(history.document.fiscalPrintProof)
                  || history.v3ExpectedRetainedDocument?.collection !== 'transactions'
                  || history.v3ExpectedRetainedDocument.id !== transaction.document.id
                  || history.v3ExpectedRetainedDocument.expected !== transaction.expectedDocument) {
                  throw new Error('SYNC_V3_FISCAL_METADATA_MUTATION_DENIED');
                }
              }
              await db.execute('BEGIN TRANSACTION;', false);
              try {
                await this.assertV3FinancialBaseline(documents);
                for (const mutation of documents) {
                  await validateV3FiscalMetadataMutation(mutation);
                  if (['FISCAL_SUBMISSION_SCOPE_APPEND','FISCAL_LOOKUP_APPROVAL_APPEND','FISCAL_STATUS_RECONCILE','FISCAL_PRINT_EVIDENCE_APPEND'].includes(mutation.v3FiscalMetadataOperation!)) {
                    const canonical = mutation.collectionName === 'transactionHistory' ? JSON.parse(mutation.v3ExpectedRetainedDocument?.expected || '{}') : mutation.document;
                    const scope = canonical.fiscalSubmissionScope || canonical.fiscalLookupApproval;
                    const configRows = await db.query("SELECT data FROM documents WHERE collection_name='config' AND doc_id='current'");
                    const config = JSON.parse(String(configRows.values?.[0]?.data || '{}'));
                    const terminals = (config.terminals || []).filter((terminal: any) => terminal.id === scope?.terminalId);
                    const binding = terminals[0]?.config?.erpBinding;
                    if (terminals.length !== 1 || binding?.tenantId !== scope?.tenantId || binding?.companyId !== scope?.companyId
                      || terminals[0]?.config?.currentDeviceId !== scope?.deviceId || (!scope?.storeId || binding?.storeId !== scope.storeId)
                      || String(config.companyInfo?.rnc || '').replace(/\D/g,'') !== scope?.issuerRnc
                      || getProviderEnvironment(getEffectiveFiscalComplianceConfig(config,terminals[0]?.config),'MSELLER') !== scope?.environment) throw new Error('SYNC_V3_FISCAL_METADATA_MUTATION_DENIED');
                  }
                  if (mutation.v3FiscalMetadataOperation === 'PRESUBMIT_EVIDENCE_REPAIR') {
                    const audit = mutation.document.fiscalPreSubmitRecoveryAudit?.at(-1);
                    const configRows = await db.query("SELECT data FROM documents WHERE collection_name='config' AND doc_id='current'");
                    const config = JSON.parse(String(configRows.values?.[0]?.data || '{}'));
                    const terminals = (config.terminals || []).filter((terminal: any) => terminal.id === audit?.scope?.terminalId);
                    const binding = terminals[0]?.config?.erpBinding;
                    if (terminals.length !== 1 || binding?.tenantId !== audit.scope.tenantId || binding?.companyId !== audit.scope.companyId) {
                      throw new Error('SYNC_V3_FISCAL_METADATA_MUTATION_DENIED');
                    }
                  }
                  await db.run('UPDATE documents SET data=?,updatedAt=? WHERE collection_name=? AND doc_id=? AND data=?',
                    [JSON.stringify(mutation.document),now,mutation.collectionName,mutation.document.id,mutation.expectedDocument],false);
                  const updated = await db.query('SELECT changes() AS changed');
                  if (Number(updated.values?.[0]?.changed) !== 1) throw new Error('SYNC_V3_CONCURRENT_FINANCIAL_UPDATE');
                }
                await db.execute('COMMIT;', false);
              } catch(error) {
                await this.rollbackTransaction(db);
                throw error;
              }
              return;
            }
            const needsFinancialPrecondition = Boolean(configAuthority) || documents.some(row => row.recoveryOriginal || row.document.v3InventoryBaseline
              || row.requireAbsent || row.expectedDocument !== undefined || row.v3StockRequirements);
            const assertAbsent = async () => {
              for (const { collectionName, document } of documents) {
                const rows = await db.query('SELECT doc_id FROM documents WHERE collection_name = ? AND doc_id = ?', [collectionName, document.id]);
                if (rows.values?.length) throw new Error('RECOVERY_LOCAL_CONFLICT:' + collectionName + ':' + document.id);
              }
            };
            // Preserve the established legacy executeSet path; V3/CAS checks must run after BEGIN.
            if (requireAbsent && !needsFinancialPrecondition) await assertAbsent();
            const precondition = async () => {
              if (configAuthority) {
                if (JSON.stringify(await this.readConfigOwned()) !== expectedConfigJson) throw new Error('SYNC_V3_BINDING_CHANGED');
                const result: unknown = assertConfigIdentity!();
                if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('SYNC_V3_ASYNC_IDENTITY_GUARD_FORBIDDEN');
              }
              await assertRetirementRecoveryPromotion(db,documents);
              await this.assertV3FinancialBaseline(documents);
              if (requireAbsent) await assertAbsent();
            };
            const legacyTxs=documents.filter(row=>row.collectionName==='transactions'&&(row.document as any)?.fiscalIssuance&&!(row.document as any).fiscalAllocationAuthorizationId).map(row=>row.document as any);
            const fiscalStatements=(await Promise.all(legacyTxs.map(tx=>this.planLegacyFiscalCommit(tx)))).flat();
            await this.executeUnlocked([...replaceCollections.flatMap(name => this.collectionReplacementStatements(name,documents.filter(d=>d.collectionName===name).map(d=>d.document.id),now)), ...documents.map(({ collectionName, document }) => ({
                statement: DOCUMENT_UPSERT_SQL,
                values: [collectionName, document.id, JSON.stringify(document), collectionName, document.id, collectionName, now],
            })), ...fiscalStatements], needsFinancialPrecondition ? precondition : undefined,
                false, undefined, 'atomicDocuments');
            for(const tx of legacyTxs)clearDeferredFiscalReservation(String(tx.fiscalIssuance?.ncf||''));
        });
    }

    async bulkUpsert<T extends { id: string }>(collectionName: string, docs: T[]): Promise<void> {
        if (!docs || docs.length === 0) return;
        await this.upsertStoredDocuments(collectionName, docs);
    }

    async bulkUpdateProducts(productIds: string[], updates: any, _userId?: string, _userName?: string): Promise<void> {
        const products = await this.getCollection<any>('products') || [];
        if (!Array.isArray(products)) return;

        const idSet = new Set(productIds || []);
        const now = new Date().toISOString();
        const updatedProducts = products.reduce((acc: any[], product: any) => {
            if (!idSet.has(product.id)) return acc;

            const next = { ...product };
            if (updates?.flags) {
                next.operationalFlags = { ...(next.operationalFlags || {}) };
                Object.entries(updates.flags).forEach(([key, cfg]: [string, any]) => {
                    if (cfg?.apply) {
                        (next.operationalFlags as any)[key] = cfg.value;
                    }
                });
            }
            if (updates?.classification) {
                if (updates.classification.categoryId) next.category = updates.classification.categoryId;
                if (updates.classification.measurementUnit) next.measurementUnit = updates.classification.measurementUnit;
                if (updates.classification.purchaseUnit) next.purchaseUnit = updates.classification.purchaseUnit;
            }
            if (updates?.pricing?.tariffActions) {
                const tariffCatalog = new Map(
                    (updates.pricing.tariffs || []).map((tariff: any) => [tariff.id, tariff])
                );
                next.tariffs = [...(next.tariffs || [])];

                Object.entries(updates.pricing.tariffActions).forEach(([tariffId, action]) => {
                    const existingIndex = next.tariffs.findIndex((tariff: any) => tariff.tariffId === tariffId);
                    if (action === 'ASSIGN') {
                        if (existingIndex === -1) {
                            const tariffMeta = tariffCatalog.get(tariffId) as { id: string; name?: string } | undefined;
                            next.tariffs.push({
                                tariffId,
                                name: tariffMeta?.name,
                                price: Number(next.price || 0),
                                costBase: Number(next.cost || 0),
                                margin: next.cost > 0
                                    ? ((Number(next.price || 0) - Number(next.cost || 0)) / Number(next.cost || 0)) * 100
                                    : 30
                            });
                        }
                    } else if (action === 'REMOVE' && existingIndex !== -1) {
                        next.tariffs.splice(existingIndex, 1);
                    }
                });
            }
            if (updates?.warehouseActions) {
                const activeInWarehouses = new Set(next.activeInWarehouses || []);
                Object.entries(updates.warehouseActions).forEach(([whId, action]) => {
                    if (action === 'ENABLE') {
                        activeInWarehouses.add(whId);
                    } else if (action === 'DISABLE') {
                        activeInWarehouses.delete(whId);
                    }
                });
                next.activeInWarehouses = Array.from(activeInWarehouses);
            }
            next.updatedAt = now;
            acc.push(next);
            return acc;
        }, []);

        await this.bulkUpsert('products', updatedProducts);
    }

    getDocument<T>(collectionName:string,id:string):Promise<T|null> {
        const reader = captureCheckoutDocumentReader('getDocument');
        return this.withWriteLock(()=>this.getDocumentUnlocked<T>(collectionName,id,reader));
    }

    readV3OperationalAuthorityConfig(): Promise<import('../../sync/LargeMasterSyncV3OperationalConfigScope').V3OperationalAuthorityConfig | null> {
        return this.withWriteLock(() => this.readV3OperationalAuthorityConfigOwned());
    }

    readV3OperationalAuthority(...[runtime, assertConfig, observe]: Parameters<NonNullable<DatabaseAdapter['readV3OperationalAuthority']>>) {
        observe('QUEUE_START');
        return this.withWriteLock(async () => {
            observe('QUEUE_END');
            observe('CONFIG_START');
            try {
                const combined = await this.ownedMasterSyncV3Store.readOperationalSnapshot(runtime, true);
                if (combined.configTerminals) {
                    assertConfig({ terminals: combined.configTerminals });
                    return combined;
                }
                const config = await this.readV3OperationalAuthorityConfigOwned() ?? await this.readConfigOwned();
                assertConfig(config);
            } finally {
                observe('CONFIG_END');
            }
            observe('SNAPSHOT_START');
            try {
                return await this.ownedMasterSyncV3Store.readOperationalSnapshot(runtime);
            } finally {
                observe('SNAPSHOT_END');
            }
        });
    }

    private async readV3OperationalAuthorityConfigOwned() {
        // Other config layouts go through the legacy reader, which owns the precedence and error rules.
        // JSON values preserve types and complete policy objects for the shared JS scope check.
        const result = await this.ensureDb().query(`
            SELECT CASE WHEN json_valid(doc.data) THEN CASE
                WHEN (doc.data ->> '$.id') = 'current'
                AND json_type(doc.data, '$.terminals') = 'array'
                AND NOT EXISTS (
                    SELECT 1 FROM json_each(doc.data, '$.terminals') AS terminal
                    WHERE CASE WHEN terminal.type = 'object' THEN json_type(terminal.value, '$.config') END IS NOT 'object'
                )
                THEN (SELECT json_group_array(json_object(
                    'id', terminal.value -> '$.id',
                    'config', json_object(
                        'erpTerminalId', terminal.value -> '$.config.erpTerminalId',
                        'currentDeviceId', terminal.value -> '$.config.currentDeviceId',
                        'erpBinding', terminal.value -> '$.config.erpBinding',
                        'inventoryScope', terminal.value -> '$.config.inventoryScope',
                        'pricing', terminal.value -> '$.config.pricing',
                        'fiscal', terminal.value -> '$.config.fiscal'
                    )
                )) FROM json_each(doc.data, '$.terminals') AS terminal)
            END END AS terminals
            FROM documents AS doc
            WHERE doc.collection_name = ? AND doc.doc_id = ?
            AND NOT EXISTS (
                SELECT 1 FROM documents AS sibling
                WHERE sibling.collection_name = doc.collection_name AND sibling.doc_id <> doc.doc_id
            )`, ['config', 'current']);
        const terminals = result.values?.[0]?.terminals;
        return typeof terminals === 'string' ? { terminals: JSON.parse(terminals) } : null;
    }

    readFiscalStatusConfig(terminalId: string, deviceId: string): Promise<unknown> {
        return this.withWriteLock(() => measureSettingsReturnQa('sqlite.lane.read.fiscalStatusConfig', async () => {
            // Keep all exact matches so the caller can still reject duplicate terminals.
            // Mirror the snapshot paths read by resolveTerminalFiscalMode.
            // Fall back to the full collection decoder when the canonical layout is ambiguous.
            const result = await this.ensureDb().query(`
                SELECT CASE WHEN json_valid(doc.data) THEN CASE
                    WHEN doc.data ->> '$.id' = 'current'
                    AND json_type(doc.data, '$.terminals') = 'array'
                    AND NOT EXISTS (
                        SELECT 1 FROM json_each(doc.data, '$.terminals') AS terminal
                        WHERE CASE WHEN terminal.type = 'object' THEN json_type(terminal.value, '$.config') END IS NOT 'object'
                    )
                    THEN json_object(
                        'companyInfo', json_object('rnc', doc.data -> '$.companyInfo.rnc'),
                        'fiscalCompliance', doc.data -> '$.fiscalCompliance',
                        'terminals', json((SELECT json_group_array(json_object(
                            'id', terminal.value -> '$.id',
                            'config', json_object(
                                'currentDeviceId', terminal.value -> '$.config.currentDeviceId',
                                'erpBinding', json_object(
                                    'tenantId', terminal.value -> '$.config.erpBinding.tenantId',
                                    'companyId', terminal.value -> '$.config.erpBinding.companyId',
                                    'storeId', terminal.value -> '$.config.erpBinding.storeId'
                                ),
                                'fiscal', terminal.value -> '$.config.fiscal',
                                'erpSnapshot', json_object(
                                    'fiscalMode', terminal.value -> '$.config.erpSnapshot.fiscalMode',
                                    'fiscal_mode', terminal.value -> '$.config.erpSnapshot.fiscal_mode',
                                    'resolved', json_object(
                                        'terminalFiscalConfig', terminal.value -> '$.config.erpSnapshot.resolved.terminalFiscalConfig',
                                        'terminal_fiscal_config', terminal.value -> '$.config.erpSnapshot.resolved.terminal_fiscal_config',
                                        'fiscal', terminal.value -> '$.config.erpSnapshot.resolved.fiscal'
                                    ),
                                    'config', json_object('fiscal', terminal.value -> '$.config.erpSnapshot.config.fiscal'),
                                    'terminal', json_object(
                                        'fiscal', terminal.value -> '$.config.erpSnapshot.terminal.fiscal',
                                        'config', json_object('fiscal', terminal.value -> '$.config.erpSnapshot.terminal.config.fiscal')
                                    )
                                )
                            )
                        )) FROM json_each(doc.data, '$.terminals') AS terminal
                            WHERE json_type(terminal.value, '$.id') = 'text'
                            AND terminal.value ->> '$.id' COLLATE BINARY = ?
                            AND json_type(terminal.value, '$.config.currentDeviceId') = 'text'
                            AND terminal.value ->> '$.config.currentDeviceId' COLLATE BINARY = ?))
                    )
                END END AS data
                FROM documents AS doc
                WHERE doc.collection_name = 'config' AND doc.doc_id = 'current'
                AND NOT EXISTS (
                    SELECT 1 FROM documents AS sibling
                    WHERE sibling.collection_name = doc.collection_name AND sibling.doc_id <> doc.doc_id
                )`, [terminalId, deviceId]);
            const projected = result.values?.[0]?.data;
            if (typeof projected === 'string') return JSON.parse(projected);
            return this.fromStoredDocuments('config', await this.readStoredDocuments('config'));
        }));
    }

    readOfflineFiscalAuthorityConfig(): Promise<Pick<import('../../../types').BusinessConfig, 'companyInfo' | 'terminals'> | null> {
        return this.withWriteLock(async () => {
            // Preserve the persisted RNC and terminal JSON types while avoiding unrelated config data.
            const result = await this.ensureDb().query(`SELECT CASE WHEN json_valid(data) THEN
                json_object('companyInfo', json_object('rnc', data -> '$.companyInfo.rnc'),
                            'terminals', data -> '$.terminals') END AS data
                FROM documents WHERE collection_name = ? AND doc_id = ? LIMIT 1`, ['config', 'current']);
            const projected = result.values?.[0]?.data;
            return typeof projected === 'string' ? JSON.parse(projected) : null;
        });
    }

    getDocumentsByIds<T>(collectionName: string, ids: readonly string[]): Promise<T[]> {
        const reader = captureCheckoutDocumentReader('getDocumentsByIds');
        return this.withWriteLock(async () => {
            if (!ids.length) return [];
            if (ids.length > 100) throw new Error('DOCUMENT_BATCH_READ_LIMIT');
            const result = await this.ensureDb().query(
                `SELECT data FROM documents WHERE collection_name = ? AND doc_id IN (${ids.map(() => '?').join(',')})`,
                attributeCheckoutDocumentRead([collectionName, ...ids], reader),
            );
            return (result.values || []).map(row => JSON.parse(String(row.data)) as T);
        });
    }

    private async getDocumentUnlocked<T>(collectionName: string, id: string, reader?: string): Promise<T | null> {
        const db = this.ensureDb();
        const result = await db.query(
            'SELECT data FROM documents WHERE collection_name = ? AND doc_id = ? LIMIT 1',
            attributeCheckoutDocumentRead([collectionName, id], reader)
        );
        const row = Array.isArray(result?.values) ? result.values[0] : null;
        const rawValue = row && typeof row === 'object' ? (row as Record<string, unknown>).data : null;
        if (typeof rawValue !== 'string' || !rawValue.trim()) return null;

        try {
            return JSON.parse(rawValue) as T;
        } catch (error) {
            console.warn(`[CapacitorSQLiteAdapter] Failed to parse ${collectionName}/${id}:`, error);
            return null;
        }
    }

    async deleteDocument(collectionName: string, id: string): Promise<void> {
        const db = this.ensureDb();
        if(collectionName==='globalSequenceCounter') throw new Error('NATIVE_FINANCIAL_COUNTER_DELETE_FORBIDDEN');
        await this.withWriteLock(async()=>{
            if(collectionName==='internalSequences') {
                await db.run("UPDATE documents SET data=json_set(data,'$.active',json('false')),updatedAt=? WHERE collection_name=? AND doc_id=?",[new Date().toISOString(),collectionName,id]);
                return;
            }
            await db.run('DELETE FROM documents WHERE collection_name = ? AND doc_id = ?', [collectionName, id]);
        });
    }

    async acknowledgeAppliedEvent(eventId: string, timestamp: string): Promise<void> {
        await this.withWriteLock(() => this.withNativeTransaction(async () => {
            const db = this.ensureDb();
            const result = await db.run(appliedEventSql, [timestamp, timestamp, eventId], false);
            if (result.changes?.changes !== 1) return;
            const rows = (await db.query(`
                SELECT event_type, aggregate_id, schema_version, payload_json, status, erp_applied_at
                FROM sync_outbox_v2 WHERE aggregate_type='TRANSACTION' AND aggregate_id=(
                    SELECT aggregate_id FROM sync_outbox_v2 WHERE event_id=? AND aggregate_type='TRANSACTION'
                    AND event_type IN ('SALE_POSTED','PAYMENT_POSTED')
                ) LIMIT 3`, [eventId])).values || [];
            const source = appliedTicketSource(rows);
            if (!source) return;
            await db.run(`UPDATE documents SET data=json_set(data,'$.syncStatus','APPLIED_ERP',
                '$.durableAckEventId',?) WHERE collection_name='transactions' AND doc_id=? AND data=?`,
                [eventId, rows[0].aggregate_id, source], false);
        }));
    }

    async executeSQL(query: string, params: any[] = []): Promise<any> {
        const db = this.ensureDb();
        const normalized = query.trim();
        const isReadQuery = /^(SELECT|PRAGMA|WITH)\b/i.test(normalized);

        if (isReadQuery) {
            const result = await this.withWriteLock(() => db.query(normalized, params));
            const rows = Array.isArray(result?.values) ? result.values : [];
            if (rows.length === 0) return [];

            if (Array.isArray(rows[0])) {
                return rows;
            }

            const columns = Object.keys(rows[0]);
            return [
                {
                    columns,
                    values: rows.map((row: Record<string, unknown>) => columns.map((column) => row[column]))
                }
            ];
        }

        return this.withWriteLock(() => db.run(normalized, params));
    }

    async readTrackingCheckout(cartIdentity:string,scope:TrackingScope){return this.withWriteLock(()=>readTrackingOperation(this.ensureDb() as any,cartIdentity,scope));}
    async readCommittedTrackingReceipt(operation:TrackingOperation){return this.withWriteLock(()=>readCommittedTrackingReceipt(this.ensureDb() as any,operation));}
    async readTrackingAuthority(allocationId:string):Promise<{authorityJson:string;witnessHash:string;availableMinor:number}|null>{
        const row=(await this.ensureDb().query("SELECT a.authority_json,a.delivery_witness_hash,a.state,json_extract(a.authority_json,'$.quantityMinor')-a.consumed_minor-coalesce((SELECT sum(c.quantity_minor) FROM pos_tracking_checkout_v1 c WHERE c.allocation_id=a.id AND c.phase IN('PREPARED','EFFECT_POSSIBLE')),0) available_minor FROM pos_tracking_allocations_v1 a WHERE a.id=?",[allocationId])).values?.[0];return row?{authorityJson:String(row.authority_json),witnessHash:String(row.delivery_witness_hash),availableMinor:row.state==='ACTIVE'?Number(row.available_minor):0}:null;
    }
    async installTrackingAuthority(authority:TrackingAuthority,previouslySeen:boolean,serverConsumedMinor=0,deliveryWitnessHash?:string,deliveryClock?:import('../TrackingAllocationStore').TrackingDeliveryClock):Promise<void>{
        await this.withWriteLock(()=>this.executeUnlocked([],()=>installTrackingAllocation(this.ensureDb() as any,authority,previouslySeen,serverConsumedMinor,deliveryWitnessHash,deliveryClock),true));
    }
    async prepareTrackingCheckout(checkoutId:string,selections:TrackingSelection[],scope:Pick<TrackingAuthority,'tenantId'|'companyId'|'storeId'|'warehouseId'|'terminalId'|'deviceId'>,operation:{transactionId:string;cartIdentity:string}):Promise<void>{
        await this.withWriteLock(()=>this.executeUnlocked([],async()=>{await prepareTrackingOperation(this.ensureDb() as any,checkoutId,operation.transactionId,operation.cartIdentity,scope);await prepareTrackingCheckout(this.ensureDb() as any,checkoutId,selections,scope);},true));
    }
    async fenceTrackingCheckout(checkoutId:string,paymentId:string):Promise<number>{
        let effectAt=0;await this.withWriteLock(()=>this.executeUnlocked([],async()=>{effectAt=await fenceTrackingCheckout(this.ensureDb() as any,checkoutId);await recordTrackingPaymentEffect(this.ensureDb() as any,checkoutId,paymentId);},true));return effectAt;
    }
    async abandonTrackingCheckout(checkoutId:string):Promise<void>{
        await this.withWriteLock(()=>this.executeUnlocked([],async()=>{await abandonTrackingCheckout(this.ensureDb() as any,checkoutId);await retireTrackingOperation(this.ensureDb() as any,checkoutId);},true));
    }

    async readDispatchActivePoolState():Promise<string|null>{
        return this.withWriteLock(async()=>{const row=(await this.ensureDb().query('SELECT p.state FROM pos_dispatch_pool_v1 p JOIN pos_dispatch_active_pool_v1 a ON a.pool_id=p.pool_id JOIN master_v3_operational_owner o ON o.binding=a.native_binding WHERE a.singleton=1')).values?.[0];return row?String(row.state):null;});
    }
    async dispatchNativeSchemaHash():Promise<string>{
        return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(COMPANY_DISPATCH_ESCROW_SCHEMA+DISPATCH_ADOPTION_SCHEMA+DISPATCH_POOL_INSTALL_SCHEMA+DISPATCH_FINANCIAL_SOURCE_GUARDS))),n=>n.toString(16).padStart(2,'0')).join('');
    }
    async prepareDispatchBarrierProof(snapshot:DispatchPoolSnapshot):Promise<Record<string,unknown>>{
        return this.withWriteLock(()=>this.withNativeTransaction(()=>prepareDispatchBarrierProof(this.ensureDb() as any,snapshot)));
    }
    async readDispatchPoolInstallation(bindingId:string,generation:string):Promise<{witnessHash:string;nativeSchemaHash:string}|null>{
        return this.withWriteLock(async()=>{const row=(await this.ensureDb().query('SELECT witness_hash,native_schema_hash FROM pos_dispatch_pool_install_v1 WHERE pool_id=?',[dispatchPoolId({id:bindingId,generation})])).values?.[0];return row?{witnessHash:String(row.witness_hash),nativeSchemaHash:String(row.native_schema_hash)}:null;});
    }
    async installDispatchPoolSnapshot(snapshot:DispatchPoolSnapshot,witnessHash:string,nativeSchemaHash:string,previouslySeen:boolean):Promise<string>{
        return this.withWriteLock(()=>this.withNativeTransaction(()=>installDispatchPoolSnapshot(this.ensureDb() as any,snapshot,witnessHash,nativeSchemaHash,previouslySeen)));
    }
    async acknowledgeDispatchAdoption(eventId:string,proof:DispatchAdoptionProof,at:string):Promise<void>{
        await this.withWriteLock(()=>this.withNativeTransaction(()=>acknowledgeDispatchAdoption(this.ensureDb() as any,eventId,proof,at)));
    }
    async readDispatchCommittedReceipt(transactionId:string):Promise<Transaction|null>{
        return this.withWriteLock(async()=>{const rows=(await this.ensureDb().query("SELECT c.source_snapshot_json FROM pos_dispatch_native_capture_v1 c JOIN pos_dispatch_precharge_v1 p ON p.checkout_id=c.checkout_id AND p.phase='COMMITTED' AND p.event_id=c.event_id JOIN pos_dispatch_pool_install_v1 i ON i.pool_id=c.pool_id JOIN master_v3_operational_owner o ON o.binding=i.native_binding WHERE c.transaction_id=? AND EXISTS(SELECT 1 FROM documents d WHERE d.collection_name='transactionHistory' AND d.doc_id=c.transaction_id) LIMIT 2",[transactionId])).values||[];if(rows.length>1)throw Error('DISPATCH_RETAINED_RECEIPT_REQUIRED');return rows[0]?JSON.parse(String(rows[0].source_snapshot_json)):null;});
    }
    async readDispatchPendingCheckout(cartIds?:string[]):Promise<{checkoutId:string;transactionId:string;phase:string;source:Record<string,unknown>;payments:import('../../../types').PaymentEntry[];receipt?:Transaction;fiscalCheckout?:import('../../fiscal/FiscalWorkflowV2Types').FiscalWorkflowCheckoutV2}|null>{
        return this.withWriteLock(async()=>{
            const rows=(await this.ensureDb().query("SELECT p.* FROM pos_dispatch_precharge_v1 p JOIN pos_dispatch_pool_install_v1 a ON a.pool_id=p.pool_id JOIN master_v3_operational_owner o ON o.binding=a.native_binding WHERE p.phase IN('PREPARED','EFFECT_POSSIBLE') AND NOT EXISTS(SELECT 1 FROM pos_fiscal_checkouts_v2 f WHERE f.checkout_id=p.checkout_id) ORDER BY p.checkout_id LIMIT 2")).values||[];
            const joint=(await this.ensureDb().query("SELECT p.*,f.checkout_id fiscal_checkout_id,f.transaction_id fiscal_transaction_id,f.scope_key fiscal_scope_key,f.cart_identity fiscal_cart_identity,f.phase fiscal_phase,f.checkout_json fiscal_checkout_json FROM pos_dispatch_precharge_v1 p JOIN pos_dispatch_pool_install_v1 a ON a.pool_id=p.pool_id JOIN master_v3_operational_owner o ON o.binding=a.native_binding LEFT JOIN pos_fiscal_checkouts_v2 f ON f.checkout_id=p.checkout_id WHERE p.phase='EFFECT_POSSIBLE' AND (f.checkout_id IS NOT NULL OR EXISTS(SELECT 1 FROM pos_fiscal_checkout_current_v2 c WHERE c.checkout_id=p.checkout_id) OR EXISTS(SELECT 1 FROM pos_fiscal_pending_numbers_v2 n WHERE n.checkout_id=p.checkout_id)) ORDER BY p.checkout_id LIMIT 2")).values||[];
            let fiscalCheckout:import('../../fiscal/FiscalWorkflowV2Types').FiscalWorkflowCheckoutV2|undefined;
            for(const candidate of joint){
                try{
                    const checkout=JSON.parse(String(candidate.fiscal_checkout_json)),source=JSON.parse(String(candidate.source_json)),scope=JSON.parse(checkout.scopeKey);
                    const pointers=(await this.ensureDb().query('SELECT scope_key,checkout_id FROM pos_fiscal_checkout_current_v2 WHERE checkout_id=? OR scope_key=?',[candidate.checkout_id,checkout.scopeKey])).values||[];
                    if(candidate.fiscal_checkout_id!==candidate.checkout_id||candidate.fiscal_transaction_id!==candidate.transaction_id||candidate.fiscal_phase!=='EFFECT_POSSIBLE'||checkout.checkoutId!==candidate.checkout_id||checkout.transactionId!==candidate.transaction_id||checkout.phase!==candidate.fiscal_phase||checkout.scopeKey!==candidate.fiscal_scope_key||checkout.cartIdentity!==candidate.fiscal_cart_identity||source.companyDispatchSource?.checkoutId!==candidate.checkout_id||typeof checkout.operationId!=='string'||!checkout.operationId||!Array.isArray(checkout.paymentIds)||!checkout.paymentIds.length||checkout.paymentIds.some((id:unknown)=>typeof id!=='string'||!id)||new Set(checkout.paymentIds).size!==checkout.paymentIds.length||pointers.length!==1||pointers[0].checkout_id!==candidate.checkout_id||pointers[0].scope_key!==checkout.scopeKey)throw Error('INVALID_JOINT_IDENTITY');
                    await this.assertDispatchFiscalScopeUnlocked(String(candidate.pool_id),scope);
                    fiscalCheckout=checkout;
                }catch{throw Error('DISPATCH_JOINT_CHECKOUT_RECONCILIATION_REQUIRED');}
            }
            const pending=[...rows.filter(row=>!joint.some(candidate=>candidate.checkout_id===row.checkout_id)),...joint];
            if(pending.length>1)throw Error('DISPATCH_PREVIOUS_PAYMENT_RECONCILIATION_REQUIRED');
            let row=pending[0];
            if(!row&&cartIds?.length){
                if(cartIds.some(id=>typeof id!=='string'||!id)||new Set(cartIds).size!==cartIds.length)throw Error('DISPATCH_CART_LINE_IDENTITY');
                const committed=(await this.ensureDb().query("SELECT p.*,c.source_snapshot_json FROM pos_dispatch_precharge_v1 p JOIN pos_dispatch_pool_install_v1 a ON a.pool_id=p.pool_id JOIN master_v3_operational_owner o ON o.binding=a.native_binding JOIN pos_dispatch_native_capture_v1 c ON c.checkout_id=p.checkout_id AND c.transaction_id=p.transaction_id WHERE p.phase='COMMITTED' AND (SELECT json_group_array(cart_id) FROM (SELECT json_extract(value,'$.cartId') cart_id FROM json_each(p.source_json,'$.items') ORDER BY cart_id))=? LIMIT 2",[JSON.stringify([...cartIds].sort())])).values||[];
                if(committed.length>1)throw Error('DISPATCH_PREVIOUS_PAYMENT_RECONCILIATION_REQUIRED');row=committed[0];
            }
            if(!row)return null;
            const receipt=row.source_snapshot_json?JSON.parse(String(row.source_snapshot_json)) as Transaction:undefined;
            if(receipt&&!((await this.ensureDb().query("SELECT 1 retained FROM documents WHERE collection_name='transactionHistory' AND doc_id=?",[row.transaction_id])).values?.length))throw Error('DISPATCH_RETAINED_RECEIPT_REQUIRED');
            return{checkoutId:String(row.checkout_id),transactionId:String(row.transaction_id),phase:String(row.phase),source:JSON.parse(String(row.source_json)),payments:receipt?.payments||(row.effects_json?JSON.parse(String(row.effects_json)):[]),...(receipt?{receipt}:{}),...(fiscalCheckout?{fiscalCheckout}:{})};
        });
    }
    private async readDispatchNoStockSourcesUnlocked(items:Record<string,any>[]=[]):Promise<Array<{pin:Record<string,any>;facts:Record<string,any>}>>{
        const sources:Array<{pin:Record<string,any>;facts:Record<string,any>}>=[];
        if(items.length>200)throw Error('DISPATCH_CHECKOUT_LINES_REQUIRED');
        for(const item of items){const stamp=item.v3SaleAuthority;if(!stamp)continue;
            const row=(await this.ensureDb().query('SELECT record_json FROM master_v3_articles WHERE sync_version=? AND article_id=?',[stamp.syncVersion,item.id])).values?.[0];if(!row)continue;const product=JSON.parse(String(row.record_json));if(product.type!=='SERVICE'&&product.inventoriable!==false)continue;
            const version=(await this.ensureDb().query('SELECT sync_id FROM sync_v3_sessions WHERE sync_id=? AND sync_version=?',[stamp.syncId,stamp.syncVersion])).values?.[0];if(!version)throw Error('DISPATCH_NOSTOCK_PIN_REQUIRED');
            const price=(await this.ensureDb().query('SELECT price FROM master_v3_prices WHERE sync_version=? AND article_id=? AND tariff_id=?',[stamp.syncVersion,item.id,stamp.tariffId])).values?.[0];
            const tariff=(await this.ensureDb().query('SELECT record_json FROM master_v3_tariffs WHERE sync_version=? AND tariff_id=? AND active=1',[stamp.syncVersion,stamp.tariffId])).values?.[0];
            const taxes=(await this.ensureDb().query('SELECT record_json FROM master_v3_taxes WHERE sync_version=? AND active=1',[stamp.syncVersion])).values||[];
            if(!price||!tariff)throw Error('DISPATCH_NOSTOCK_TARIFF_REQUIRED');
            sources.push({pin:{syncId:stamp.syncId,syncVersion:stamp.syncVersion,itemId:item.id,tariffId:stamp.tariffId,binding:stamp.binding},facts:{product,price:Number(price.price),tariff:JSON.parse(String(tariff.record_json)),taxes:taxes.map(t=>JSON.parse(String(t.record_json)))}});
        }return sources;
    }
    async readDispatchCheckoutAuthority(checkoutId?:string,items:import('../../../types').CartItem[]=[]):Promise<import('../../dispatch/DispatchCheckoutSource').DispatchCheckoutAuthority>{
        return this.withWriteLock(async()=>{
            const pool=(await this.ensureDb().query('SELECT p.*,a.native_binding FROM pos_dispatch_active_pool_v1 a JOIN pos_dispatch_pool_v1 p ON p.pool_id=a.pool_id JOIN master_v3_operational_owner o ON o.binding=a.native_binding WHERE a.singleton=1')).values?.[0];
            if(!pool||pool.state!=='WAREHOUSE_DISPATCH')throw Error('DISPATCH_ACTIVE_POOL_REQUIRED');
            const quotas=(await this.ensureDb().query("SELECT q.*,d.witness_hash,clk.witness_hash clock_witness_hash,clk.server_delivered_ms,clk.local_request_started_ms,clk.local_received_ms,clk.max_local_ms,COALESCE((SELECT SUM(l.quantity_minor) FROM pos_dispatch_precharge_lines_v1 l JOIN pos_dispatch_precharge_v1 p ON p.checkout_id=l.checkout_id WHERE l.quota_id=q.id AND p.phase IN('PREPARED','EFFECT_POSSIBLE') AND p.checkout_id<>?),0) prepared FROM pos_dispatch_quota_v1 q JOIN pos_dispatch_quota_delivery_v1 d ON d.quota_id=q.id LEFT JOIN pos_dispatch_delivery_clock_v2 clk ON clk.quota_id=q.id WHERE q.pool_id=? AND q.state='ACTIVE' ORDER BY q.id",[checkoutId||'',pool.pool_id])).values||[];
            const owner=JSON.parse(String(pool.native_binding)),configRows=(await this.ensureDb().query("SELECT data FROM documents WHERE collection_name='config' AND doc_id NOT IN('_db_initialized','config_metadata')")).values||[];
            const terminals=configRows.flatMap(row=>(JSON.parse(String(row.data)).terminals||[]).filter((terminal:any)=>terminal.id===owner[1]&&terminal.config?.currentDeviceId===owner[2]));
            if(terminals.length!==1)throw Error('DISPATCH_ACTIVE_STORE_REQUIRED');
            const expected=terminals[0].config.erpBinding,scoped=(await this.ensureDb().query('SELECT * FROM pos_dispatch_policy_scope_v2 WHERE pool_id=?',[pool.pool_id])).values?.[0];
            if(!expected?.storeId||!expected.companyId||scoped&&(scoped.store_id!==expected.storeId||scoped.company_id!==expected.companyId)||quotas.some(row=>{const q=JSON.parse(String(row.authority_json));return q.scope?.storeId!==expected.storeId||q.scope?.companyId!==expected.companyId;}))throw Error('DISPATCH_ACTIVE_STORE_CHANGED');
            return{poolId:String(pool.pool_id),bindingId:String(pool.binding_id),generation:String(pool.generation),policyRevision:Number(pool.policy_revision),nativeBinding:String(pool.native_binding),noStockSources:await this.readDispatchNoStockSourcesUnlocked(items),quotas:quotas.map(row=>({authority:JSON.parse(String(row.authority_json)),authorityHash:String(row.authority_hash),witnessHash:String(row.witness_hash),availableMinor:dispatchTrackingClockAvailable(JSON.parse(String(row.authority_json)),row)?Number(row.granted_minor)-Number(row.consumed_minor)-Number(row.returned_minor)-Number(row.prepared):0}))};
        });
    }
    async readDispatchQuota(id:string):Promise<{authorityCanonical:string;authorityHash:string;witnessHash:string;availableMinor:number}|null>{
        return this.withWriteLock(async()=>{const row=(await this.ensureDb().query("SELECT q.*,d.witness_hash,clk.witness_hash clock_witness_hash,clk.server_delivered_ms,clk.local_request_started_ms,clk.local_received_ms,clk.max_local_ms,COALESCE((SELECT SUM(l.quantity_minor) FROM pos_dispatch_precharge_lines_v1 l JOIN pos_dispatch_precharge_v1 p ON p.checkout_id=l.checkout_id WHERE l.quota_id=q.id AND p.phase IN('PREPARED','EFFECT_POSSIBLE')),0) prepared FROM pos_dispatch_quota_v1 q JOIN pos_dispatch_quota_delivery_v1 d ON d.quota_id=q.id LEFT JOIN pos_dispatch_delivery_clock_v2 clk ON clk.quota_id=q.id WHERE q.id=?",[id])).values?.[0];return row?{authorityCanonical:row.authority_json,authorityHash:row.authority_hash,witnessHash:row.witness_hash,availableMinor:row.state==='ACTIVE'&&dispatchTrackingClockAvailable(JSON.parse(String(row.authority_json)),row)?Number(row.granted_minor)-Number(row.consumed_minor)-Number(row.returned_minor)-Number(row.prepared):0}:null;});
    }
    async readDispatchEffectClock(checkoutId:string):Promise<Record<string,unknown>|null>{return this.withWriteLock(()=>readDispatchEffectClock(this.ensureDb() as any,checkoutId));}
    async installDispatchQuota(delivery:DispatchQuotaDelivery,scope:DispatchScope,poolId:string,previouslySeen:boolean,witnessHash:string,clock?:import('../CompanyDispatchEscrowStore').DispatchDeliveryClock):Promise<void>{
        await verifyDispatchQuotaDelivery(delivery,scope);
        await this.withWriteLock(()=>this.executeUnlocked([],async()=>{
            const active=(await this.ensureDb().query('SELECT a.pool_id FROM pos_dispatch_active_pool_v1 a JOIN master_v3_operational_owner o ON o.binding=a.native_binding WHERE a.singleton=1')).values?.[0];
            if(active?.pool_id!==poolId)throw Error('DISPATCH_ACTIVE_BINDING_POOL_MISMATCH');
            await installDispatchQuota(this.ensureDb() as any,delivery,poolId,previouslySeen,witnessHash);
            await installDispatchDeliveryClock(this.ensureDb() as any,delivery,witnessHash,previouslySeen,clock);
        },true));
    }
    async prepareDispatchPrecharge(input:{checkoutId:string;transactionId:string;poolId:string;demandDigest:string;source:Record<string,unknown>;demands:DispatchDemand[]}):Promise<void>{
        await this.withWriteLock(()=>this.executeUnlocked([],()=>this.prepareDispatchPrechargeUnlocked(input),true));
    }
    private async prepareDispatchPrechargeUnlocked(input:{checkoutId:string;transactionId:string;poolId:string;demandDigest:string;source:Record<string,unknown>;demands:DispatchDemand[]}):Promise<void>{
            const active=(await this.ensureDb().query('SELECT a.pool_id FROM pos_dispatch_active_pool_v1 a JOIN master_v3_operational_owner o ON o.binding=a.native_binding WHERE a.singleton=1')).values?.[0];
            if(active?.pool_id!==input.poolId)throw Error('DISPATCH_ACTIVE_BINDING_POOL_MISMATCH');
            const uncertain=(await this.ensureDb().query("SELECT checkout_id FROM pos_dispatch_precharge_v1 WHERE pool_id=? AND phase='EFFECT_POSSIBLE' AND checkout_id<>? LIMIT 1",[input.poolId,input.checkoutId])).values?.[0];
            if(uncertain)throw Error('DISPATCH_PREVIOUS_PAYMENT_RECONCILIATION_REQUIRED');
            const cursor=(await this.ensureDb().query('SELECT last_sequence FROM pos_dispatch_capture_cursor_v1 WHERE pool_id=?',[input.poolId])).values?.[0];
            if(!cursor||!Number.isSafeInteger(Number(cursor.last_sequence))||Number(cursor.last_sequence)<0)throw Error('DISPATCH_NATIVE_CURSOR_REQUIRED');
            if(!Array.isArray(input.demands)||input.demands.length>200)throw Error('DISPATCH_DEMAND_INVALID');
            const pool=(await this.ensureDb().query('SELECT * FROM pos_dispatch_pool_v1 WHERE pool_id=?',[input.poolId])).values?.[0];
            const owner=(await this.ensureDb().query('SELECT native_binding FROM pos_dispatch_active_pool_v1 WHERE singleton=1')).values?.[0];
            if(input.source.v3Binding!==owner?.native_binding)throw Error('DISPATCH_CHECKOUT_NATIVE_OWNER_MISMATCH');
            const placeholders=input.demands.map(()=>'?').join(',');
            const quotas=(await this.ensureDb().query(`SELECT q.*,d.witness_hash FROM pos_dispatch_quota_v1 q JOIN pos_dispatch_quota_delivery_v1 d ON d.quota_id=q.id LEFT JOIN pos_dispatch_delivery_clock_v2 clk ON clk.quota_id=q.id WHERE q.pool_id=? AND q.id IN(${placeholders})`,[input.poolId,...input.demands.map(d=>d.quotaId)])).values||[];
            assertDispatchFinancedSource(input.source,input.demands,quotas,pool||{},input.checkoutId,input.transactionId,await this.readDispatchNoStockSourcesUnlocked(input.source.items as Record<string,any>[]));
            await prepareDispatchPrecharge(this.ensureDb() as any,input);
    }
    private async assertDispatchFiscalScopeUnlocked(poolId:string,scope:Record<string,unknown>):Promise<void>{
        const row=(await this.ensureDb().query('SELECT a.native_binding FROM pos_dispatch_active_pool_v1 a JOIN master_v3_operational_owner o ON o.binding=a.native_binding WHERE a.singleton=1 AND a.pool_id=?',[poolId])).values?.[0];
        if(!row)throw Error('DISPATCH_FISCAL_NATIVE_SCOPE_CONFLICT');const owner=JSON.parse(String(row.native_binding));
        const configs=(await this.ensureDb().query("SELECT data FROM documents WHERE collection_name='config' AND doc_id NOT IN('_db_initialized','config_metadata')")).values||[];
        const terminals=configs.flatMap(record=>(JSON.parse(String(record.data)).terminals||[]).filter((terminal:any)=>terminal.id===owner[1]&&terminal.config?.currentDeviceId===owner[2]));
        if(terminals.length!==1)throw Error('DISPATCH_FISCAL_NATIVE_SCOPE_CONFLICT');const binding=terminals[0].config.erpBinding;
        const expected={tenantId:owner[0],companyId:binding?.companyId,storeId:binding?.storeId,terminalId:owner[1],deviceId:owner[2]};
        if(binding?.tenantId!==owner[0]||Object.entries(expected).some(([key,value])=>!value||scope?.[key]!==value))throw Error('DISPATCH_FISCAL_NATIVE_SCOPE_CONFLICT');
        const policy=(await this.ensureDb().query('SELECT tenant_id,company_id,store_id FROM pos_dispatch_policy_scope_v2 WHERE pool_id=?',[poolId])).values?.[0];
        if(policy&&(policy.tenant_id!==expected.tenantId||policy.company_id!==expected.companyId||policy.store_id!==expected.storeId))throw Error('DISPATCH_FISCAL_NATIVE_SCOPE_CONFLICT');
    }
    /** Both identities are owned by this one writer transaction; no fiscal store transaction is nested. */
    async prepareDispatchFiscalCheckout(input:import('../DispatchFiscalPreparation').DispatchFiscalPreparation):Promise<import('../../fiscal/FiscalWorkflowV2Types').FiscalWorkflowCheckoutV2>{
        return this.withWriteLock(()=>this.withNativeTransaction(async()=>{
            const sql=this.ensureDb() as any;
            const fiscal=input.fiscal;
            const requestedScope=fiscal.kind==='ALLOCATION'?fiscal.authority.scope:JSON.parse(fiscal.scopeKey);await this.assertDispatchFiscalScopeUnlocked(input.poolId,requestedScope);
            const checkout=fiscal.kind==='ALLOCATION'
                ?await prepareAllocationCheckout(sql,fiscal.authority,input.cartIdentity,input.operationId,fiscal.context,true)
                :await reserveFiscalWorkflowCheckoutInTransaction(sql,fiscal.scopeKey,input.cartIdentity,undefined,input.operationId,fiscal.options);
            if(checkout.phase==='COMMITTED'||checkout.phase==='ACKNOWLEDGED')throw Error('DISPATCH_COMMITTED_CHECKOUT_RECOVERY_REQUIRED');
            const fiscalScope=checkout.permit?.scope||fiscal.kind==='ALLOCATION'&&fiscal.authority.scope;
            if(!fiscalScope)throw Error('DISPATCH_FISCAL_AUTHORITY_REQUIRED');
            await this.assertDispatchFiscalScopeUnlocked(input.poolId,fiscalScope as unknown as Record<string,unknown>);
            for(const demand of input.demands){
                const row=(await sql.query('SELECT authority_json FROM pos_dispatch_quota_v1 WHERE id=? AND pool_id=?',[demand.quotaId,input.poolId])).values?.[0];
                const quotaScope=row?JSON.parse(row.authority_json).scope:null;
                if(!quotaScope||['tenantId','companyId','storeId','terminalId','deviceId'].some(key=>quotaScope[key]!==fiscalScope[key as keyof typeof fiscalScope]))throw Error('DISPATCH_FISCAL_QUOTA_SCOPE_CONFLICT');
            }
            const source={...input.source,id:checkout.transactionId,fiscalWorkflowCheckoutId:checkout.checkoutId,
                companyDispatchSource:{...(input.source.companyDispatchSource as Record<string,unknown>),checkoutId:checkout.checkoutId}};
            await this.prepareDispatchPrechargeUnlocked({checkoutId:checkout.checkoutId,transactionId:checkout.transactionId,poolId:input.poolId,demandDigest:input.demandDigest,source,demands:input.demands});
            return checkout;
        }));
    }
    async markDispatchEffectPossible(checkoutId:string,effectDigest:string,payments:unknown[]):Promise<void>{
        await this.withWriteLock(()=>this.executeUnlocked([],async()=>{
            const active=(await this.ensureDb().query('SELECT p.checkout_id FROM pos_dispatch_precharge_v1 p JOIN pos_dispatch_active_pool_v1 a ON a.pool_id=p.pool_id JOIN master_v3_operational_owner o ON o.binding=a.native_binding WHERE p.checkout_id=? AND a.singleton=1',[checkoutId])).values?.[0];
            if(!active)throw Error('DISPATCH_ACTIVE_BINDING_POOL_MISMATCH');
            await markDispatchEffectPossible(this.ensureDb() as any,checkoutId,effectDigest,payments);
        },true));
    }
    async abandonDispatchPrecharge(checkoutId:string):Promise<void>{
        await this.withWriteLock(()=>this.executeUnlocked([],()=>abandonDispatchPrecharge(this.ensureDb() as any,checkoutId),true));
    }
    async commitFinancialTransaction(input: FinancialCommitInput): Promise<void> {
        recordCheckoutDiagnostic('CHECKOUT_COMMIT_NATIVE_PLAN_START');
        if(input.dispatchCommit)input=snapshotDispatchFinancialPlan(input);
        const dispatchIntent=input.dispatchCommit?await dispatchFinancialIntentDigest(input):null;
        recordCheckoutDiagnostic('CHECKOUT_COMMIT_NATIVE_DIGEST_DONE');
        let sealedDispatchEvent=false;let sealedDispatchSource:Record<string,unknown>|null=null;let dispatchReplayed=false;
        const assertDispatchOutbox=async()=>{if(!sealedDispatchEvent)return;for(const event of [input.outboxEvent,...(input.additionalOutboxEvents||[])]){const row=(await this.ensureDb().query('SELECT * FROM sync_outbox_v2 WHERE event_id=?',[event.eventId])).values?.[0];
            if(!row||row.event_type!==event.eventType||row.aggregate_type!==event.aggregateType||row.aggregate_id!==event.aggregateId||Number(row.schema_version)!==event.schemaVersion||row.created_at!==event.createdAt||canonicalDispatchJSON(JSON.parse(row.payload_json))!==canonicalDispatchJSON(event.payload))throw Error('DISPATCH_OUTBOX_EVENT_CONFLICT');
        }
          const rows=(await this.ensureDb().query("SELECT collection_name,data FROM documents WHERE collection_name IN('transactions','transactionHistory') AND doc_id=?",[input.dispatchCommit!.transactionId])).values||[];
          for(const collection of ['transactionHistory','transactions']){const row=rows.find((value:any)=>value.collection_name===collection);
            if(!row&&collection==='transactions'&&dispatchReplayed)continue;
            if(!row||financialIdentity(JSON.parse(row.data))!==financialIdentity(sealedDispatchSource as unknown as Transaction))throw Error('DISPATCH_RETAINED_SOURCE_REQUIRED');
          }
        };
        const now = new Date().toISOString();
        const statements: Array<{ statement: string; values: any[] }> = [];

        for (const mutation of input.documents) {
            const document = mutation.document;
            if (!document?.id || !mutation.collectionName) {
                throw new Error('Financial commit contains a document without collection or id.');
            }
            statements.push({
                statement: DOCUMENT_UPSERT_SQL,
                values: [
                    mutation.collectionName,
                    String(document.id),
                    JSON.stringify(document),
                    mutation.collectionName,
                    String(document.id),
                    mutation.collectionName,
                    now,
                ],
            });
        }

        recordCheckoutDiagnostic('CHECKOUT_COMMIT_NATIVE_DOCUMENT_JSON_DONE');
        const outboxEvents = [input.outboxEvent, ...(input.additionalOutboxEvents || [])];
        for (const event of outboxEvents) {
            statements.push({
                statement: `INSERT INTO sync_outbox_v2 (
                    event_id, event_type, aggregate_type, aggregate_id, schema_version,
                    payload_json, status, attempt_count, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)
                ON CONFLICT(event_id) DO NOTHING`,
                values: [
                    event.eventId,
                    event.eventType,
                    event.aggregateType,
                    event.aggregateId,
                    event.schemaVersion,
                    JSON.stringify(event.payload),
                    event.createdAt,
                    now,
                ],
            });
        }

        const event = input.outboxEvent;
        for (const intentId of input.paymentIntentIds || []) {
            statements.push({
                statement: `UPDATE payment_intents_v2
                    SET status = 'COMMITTED', transaction_id = ?, committed_at = ?, updated_at = ?, last_error = NULL
                    WHERE intent_id = ? AND status = 'AUTHORIZED'`,
                values: [event.aggregateId, now, now, intentId],
            });
        }

        recordCheckoutDiagnostic('CHECKOUT_COMMIT_NATIVE_OUTBOX_JSON_DONE');
        const needsFinancialPrecondition = input.documents.some(row => row.document.v3InventoryBaseline
          || row.requireAbsent || row.expectedDocument !== undefined || row.v3StockRequirements);
        await this.withWriteLock(async()=>{
          const legacyTxs=input.documents.filter(row=>row.collectionName==='transactions'&&(row.document as any)?.fiscalIssuance&&!(row.document as any).fiscalAllocationAuthorizationId).map(row=>row.document as any);
          recordCheckoutDiagnostic('CHECKOUT_COMMIT_NATIVE_LOCK_ACQUIRED');
          const fiscalStatements=(await Promise.all(legacyTxs.map(tx=>this.planLegacyFiscalCommit(tx)))).flat();
          await this.executeUnlocked([...statements,...fiscalStatements],async()=>{
          recordCheckoutDiagnostic('CHECKOUT_COMMIT_NATIVE_CHECKS_START');
          const guardedPool=(await this.ensureDb().query("SELECT p.pool_id,p.state FROM pos_dispatch_pool_v1 p JOIN pos_dispatch_active_pool_v1 a ON a.pool_id=p.pool_id JOIN master_v3_operational_owner o ON o.binding=a.native_binding WHERE a.singleton=1 AND p.state IN('WAREHOUSE_DISPATCH','FROZEN')")).values?.[0];
          if(guardedPool&&input.documents.some(d=>d.collectionName==='transactions')&&!input.dispatchCommit)throw Error('DISPATCH_CANONICAL_POOL_REQUIRES_ESCROW_COMMIT');
          const dispatchSources=input.documents.filter(d=>d.collectionName==='transactions'&&d.document.inventoryEffectsContract==='WAREHOUSE_RESERVATION_V1');
          if(dispatchSources.length||input.dispatchCommit){
            const commit=input.dispatchCommit;
            const source=dispatchSources[0];
            const history=input.documents.find(d=>d.collectionName==='transactionHistory'&&d.document.id===commit?.transactionId);
            const dispatchEvent=outboxEvents.find(e=>e.eventType==='SALE_POSTED'&&e.aggregateId===commit?.transactionId);
            if(!commit||dispatchSources.length!==1||source?.document.id!==commit.transactionId||!source.requireAbsent||!history?.requireAbsent||JSON.stringify(source.document)!==JSON.stringify(history.document)||JSON.stringify(dispatchEvent?.payload.transaction)!==JSON.stringify(source.document))throw Error('DISPATCH_ATOMIC_SOURCE_REQUIRED');
            if(new Set(outboxEvents.map(event=>event.eventId)).size!==outboxEvents.length)throw Error('DISPATCH_OUTBOX_EVENT_CONFLICT');
            const existingEvents=[];
            for(const event of outboxEvents){const row=(await this.ensureDb().query('SELECT event_id FROM sync_outbox_v2 WHERE event_id=?',[event.eventId])).values?.[0];if(row)existingEvents.push(row);}
            const priorCapture=(await this.ensureDb().query('SELECT checkout_id FROM pos_dispatch_native_capture_v1 WHERE checkout_id=? AND transaction_id=? AND event_id=?',[commit.checkoutId,commit.transactionId,dispatchEvent!.eventId])).values?.[0];
            if(existingEvents.length&&!priorCapture)throw Error('DISPATCH_OUTBOX_EVENT_CONFLICT');
            const clock=await readDispatchEffectClock(this.ensureDb() as any,commit.checkoutId);if(canonicalDispatchJSON(clock||undefined)!==canonicalDispatchJSON(dispatchEvent!.payload.dispatchEffectClock))throw Error('DISPATCH_EFFECT_CLOCK_SOURCE_CHANGED');
            await commitDispatchPrecharge(this.ensureDb() as any,commit.checkoutId,commit.transactionId,dispatchEvent!.eventId,source.document);
            const captured=await sealDispatchNativeCapture(this.ensureDb() as any,commit.checkoutId,commit.transactionId,dispatchEvent!.eventId,source.document,dispatchIntent!);
            for(const mutation of input.documents)if(['transactions','transactionHistory'].includes(mutation.collectionName)&&mutation.document.id===commit.transactionId)mutation.document=captured as {id:string};
            dispatchEvent!.payload.transaction=captured;
            // These slots were built from the original draft. Serialize the sealed
            // source only after native sequence allocation, inside this same TX.
            for(let index=0;index<input.documents.length;index++)statements[index].values[2]=JSON.stringify(input.documents[index].document);
            for(let index=0;index<outboxEvents.length;index++)statements[input.documents.length+index].values[5]=JSON.stringify(outboxEvents[index].payload);
            sealedDispatchEvent=true;sealedDispatchSource=captured;dispatchReplayed=Boolean(priorCapture);
            if(priorCapture)return false as const; // Exact replay: never reapply ancillary financial mutations.

          }
          const trackedSources=input.documents.filter(d=>d.collectionName==='transactions'&&d.document.id!==sealedDispatchSource?.id&&d.document.items?.some((line:any)=>line.v3SaleAuthority&&line.trackingData?.length));
          const trackingCommits=input.trackingCommits||[];
          if(trackedSources.length!==trackingCommits.length||new Set(trackingCommits.map(c=>c.transactionId)).size!==trackingCommits.length||new Set(trackingCommits.map(c=>c.checkoutId)).size!==trackingCommits.length||trackedSources.some(d=>trackingCommits.filter(c=>c.transactionId===d.document.id).length!==1))throw Error('TRACKING_ATOMIC_SOURCE_REQUIRED');
          for(const tracking of input.trackingCommits||[]){
            const source=input.documents.find(d=>d.collectionName==='transactions'&&d.document.id===tracking.transactionId);
            const event=outboxEvents.find(e=>e.eventType==='SALE_POSTED'&&e.aggregateId===tracking.transactionId);
            const history=input.documents.find(d=>d.collectionName==='transactionHistory'&&d.document.id===tracking.transactionId);
            const selections=source?.document.items?.flatMap((line:any)=>line.trackingData||[])||[];
            if(!source||!event||!history||JSON.stringify(history.document.items?.flatMap((line:any)=>line.trackingData||[])||[])!==JSON.stringify(tracking.selections)||JSON.stringify(selections)!==JSON.stringify(tracking.selections)||JSON.stringify(event.payload.transaction?.items?.flatMap((line:any)=>line.trackingData||[])||[])!==JSON.stringify(tracking.selections))throw Error('TRACKING_ATOMIC_SOURCE_REQUIRED');
            const effectRows=(await this.ensureDb().query('SELECT effect_at_ms FROM pos_tracking_checkout_v1 WHERE checkout_id=?',[tracking.checkoutId])).values||[];
            if(!Number.isFinite(Date.parse(source.document.trackingEffectAt))||effectRows.some((row:any)=>row.effect_at_ms!==Date.parse(source.document.trackingEffectAt)))throw Error('TRACKING_EFFECT_TIME_REQUIRED');
            await assertTrackingOperationCommit(this.ensureDb() as any,tracking.checkoutId,source.document as Transaction);
            await consumeTrackingCheckout(this.ensureDb() as any,tracking.checkoutId,tracking.transactionId,tracking.selections);
          }
          if(input.documents.some(d=>d.collectionName==='transactions'&&d.document.id!==sealedDispatchSource?.id&&d.document.items?.some((line:any)=>line.v3SaleAuthority&&line.trackingData?.length))&&!input.trackingCommits?.length)throw Error('TRACKING_ATOMIC_SOURCE_REQUIRED');
          for(const proof of input.fiscalAllocationPreconditions||[]){
            if(!['config','fiscalAllocations','fiscalRanges','localFiscalBuffer'].includes(proof.collection))throw Error('OFFLINE_FISCAL_COMMIT_PROOF_INVALID');
            const actual=(await this.ensureDb().query('SELECT data FROM documents WHERE collection_name=? AND doc_id=?',[proof.collection,proof.id])).values?.[0]?.data||null;
            if(actual!==proof.expected)throw Error('OFFLINE_FISCAL_COMMIT_AUTHORITY_CHANGED');
          }
          if(input.fiscalWorkflowCommits?.some(c=>c.birth?.schemaVersion===3)&&!input.fiscalAllocationPreconditions?.length)throw Error('OFFLINE_FISCAL_COMMIT_PROOF_REQUIRED');
          const verifiedFiscalReturnSource=await consumeNativeFiscalReturn(this.ensureDb() as any,input);
          if(needsFinancialPrecondition)await this.assertV3FinancialBaseline(input.documents,verifiedFiscalReturnSource);
          const births=outboxEvents.filter(e=>e.eventType==='SALE_POSTED'&&e.payload.fiscalWorkflowBirth);
          if(births.some(e=>!input.fiscalWorkflowCommits?.some(c=>c.transactionId===e.aggregateId&&JSON.stringify(c.birth)===JSON.stringify(e.payload.fiscalWorkflowBirth))))throw Error('FISCAL_WORKFLOW_ATOMIC_BIRTH_REQUIRED');
          for(const commit of input.fiscalWorkflowCommits||[]){
            const source=input.documents.find(d=>d.collectionName==='transactions'&&d.document.id===commit.transactionId);
            const history=input.documents.find(d=>d.collectionName==='transactionHistory'&&d.document.id===commit.transactionId);
            if(!source?.requireAbsent||!history?.requireAbsent)throw Error('FISCAL_WORKFLOW_NEW_SOURCE_REQUIRED');
            if((source.document as any).fiscalSaleContext){
              const context=(source.document as any).fiscalSaleContext;
              const settlement=input.documents.find(d=>d.collectionName==='v3TicketSettlements'&&d.document.id===context.accountId);
              if(!settlement?.requireAbsent||settlement.document.transactionId!==commit.transactionId||!settlement.v3ExpectedRetainedDocument)throw Error('OFFLINE_FISCAL_TABLE_ATOMIC_SETTLEMENT_REQUIRED');
              const retained=settlement.v3ExpectedRetainedDocument;
              await assertTableFiscalSaleContext(source.document as any,{collection:retained.collection,id:retained.id,expected:retained.expected});
            }
            if(commit.birth?.schemaVersion===3){
              if(input.fiscalWorkflowCommits?.length!==1||new Set(input.documents.map(d=>JSON.stringify([d.collectionName,d.document.id]))).size!==input.documents.length||JSON.stringify(source.document)!==JSON.stringify(history.document))throw Error('OFFLINE_FISCAL_ATOMIC_SOURCE_REQUIRED');
              const tx=source.document as unknown as import('../../../types').Transaction;
              if(tx.documentType!=='REFUND'){
                const rows=await this.ensureDb().query(`SELECT
                  (SELECT data FROM documents WHERE collection_name='internalSequences' AND doc_id=?) AS series_data,
                  (SELECT data FROM documents WHERE collection_name='globalSequenceCounter' AND doc_id='value') AS counter_data`,[tx.seriesId]);
                const seriesRaw=rows.values?.[0]?.series_data ?? undefined;
                const counterRaw=rows.values?.[0]?.counter_data ?? undefined;
                const numbers=planFinancialNumbers({seriesId:tx.seriesId,documentType:'TICKET',global:true},seriesRaw?JSON.parse(seriesRaw):undefined,counterRaw?JSON.parse(counterRaw):undefined);
                const seriesMutation=input.documents.filter(d=>d.collectionName==='internalSequences'),counterMutation=input.documents.filter(d=>d.collectionName==='globalSequenceCounter');
                if(!tx.seriesId||seriesMutation.length!==1||counterMutation.length!==1||JSON.stringify([tx.displayId,tx.seriesNumber,tx.globalSequence])!==JSON.stringify([numbers.result.displayId,numbers.result.seriesNumber,numbers.result.globalSequence])||JSON.stringify(seriesMutation[0].document)!==JSON.stringify(numbers.series)||seriesMutation[0].expectedDocument!==seriesRaw||JSON.stringify(counterMutation[0].document)!==JSON.stringify(numbers.counter)||(counterRaw?counterMutation[0].expectedDocument!==counterRaw:counterMutation[0].requireAbsent!==true))throw Error('OFFLINE_FISCAL_NUMBER_PLAN_CHANGED');
              }
            }
            await consumeFiscalWorkflowBirth(this.ensureDb() as any,commit,source.document as any,outboxEvents.find(e=>['SALE_POSTED','SALES_CREDIT_NOTE_POSTED'].includes(e.eventType)&&e.aggregateId===commit.transactionId)?.eventId);
          }
          recordCheckoutDiagnostic('CHECKOUT_COMMIT_NATIVE_CHECKS_DONE');
        },Boolean(input.fiscalAllocationPreconditions?.length||input.trackingCommits?.length||input.dispatchCommit),assertDispatchOutbox);
          recordCheckoutDiagnostic('CHECKOUT_COMMIT_NATIVE_INSERTS_COMMITTED');
          for(const tx of legacyTxs)clearDeferredFiscalReservation(String(tx.fiscalIssuance?.ncf||''));
        });
    }

    async getMasterNumberRanges(): Promise<MasterNumberRangeRecord[]> {
        return this.withWriteLock(async()=>{
        const result = await this.ensureDb().query(`SELECT
            range_id, entity_type, prefix, start_number, end_number, next_number,
            last_issued_number, padding, status, updated_at, last_reported_number,
            progress_pending, blocked_reason, terminal_id
            FROM master_number_ranges ORDER BY entity_type, start_number, range_id`);
        return (Array.isArray(result?.values) ? result.values : []).map((row: any) => ({
            id: String(row.range_id),
            entityType: row.entity_type,
            prefix: String(row.prefix),
            startNumber: Number(row.start_number),
            endNumber: Number(row.end_number),
            nextNumber: Number(row.next_number),
            lastIssuedNumber: row.last_issued_number == null ? null : Number(row.last_issued_number),
            padding: Number(row.padding),
            status: String(row.status),
            updatedAt: String(row.updated_at),
            lastReportedNumber: row.last_reported_number == null ? null : Number(row.last_reported_number),
            progressPending: Number(row.progress_pending) === 1,
            blockedReason: row.blocked_reason == null ? null : String(row.blocked_reason),
            terminalId: row.terminal_id == null ? null : String(row.terminal_id),
        }));

        });
    }

    async upsertMasterNumberRanges(ranges: MasterNumberRangeRecord[]): Promise<void> {
        if (!ranges.length) return;
        await this.executeSetOrRun(ranges.map(range => ({
            statement: `INSERT INTO master_number_ranges (
                range_id, entity_type, prefix, start_number, end_number, next_number,
                last_issued_number, padding, status, updated_at, last_reported_number,
                progress_pending, blocked_reason, terminal_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(range_id) DO UPDATE SET
                entity_type = excluded.entity_type,
                prefix = excluded.prefix,
                start_number = excluded.start_number,
                end_number = excluded.end_number,
                next_number = MAX(master_number_ranges.next_number, excluded.next_number),
                last_issued_number = MAX(
                    COALESCE(master_number_ranges.last_issued_number, excluded.start_number - 1),
                    COALESCE(excluded.last_issued_number, excluded.start_number - 1)
                ),
                padding = excluded.padding,
                terminal_id = excluded.terminal_id,
                status = CASE
                    WHEN master_number_ranges.status = 'REVOKED' THEN 'REVOKED'
                    WHEN master_number_ranges.status = 'BLOCKED'
                         AND datetime(excluded.updated_at) <= datetime(master_number_ranges.updated_at)
                    THEN 'BLOCKED'
                    WHEN MAX(master_number_ranges.next_number, excluded.next_number) > excluded.end_number
                         AND excluded.status = 'ACTIVE'
                    THEN 'EXHAUSTED'
                    ELSE excluded.status
                END,
                updated_at = CASE WHEN datetime(excluded.updated_at) > datetime(master_number_ranges.updated_at)
                    THEN excluded.updated_at ELSE master_number_ranges.updated_at END,
                last_reported_number = MAX(
                    COALESCE(master_number_ranges.last_reported_number, excluded.start_number - 1),
                    COALESCE(excluded.last_reported_number, excluded.start_number - 1)
                ),
                progress_pending = CASE
                    WHEN master_number_ranges.progress_pending = 1 THEN 1
                    ELSE excluded.progress_pending
                END,
                blocked_reason = CASE
                    WHEN master_number_ranges.status = 'BLOCKED'
                         AND datetime(excluded.updated_at) <= datetime(master_number_ranges.updated_at)
                    THEN master_number_ranges.blocked_reason
                    ELSE excluded.blocked_reason
                END`,
            values: [
                range.id, range.entityType, range.prefix, range.startNumber, range.endNumber,
                range.nextNumber, range.lastIssuedNumber, range.padding, range.status, range.updatedAt,
                range.lastReportedNumber, range.progressPending ? 1 : 0, range.blockedReason ?? null,
                range.terminalId ?? null,
            ],
        })), 'masterNumberRanges');
    }

    async commitNumberedMasterCreation(input: NumberedMasterCommitInput): Promise<NumberedMasterCommitResult> {
        return this.withWriteLock(async () => {
        const db = this.ensureDb();
        await db.execute('BEGIN IMMEDIATE TRANSACTION;', false);
        try {
            const existing = await this.getDocumentUnlocked<any>(input.collectionName, input.document.id);
            if (existing) {
                await db.execute('COMMIT;', false);
                return {
                    document: existing,
                    range: null,
                    issuedNumber: Number.isSafeInteger(existing.master_number_value) ? existing.master_number_value : null,
                    code: String(existing.external_code || existing.customer_code || existing.supplier_code || existing.sku || ''),
                };
            }
            await db.run(`UPDATE master_number_ranges
                SET status = 'EXHAUSTED'
                WHERE entity_type = ? AND status = 'ACTIVE' AND next_number > end_number`, [input.entityType], false);
            const selection = await db.query(`SELECT * FROM master_number_ranges
                WHERE entity_type = ? AND terminal_id = ? AND status = 'ACTIVE' AND next_number <= end_number
                ORDER BY start_number, range_id LIMIT 1`, [input.entityType, input.sourceTerminalId]);
            const row = Array.isArray(selection?.values) ? selection.values[0] : null;
            if (!row) throw new Error('La terminal agotó el rango asignado. Conéctala y solicita un nuevo rango.');
            const range: MasterNumberRangeRecord = {
                id: String(row.range_id), entityType: row.entity_type, prefix: String(row.prefix),
                startNumber: Number(row.start_number), endNumber: Number(row.end_number),
                nextNumber: Number(row.next_number),
                lastIssuedNumber: row.last_issued_number == null ? null : Number(row.last_issued_number),
                padding: Number(row.padding), status: String(row.status), updatedAt: String(row.updated_at),
                lastReportedNumber: row.last_reported_number == null ? null : Number(row.last_reported_number),
                progressPending: Number(row.progress_pending) === 1,
                blockedReason: row.blocked_reason == null ? null : String(row.blocked_reason),
                terminalId: row.terminal_id == null ? null : String(row.terminal_id),
            };
            const issuedNumber = range.nextNumber;
            const document = applyMasterNumberToDocument(
                input.entityType, input.document, range, issuedNumber, input.sourceTerminalId,
            );
            const nextNumber = issuedNumber + 1;
            await db.run(`UPDATE master_number_ranges SET
                next_number = ?, last_issued_number = ?, progress_pending = 1,
                status = CASE WHEN ? > end_number THEN 'EXHAUSTED' ELSE status END
                WHERE range_id = ?`, [nextNumber, issuedNumber, nextNumber, range.id], false);
            const now = new Date().toISOString();
            await db.run(DOCUMENT_UPSERT_SQL.trim(), [
                input.collectionName, input.document.id, JSON.stringify(document),
                input.collectionName, input.document.id, input.collectionName, now,
            ], false);
            if (input.entityType === 'CUSTOMER') {
                const mutation = buildNumberedCustomerMutation(document, input.localTerminalId || input.sourceTerminalId, now);
                await db.run(DOCUMENT_UPSERT_SQL.trim(), [
                    'customerMutations', mutation.id, JSON.stringify(mutation),
                    'customerMutations', mutation.id, 'customerMutations', now,
                ], false);
            }
            await db.execute('COMMIT;', false);
            return {
                document,
                range: { ...range, nextNumber, lastIssuedNumber: issuedNumber,
                    status: nextNumber > range.endNumber ? 'EXHAUSTED' : range.status, progressPending: true },
                issuedNumber,
                code: String(document.external_code),
            };
        } catch (error) {
            await this.rollbackTransaction(db);
            throw error;
        }
        });
    }

    async markMasterNumberRangeProgressReported(rangeId: string, lastIssuedNumber: number): Promise<void> {
        await this.withWriteLock(() => this.ensureDb().run(`UPDATE master_number_ranges SET
            last_reported_number = MAX(COALESCE(last_reported_number, start_number - 1), ?),
            progress_pending = CASE WHEN COALESCE(last_issued_number, start_number - 1)
                > MAX(COALESCE(last_reported_number, start_number - 1), ?) THEN 1 ELSE 0 END
            WHERE range_id = ?`, [lastIssuedNumber, lastIssuedNumber, rangeId]));
    }

    async blockMasterNumberRange(rangeId: string, reason: string): Promise<void> {
        await this.withWriteLock(() => this.ensureDb().run(
            `UPDATE master_number_ranges SET status = 'BLOCKED', blocked_reason = ? WHERE range_id = ?`,
            [reason, rangeId],
        ));
    }

    async getStats(): Promise<{ type: string; size: number; tables: number }> {
        return this.withWriteLock(async()=>{
        const db = this.ensureDb();
        const tablesResult = await db.query(
            "SELECT count(*) as count FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        );
        const pageCountResult = await db.query('PRAGMA page_count;');
        const pageSizeResult = await db.query('PRAGMA page_size;');

        const tables = this.readNumericResult(tablesResult?.values, 'count');
        const pageCount = this.readNumericResult(pageCountResult?.values, 'page_count');
        const pageSize = this.readNumericResult(pageSizeResult?.values, 'page_size');

        return {
            type: 'Capacitor SQLite (Android Native)',
            size: pageCount * pageSize,
            tables
        };

        });
    }

    private ensureDb(): SQLiteDBConnectionInstance {
        if(this.financialConnectionError) throw this.financialConnectionError;
        if (!this.db) {
            throw new Error('Capacitor SQLite database not initialized');
        }
        return this.db;
    }

    /** Existing operational port retains the new-posting guard until the independent native proof gate. */
    articleFormatSQL(): FormatSQL { return this.createArticleFormatSQL(false); }

    /** Internal typed V3 bridge. Presence is storage support, never integral or network admission readiness. */
    articleFormatFinancialSQL(): FormatSQL { return this.createArticleFormatSQL(true); }

    /** Commercial policy cache on the existing shared SQL lock; no financial-format admission. */
    inventoryPresentationsSQL():import('../../inventoryPresentations/store').PresentationSQL {
        const port=this.createArticleFormatSQL(false);
        return {executeSchema:port.executeSchema,query:port.query,executeAtomic:port.executeAtomic,runExclusive:work=>port.runExclusive!(work),
            runTransaction:work=>this.withWriteLock(()=>this.withNativeTransaction(()=>work({
                executeSchema:async()=>{throw Error('INVENTORY_PRESENTATION_SCHEMA_INSIDE_TRANSACTION');},
                query:async<T>(sql:string,values:(string|number|null)[])=>(await this.ensureDb().query(sql,values)).values as T[] || [],
                executeAtomic:statements=>this.executeArticleFormatOwned(statements),
            }))),
        };
    }

    private createArticleFormatSQL(financial: boolean): FormatSQL {
        const direct: FormatSQL = {
            storageLayout: 'DOCUMENTS',
            financialPostingReadiness: financial ? 'NATIVE_V3_TRANSACTION' : 'NATIVE_UNPROVEN',
            executeSchema: async sql => {
                await this.ensureDb().execute('PRAGMA foreign_keys = ON;', false);
                await this.ensureDb().execute(sql);
            },
            executeAtomic: statements => this.executeUnlocked(statements.map(s => ({statement:s.statement,values:s.values || []})),
                undefined, false, undefined, 'articleFormats'),
            query: async <T>(sql:string,values:(string|number|null)[]) => (await this.ensureDb().query(sql,values)).values as T[] || [],
        };
        const port: FormatSQL = {
            ...direct,
            executeSchema: sql => this.withWriteLock(() => direct.executeSchema(sql)),
            executeAtomic: statements => this.withWriteLock(() => direct.executeAtomic(statements)),
            query: (sql,values) => this.withWriteLock(() => direct.query(sql,values)),
            runExclusive: work => this.withWriteLock(() => work(direct)),
        };
        port.runFinancial = work => this.withWriteLock(() => this.withNativeTransaction(async () => {
            const scoped:FormatSQL={...direct,
                executeSchema:async()=>{throw Error('POS_FORMAT_SCHEMA_INSIDE_FINANCIAL_TRANSACTION');},
                executeAtomic:statements=>this.executeArticleFormatOwned(statements),
                assertFinancialDocuments:documents=>this.assertV3FinancialBaseline(documents),
            };
            return work(scoped);
        }));
        return port;
    }

    /** Only the two authorized pool-index statements need native execute DDL on this owned transaction. */
    private async executeArticleFormatOwned(statements:FormatStatement[]):Promise<void> {
        const db=this.ensureDb();
        for(const entry of statements){
            if(isInventoryPoolDDL(entry))await db.execute(entry.statement,false);
            else await db.run(entry.statement,entry.values || [],false);
        }
    }

    /** Android's tracked beginTransaction uses SQLiteDatabase.beginTransaction (EXCLUSIVE), before any read. */
    private async withNativeTransaction<T>(work:()=>Promise<T>):Promise<T> {
        const db=this.ensureDb();
        let commitAttempted=false;
        try {
            await db.beginTransaction();
            const result=await work();
            commitAttempted=true;
            await db.commitTransaction();
            return result;
        } catch(error) {
            // A native response can be lost after BEGIN or COMMIT. Inspect the tracked transaction, never compensate.
            let active:boolean;
            try {
                active=Boolean((await db.isTransactionActive()).result);
                if(active) await db.rollbackTransaction();
            } catch(rollbackError) {
                this.financialConnectionError=new Error('NATIVE_FINANCIAL_CONNECTION_UNCERTAIN',{cause:{error,rollbackError}});
                throw this.financialConnectionError;
            }
            if(commitAttempted&&!active) throw new Error('NATIVE_FINANCIAL_COMMIT_UNCERTAIN',{cause:error});
            throw error;
        }
    }

    async reserveFinancialNumbers(input:FinancialNumberReservation):Promise<FinancialNumberResult> {
        // Capture caller-owned evidence before entering the asynchronous native queue.
        input={...input,...(input.fiscal?{fiscal:{...input.fiscal}}:{}),...(input.fiscalIssuance?{fiscalIssuance:JSON.parse(JSON.stringify(input.fiscalIssuance))}:{})};
        return this.withWriteLock(()=>this.withNativeTransaction(async()=>{
            const db=this.ensureDb();
            const read=async(collection:string,id:string)=>{
                const rows=await db.query('SELECT data FROM documents WHERE collection_name=? AND doc_id=?',[collection,id]);
                return rows.values?.[0]?.data ? JSON.parse(String(rows.values[0].data)) : undefined;
            };
            const retryId=input.retryKey;
            if(retryId && (!/^[a-f0-9]{64}:(fiscal|series)$/.test(retryId) || input.global)) throw Error('REFUND_RESERVATION_ID_INVALID');
            const retryIdentity=JSON.stringify([input.seriesId || null,input.documentType || null,input.fiscal?.terminalId || null,input.fiscal?.type || null,input.retryFingerprint || null]);
            if(retryId){
                const saved=await read('refundNumberReservations',retryId);
                if(saved){
                    if(saved.identity!==retryIdentity) throw Error('Hay una devolución pendiente de esta factura. Reintenta con los mismos artículos, cantidades, motivo y forma de pago. [REFUND_RESERVATION_ID_MISMATCH]');
                    return saved.result;
                }
            }
            let fiscalBuffer:any;
            let fiscalReceipt:Awaited<ReturnType<typeof planNativeFiscalReceipt>>;
            if(input.fiscal){
                const f=input.fiscal;
                const expected=[['config',f.expectedConfig],['localFiscalBuffer',f.expectedBuffer],['fiscalAllocations',f.expectedAllocation],['fiscalRanges',f.expectedRange]];
                const actual:any[]=[];
                for(const [collection,raw] of expected){
                    const document=JSON.parse(raw);
                    const rows=await db.query('SELECT data FROM documents WHERE collection_name=? AND doc_id=?',[collection,document.id]);
                    if(rows.values?.[0]?.data!==raw) throw new Error('NATIVE_FISCAL_AUTHORITY_CONFLICT');
                    actual.push(document);
                }
                fiscalBuffer=validateFiscalBufferReservation({business:actual[0],buffer:actual[1],allocation:actual[2],range:actual[3],terminalId:f.terminalId,type:f.type,ncf:f.ncf});
                fiscalReceipt=await planNativeFiscalReceipt(async<T>(sql:string,values:(string|number|null)[])=>(await db.query(sql,values)).values as T[] || [],actual[0],actual[1],f.ncf,{requireIssuer:f.type.startsWith('E')});
            }
            const plan=planFinancialNumbers(input,input.seriesId ? await read('internalSequences',input.seriesId) : undefined,
                input.global ? await read('globalSequenceCounter','value') : undefined);
            const now=new Date().toISOString();
            if(fiscalReceipt){
                await db.run('INSERT INTO article_format_wire_write_scope VALUES(1)',[],false);
                await db.run(fiscalReceipt.statement.statement,fiscalReceipt.statement.values || [],false);
            }
            for(const [collection,document] of [['internalSequences',plan.series],['globalSequenceCounter',plan.counter],['localFiscalBuffer',fiscalBuffer]] as const){
                if(document) await db.run(DOCUMENT_UPSERT_SQL,[collection,document.id,JSON.stringify(document),collection,document.id,collection,now],false);
            }
            if(fiscalReceipt)await db.run('DELETE FROM article_format_wire_write_scope WHERE id=1',[],false);
            const result={...plan.result,...(input.fiscal ? {ncf:input.fiscal.ncf,fiscalIssuance:input.fiscalIssuance} : {}),...(retryId ? {reservedAt:now} : {})};
            if(retryId){
                const receipt={id:retryId,identity:retryIdentity,result};
                await db.run(DOCUMENT_UPSERT_SQL,['refundNumberReservations',retryId,JSON.stringify(receipt),'refundNumberReservations',retryId,'refundNumberReservations',now],false);
            }
            return result;
        }));
    }

    /** Efectos fiscales legacy (B/E sin asignación V2) dentro de la MISMA transacción que
     *  la venta. La reserva ya no escribe el recibo: si la venta falla no se quema el NCF,
     *  y la siguiente venta usa el mismo número (sin saltos). */
    private async planLegacyFiscalCommit(tx:any):Promise<Array<{statement:string;values:any[]}>> {
        const issuance=tx?.fiscalIssuance;
        if(!issuance||issuance.schemaVersion!==1||issuance.source!=='POS_FISCAL_RESERVATION_V1'||tx?.fiscalAllocationAuthorizationId)return [];
        const db=this.ensureDb();
        const read=async(collection:string,id:string)=>{const rows=await db.query('SELECT data FROM documents WHERE collection_name=? AND doc_id=?',[collection,id]);return rows.values?.[0]?.data?JSON.parse(String(rows.values[0].data)):undefined;};
        const ncf=String(issuance.ncf||'');
        // El recibo está indexado por NCF: es la comprobación barata y suficiente para
        // detectar un NCF ya comprometido (incluida una segunda venta con el marcador consumido).
        const receiptRows=(await db.query("SELECT data FROM documents WHERE collection_name='nativeFiscalReservations' AND json_extract(data,'$.ncf')=? LIMIT 1",[ncf])).values||[];
        const existingReceipt=receiptRows[0]?JSON.parse(String(receiptRows[0].data)):null;
        if(existingReceipt?.transactionId){
            if(String(existingReceipt.transactionId)===String(tx.id))return [];
            throw new Error('NATIVE_FISCAL_NUMBER_ALREADY_ISSUED');
        }
        // Solo las reservas diferidas de esta sesión liquidan efectos fiscales al commit.
        if(!isDeferredFiscalReservation(ncf))return [];
        // Ya es una reserva diferida: la transacción es la autoridad (replay idempotente o rechazo).
        const issued=(await db.query("SELECT doc_id FROM documents WHERE collection_name IN('transactions','transactionHistory') AND json_extract(data,'$.ncf')=? LIMIT 1",[ncf])).values?.[0];
        if(issued){if(String(issued.doc_id)===String(tx.id))return [];throw new Error('NATIVE_FISCAL_NUMBER_ALREADY_ISSUED');}
        const config=await read('config','current'),allocation=await read('fiscalAllocations',issuance.fiscalAllocationId),range=await read('fiscalRanges',issuance.fiscalRangeId);
        if(!config||!allocation||!range||allocation.fiscalRangeId!==range.id||allocation.ncfType!==issuance.ncfType||range.type!==issuance.ncfType||allocation.fiscalRangeId!==issuance.fiscalRangeId)throw new Error('NATIVE_FISCAL_AUTHORITY_CONFLICT');
        const sequence=Number(issuance.sequence);
        if(!Number.isSafeInteger(sequence)||sequence<allocation.reservedStart||sequence>allocation.reservedEnd)throw new Error('NATIVE_FISCAL_AUTHORITY_CONFLICT');
        const bufferRows=(await db.query("SELECT doc_id,data FROM documents WHERE collection_name='localFiscalBuffer' AND json_extract(data,'$.allocationId')=? AND json_extract(data,'$.type')=?",[issuance.fiscalAllocationId,issuance.ncfType])).values||[];
        const bufferDoc=bufferRows[0]?JSON.parse(String(bufferRows[0].data)):null;
        // La autoridad fiscal puede ser el erpTerminalId, no el id local de la caja.
        const authorityId=String(allocation.terminalId||tx.terminalId);
        const nextNumber=Math.max(Number(allocation.nextNumber)||0,sequence+1);
        // Un buffer atrasado o ajeno no es autoridad: se ignora y manda el puntero del ERP.
        const bufferUsable=isDeferredFiscalBufferUsable(bufferDoc,allocation,range,authorityId,issuance.ncfType)&&bufferDoc.currentNumber===sequence;
        const currentPointer=bufferUsable?Number(bufferDoc.currentNumber):(Number(allocation.nextNumber)||allocation.reservedStart);
        const alreadyAdvanced=currentPointer>sequence;
        if(existingReceipt){
            // Recibo preexistente sin venta (reserva previa o número quemado): no se inserta otro.
            // Si el buffer ya avanzó, no hay nada que hacer; si no, se avanza sin tocar el recibo.
            if(alreadyAdvanced)return [];
            const advancedBuffer={...(bufferUsable?bufferDoc:{id:String(issuance.ncfType),type:issuance.ncfType,prefix:issuance.prefix,startNumber:sequence,endNumber:sequence,expiryDate:range.expiryDate||'',terminalId:authorityId,fiscalRangeId:range.id,allocationId:allocation.id}),currentNumber:sequence+1};
            const advancedAllocation={...allocation,nextNumber,status:nextNumber>allocation.reservedEnd?'EXHAUSTED':allocation.status};
            const now=new Date().toISOString();
            return [
                {statement:DOCUMENT_UPSERT_SQL,values:['localFiscalBuffer',advancedBuffer.id,JSON.stringify(advancedBuffer),'localFiscalBuffer',advancedBuffer.id,'localFiscalBuffer',now]},
                {statement:DOCUMENT_UPSERT_SQL,values:['fiscalAllocations',advancedAllocation.id,JSON.stringify(advancedAllocation),'fiscalAllocations',advancedAllocation.id,'fiscalAllocations',now]},
            ];
        }
        if(!bufferUsable&&sequence!==allocation.nextNumber)throw new Error('NATIVE_FISCAL_AUTHORITY_CONFLICT');
        const buffer:any=bufferUsable?bufferDoc:{id:String(issuance.ncfType),type:issuance.ncfType,prefix:issuance.prefix,currentNumber:sequence,startNumber:sequence,endNumber:sequence,expiryDate:range.expiryDate||'',terminalId:authorityId,fiscalRangeId:range.id,allocationId:allocation.id};
        const allocationForValidation={...allocation,nextNumber:Math.max(nextNumber,sequence+1)};
        const nextBuffer=validateFiscalBufferReservation({business:config,buffer,allocation:allocationForValidation,range,terminalId:buffer.terminalId,type:issuance.ncfType,ncf});
        const receipt=await planNativeFiscalReceipt(async<T>(sql:string,values:(string|number|null)[])=>(await db.query(sql,values)).values as T[] || [],config,buffer,ncf,{requireIssuer:String(issuance.ncfType).startsWith('E'),transactionId:String(tx.id),occurredAt:tx.date});
        const nextAllocation={...allocation,nextNumber,status:nextNumber>allocation.reservedEnd?'EXHAUSTED':allocation.status};
        const now=new Date().toISOString();
        return [
            {statement:'INSERT INTO article_format_wire_write_scope VALUES(1)',values:[]},
            {statement:receipt.statement.statement,values:receipt.statement.values||[]},
            {statement:'DELETE FROM article_format_wire_write_scope WHERE id=1',values:[]},
            {statement:DOCUMENT_UPSERT_SQL,values:['localFiscalBuffer',nextBuffer.id,JSON.stringify(nextBuffer),'localFiscalBuffer',nextBuffer.id,'localFiscalBuffer',now]},
            {statement:DOCUMENT_UPSERT_SQL,values:['fiscalAllocations',nextAllocation.id,JSON.stringify(nextAllocation),'fiscalAllocations',nextAllocation.id,'fiscalAllocations',now]},
        ];
    }

    private async initSchema(): Promise<void> {
        const db = this.ensureDb();
        await db.execute('PRAGMA foreign_keys = ON;', false);
        // Bounded wait for a locked database: SQLITE_BUSY is recoverable, an infinite wait is not.
        await db.query('PRAGMA busy_timeout = 5000;');
        await db.execute(`
            ${FISCAL_WORKFLOW_V2_SCHEMA}
            ${FISCAL_RETURN_SCHEMA}
            ${FISCAL_CREDIT_APPLICATION_SCHEMA}
            CREATE TABLE IF NOT EXISTS documents (
                collection_name TEXT NOT NULL,
                doc_id TEXT NOT NULL,
                data TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                updatedAt TEXT NOT NULL,
                PRIMARY KEY (collection_name, doc_id)
            );
            CREATE TRIGGER IF NOT EXISTS preserve_refund_retry_update BEFORE UPDATE OF data ON documents
            WHEN OLD.collection_name IN ('refundNumberReservations','refundRetryDocuments','refundRetryAcknowledgements') AND OLD.data<>NEW.data
            BEGIN SELECT RAISE(ABORT, 'REFUND_RETRY_EVIDENCE_IMMUTABLE'); END;
            CREATE TRIGGER IF NOT EXISTS preserve_refund_retry_delete BEFORE DELETE ON documents
            WHEN OLD.collection_name IN ('refundNumberReservations','refundRetryDocuments','refundRetryAcknowledgements')
            BEGIN SELECT RAISE(ABORT, 'REFUND_RETRY_EVIDENCE_IMMUTABLE'); END;
            CREATE INDEX IF NOT EXISTS idx_refund_retry_scope_source ON documents(json_extract(data,'$.scopeKey'),json_extract(data,'$.transaction.originalTransactionId')) WHERE collection_name='refundRetryDocuments';
            CREATE INDEX IF NOT EXISTS idx_documents_collection_sort
            ON documents(collection_name, sort_order, updatedAt);
            CREATE INDEX IF NOT EXISTS idx_documents_v3_inventory_baseline
            ON documents(json_extract(data, '$.v3InventoryBaseline'), json_extract(data, '$.productId'), json_extract(data, '$.warehouseId'))
            WHERE collection_name = 'inventoryLedger' AND json_extract(data, '$.v3InventoryBaseline') IS NOT NULL;
            CREATE TRIGGER IF NOT EXISTS preserve_fiscal_dispatch_insert BEFORE INSERT ON documents
            WHEN NEW.collection_name='fiscalDispatchClaims' AND EXISTS(SELECT 1 FROM documents WHERE collection_name='fiscalDispatchClaims' AND doc_id=NEW.doc_id)
            BEGIN SELECT RAISE(ABORT, 'FISCAL_DISPATCH_UNKNOWN_GET_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS preserve_fiscal_dispatch_update BEFORE UPDATE ON documents
            WHEN OLD.collection_name='fiscalDispatchClaims'
            BEGIN SELECT RAISE(ABORT, 'FISCAL_DISPATCH_UNKNOWN_GET_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS preserve_fiscal_dispatch_delete BEFORE DELETE ON documents
            WHEN OLD.collection_name='fiscalDispatchClaims'
            BEGIN SELECT RAISE(ABORT, 'FISCAL_DISPATCH_UNKNOWN_GET_ONLY'); END;
            CREATE TRIGGER IF NOT EXISTS preserve_v3_inventory_delete BEFORE DELETE ON documents
            WHEN OLD.collection_name IN ('inventoryLedger', 'transactions', 'transactionHistory') AND json_extract(OLD.data, '$.v3InventoryBaseline') IS NOT NULL
            BEGIN SELECT RAISE(IGNORE); END;
            CREATE TRIGGER IF NOT EXISTS preserve_v3_inventory_update BEFORE UPDATE OF data ON documents
            WHEN OLD.collection_name = 'inventoryLedger' AND json_extract(OLD.data, '$.v3InventoryBaseline') IS NOT NULL
            AND (json_extract(NEW.data, '$.v3InventoryBaseline') IS NOT json_extract(OLD.data, '$.v3InventoryBaseline')
              OR json_extract(NEW.data, '$.productId') IS NOT json_extract(OLD.data, '$.productId')
              OR json_extract(NEW.data, '$.warehouseId') IS NOT json_extract(OLD.data, '$.warehouseId')
              OR json_extract(NEW.data, '$.qtyIn') IS NOT json_extract(OLD.data, '$.qtyIn')
              OR json_extract(NEW.data, '$.qtyOut') IS NOT json_extract(OLD.data, '$.qtyOut'))
            BEGIN SELECT RAISE(ABORT, 'SYNC_V3_INVENTORY_COVERAGE_REQUIRED'); END;
            CREATE TRIGGER IF NOT EXISTS preserve_v3_financial_authority_update BEFORE UPDATE OF data ON documents
            WHEN OLD.collection_name IN ('transactions','transactionHistory') AND json_extract(OLD.data, '$.v3InventoryBaseline') IS NOT NULL
            AND (json_extract(NEW.data, '$.v3InventoryBaseline') IS NOT json_extract(OLD.data, '$.v3InventoryBaseline')
              OR json_extract(NEW.data, '$.v3Binding') IS NOT json_extract(OLD.data, '$.v3Binding')
              OR json_extract(NEW.data, '$.v3WarehouseId') IS NOT json_extract(OLD.data, '$.v3WarehouseId')
              OR json_extract(NEW.data, '$.v3CommitFingerprint') IS NOT json_extract(OLD.data, '$.v3CommitFingerprint')
              OR json_extract(NEW.data, '$.items') IS NOT json_extract(OLD.data, '$.items')
              OR json_extract(NEW.data, '$.total') IS NOT json_extract(OLD.data, '$.total')
              OR json_extract(NEW.data, '$.netAmount') IS NOT json_extract(OLD.data, '$.netAmount')
              OR json_extract(NEW.data, '$.taxAmount') IS NOT json_extract(OLD.data, '$.taxAmount'))
            BEGIN SELECT RAISE(ABORT, 'SYNC_V3_FINANCIAL_AUTHORITY_IMMUTABLE'); END;
            CREATE TABLE IF NOT EXISTS storage_meta (
                key TEXT PRIMARY KEY NOT NULL,
                value TEXT NOT NULL,
                updatedAt TEXT NOT NULL
            );
            ${STRICT_DURABLE_COLLECTIONS.map(collection => `
            INSERT OR IGNORE INTO storage_meta (key, value, updatedAt)
            VALUES ('durable_collection:${collection}', 'documents_v1', datetime('now'));`).join('')}
            CREATE TABLE IF NOT EXISTS sync_queue (
                id TEXT PRIMARY KEY NOT NULL,
                type TEXT NOT NULL,
                payload TEXT NOT NULL,
                status TEXT NOT NULL,
                retryCount INTEGER DEFAULT 0,
                createdAt TEXT NOT NULL,
                error TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_sync_queue_status_created_at
            ON sync_queue(status, createdAt);
            CREATE TABLE IF NOT EXISTS master_number_ranges (
                range_id TEXT PRIMARY KEY NOT NULL,
                entity_type TEXT NOT NULL,
                prefix TEXT NOT NULL,
                start_number INTEGER NOT NULL,
                end_number INTEGER NOT NULL,
                next_number INTEGER NOT NULL,
                last_issued_number INTEGER,
                padding INTEGER NOT NULL,
                status TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                last_reported_number INTEGER,
                progress_pending INTEGER NOT NULL DEFAULT 0,
                blocked_reason TEXT,
                terminal_id TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_master_number_ranges_allocation
            ON master_number_ranges(entity_type, status, start_number, range_id);
            ${DURABLE_OUTBOX_SCHEMA_SQL}
            ${FISCAL_RETIREMENT_WRITER_SCHEMA}
            ${OFFLINE_FISCAL_ABANDON_WRITER_SCHEMA}
            ${ABSOLUTE_FISCAL_RECOVERY_WRITER_SCHEMA}
            ${OFFLINE_ALLOCATION_RETIREMENT_WRITER_SCHEMA}
            ${OFFLINE_FISCAL_ALLOCATION_WRITER_SCHEMA}
            ${TRACKING_ALLOCATION_SCHEMA}
            ${COMPANY_DISPATCH_ESCROW_SCHEMA}
            ${DISPATCH_TRACKING_CLOCK_SCHEMA_V2}
            ${DISPATCH_QUERY_INDEX_SCHEMA}
            ${DISPATCH_ADOPTION_SCHEMA}
            ${DISPATCH_POOL_INSTALL_SCHEMA}
            ${DISPATCH_STORE_POLICY_SCHEMA_V2}
            ${DISPATCH_FINANCIAL_SOURCE_GUARDS}
            ${TRACKING_OPERATION_SCHEMA}
            ${ABSOLUTE_FISCAL_RECOVERY_RELATED_WRITER_SCHEMA}
            ${OFFLINE_ALLOCATION_MARKER_RELATED_WRITER_SCHEMA}
            ${LARGE_MASTER_SYNC_V3_SCHEMA_SQL}
            ${ARTICLE_FORMATS_SCHEMA}
            ${NATIVE_FISCAL_RECEIPTS_SCHEMA}
            ${TERMINAL_AUTH_EVIDENCE_SCHEMA}
        `);
        await this.withWriteLock(()=>this.withNativeTransaction(()=>reconcileInventoryPoolIndex({
            storageLayout:'DOCUMENTS',
            query:async<T>(sql:string,values:(string|number|null)[])=>(await db.query(sql,values)).values as T[] || [],
            executeAtomic:statements=>this.executeArticleFormatOwned(statements),
            executeSchema:async()=>{throw Error('POS_FORMAT_SCHEMA_INSIDE_FINANCIAL_TRANSACTION');},
        },false)));
        await this.withWriteLock(async () => {
            await ensureLargeMasterSyncV3ContractColumns(db);
            await backfillLargeMasterSyncV3Categories(db);
        });
        await this.migrateLegacyCollectionsBlobTable();
        const captureColumns=(await db.query('PRAGMA table_info(pos_dispatch_native_capture_v1)')).values||[];
        if(!captureColumns.some((column:any)=>column.name==='financial_intent_digest'))await db.execute('ALTER TABLE pos_dispatch_native_capture_v1 ADD COLUMN financial_intent_digest TEXT;',false);

    }

    private async readStoredDocuments(collectionName: string, reader?: string): Promise<any[]> {
        const db = this.ensureDb();
        const docs: any[] = [];
        let offset = 0;

        while (true) {
            const result = await db.query(
                'SELECT doc_id, length(data) AS data_length, CASE WHEN length(data) <= ? THEN data ELSE NULL END AS data FROM documents WHERE collection_name = ? ORDER BY sort_order ASC, updatedAt ASC LIMIT ? OFFSET ?',
                attributeCheckoutDocumentRead([MAX_DOCUMENT_JSON_BYTES, collectionName, DOCUMENT_READ_BATCH_SIZE, offset], reader)
            );
            const rows = Array.isArray(result?.values) ? result.values : [];
            if (rows.length === 0) break;

            for (const row of rows) {
                const storedRow = row && typeof row === 'object' ? row as Record<string, unknown> : {};
                let rawValue = storedRow.data;
                if (rawValue === null && collectionName === 'config' && typeof storedRow.doc_id === 'string') {
                    const chunks: string[] = [];
                    const length = Number(storedRow.data_length) || 0;
                    for (let start = 1; start <= length; start += CONFIG_READ_CHUNK_SIZE) {
                        const chunk = await db.query(
                            'SELECT substr(data, ?, ?) AS data FROM documents WHERE collection_name = ? AND doc_id = ?',
                            attributeCheckoutDocumentRead([start, CONFIG_READ_CHUNK_SIZE, collectionName, storedRow.doc_id], reader)
                        );
                        const text = chunk.values?.[0]?.data;
                        if (typeof text !== 'string') throw new Error('No se pudo leer la configuración SQLite completa.');
                        chunks.push(text);
                    }
                    rawValue = chunks.join('');
                }
                if (typeof rawValue !== 'string' || !rawValue.trim()) continue;
                if (collectionName !== 'config' && rawValue.length > MAX_DOCUMENT_JSON_BYTES) {
                    console.error(
                        `[CapacitorSQLiteAdapter] Skipping oversized ${collectionName} document `
                        + `(${rawValue.length} bytes) to avoid Android bridge OOM`
                    );
                    continue;
                }
                try {
                    const parsed = JSON.parse(rawValue);
                    docs.push(collectionName === 'config' ? compactStoredTerminalCatalog(parsed) : parsed);
                } catch (error) {
                    console.warn(`[CapacitorSQLiteAdapter] Failed to parse ${collectionName} row:`, error);
                    if (collectionName === 'config') throw error;
                }
            }

            offset += rows.length;
            if (rows.length < DOCUMENT_READ_BATCH_SIZE) break;
        }

        return docs;
    }

    private collectionReplacementStatements(name:string,ids:string[],now:string):Array<{statement:string;values:any[]}> {
        const placeholders=ids.map(()=>'?').join(',');
        const statements:Array<{statement:string;values:any[]}>=[];
        if(name==='internalSequences') statements.push({
            statement:`UPDATE documents SET data=json_set(data,'$.active',json('false')),updatedAt=?
                WHERE collection_name='internalSequences' ${ids.length ? `AND doc_id NOT IN (${placeholders})` : ''}`,
            values:[now,...ids],
        });
        // Preserve issued counters; omitting a series revokes its eligibility without erasing its high-water mark.
        // Incoming fiscal/config rows are updated in place. Only actual omissions are withdrawals;
        // deleting a matching row first would revoke unchanged authority and erase live buffer state.
        const preserveIncomingRows=['localFiscalBuffer','config','fiscalAllocations','fiscalRanges'].includes(name)&&ids.length>0;
        statements.push({statement:`DELETE FROM documents WHERE collection_name=?
            AND collection_name NOT IN ('internalSequences','globalSequenceCounter')
            ${name === 'syncMetadata' ? "AND doc_id NOT LIKE 'pos-security-state:%'" : ''}
            ${preserveIncomingRows ? `AND doc_id NOT IN (${placeholders})` : ''}`,
            values:[name,...(preserveIncomingRows ? ids : [])]});
        return statements;
    }

    private async replaceStoredDocuments(collectionName: string, docs: any[]): Promise<void> {
        if (collectionName === 'syncMetadata') docs = docs.filter(row => !String(row?.id || '').startsWith('pos-security-state:'));
        const db = this.ensureDb();
        const now = new Date().toISOString();
        const rows=this.toDocumentRows(collectionName,docs);
        const statements = [
            ...this.collectionReplacementStatements(collectionName,rows.map(row=>row.docId),now),
            ...rows.map((row) => ({
                statement: collectionName === 'config' && row.docId === 'current'
                    ? CONFIG_REPLACE_UPSERT_SQL : DOCUMENT_UPSERT_SQL,
                values: [
                    collectionName,
                    row.docId,
                    row.data,
                    collectionName,
                    row.docId,
                    collectionName,
                    now,
                ],
            })),
        ];

        await this.executeSetOrRun(statements, collectionName === 'config' ? 'replaceConfig' : 'replaceDocuments');
    }

    private async upsertStoredDocuments(collectionName: string, docs: any[]): Promise<void> {
        if (!Array.isArray(docs) || docs.length === 0) return;

        const now = new Date().toISOString();
        const statements = this.toDocumentRows(collectionName, docs).map((row) => ({
            statement: DOCUMENT_UPSERT_SQL,
            values: [
                collectionName,
                row.docId,
                row.data,
                collectionName,
                row.docId,
                collectionName,
                now,
            ],
        }));

        await this.executeSetOrRun(statements, collectionName === 'config' ? 'upsertConfig' : 'upsertDocuments');
    }

    private toDocumentRows(collectionName: string, docs: any[]): Array<{ docId: string; data: string }> {
        const rowsById = new Map<string, { docId: string; data: string }>();
        (Array.isArray(docs) ? docs : [])
            .map((doc, index) => {
                const docId = this.resolveDocumentId(collectionName, doc, index);
                if (!docId) return null;
                const payload = doc && typeof doc === 'object'
                    ? { ...doc, id: doc?.id || docId }
                    : { id: docId, value: doc };
                return {
                    docId,
                    data: JSON.stringify(payload),
                };
            })
            .filter((row): row is { docId: string; data: string } => Boolean(row))
            .forEach((row) => rowsById.set(row.docId, row));
        return Array.from(rowsById.values());
    }

    private async executeSetOrRun(statements: Array<{ statement: string; values: any[] }>,
        source: 'replaceConfig' | 'replaceDocuments' | 'upsertConfig' | 'upsertDocuments' | 'masterNumberRanges'): Promise<void> {
        if (!statements.length) return;
        await this.withWriteLock(() => this.executeUnlocked(statements, undefined, false, undefined, source));
    }

    async isV3TicketClosed(id: string): Promise<boolean> {
        return this.withWriteLock(async()=>{
      const result=await this.ensureDb().query(`SELECT doc_id FROM documents WHERE
        (collection_name='v3TicketSettlements' AND doc_id=?) OR
        (collection_name IN ('transactions','transactionHistory') AND json_extract(data,'$.restaurantOrderId')=?
          AND COALESCE(json_extract(data,'$.type'),'SALE') != 'REFUND') LIMIT 1`,[id,id]);
      return Boolean(result.values?.length);

        });
    }

    /** A catalog assignment can be newer than its retained inventory baseline. */
    private async assertKnownSparseNegativeArticle(
        read: (sql: string, values: any[]) => Promise<{ values?: any[] }>,
        line: any, warehouseId: string, inventory: { syncId: string; syncVersion: number },
        current: { syncId: string; syncVersion: number }, hasSpecialSource: boolean,
    ):Promise<void> {
        const denied = () => new Error('SYNC_V3_INVENTORY_COVERAGE_REQUIRED');
        const stamp = line.v3SaleAuthority;
        if (stamp?.syncId !== current.syncId || stamp.syncVersion !== current.syncVersion || line.variantId || line.variantSku) throw denied();
        const records = (await read('SELECT sync_version,record_json FROM master_v3_articles WHERE article_id=? AND sync_version IN (?,?)',
            [line.id, inventory.syncVersion, current.syncVersion])).values || [];
        const anchored = records.filter(row => row.sync_version === inventory.syncVersion);
        const selected = records.filter(row => row.sync_version === current.syncVersion);
        if (anchored.length > 1 || selected.length !== 1) throw denied();

        let original: Record<string, any> | undefined;
        let source: Record<string, any>;
        try {
            source = JSON.parse(selected[0].record_json);
            if (anchored.length) original = JSON.parse(anchored[0].record_json);
        } catch { throw denied(); }
        if (!source || Array.isArray(source) || source.id !== line.id
            || source.type !== 'PRODUCT' || source.inventoriable !== true || source.active === false || source.sellable === false
            || source.operationalFlags?.trackInventory !== true || source.operationalFlags?.allowNegativeStock !== true
            || ['isWeighted', 'usesLots', 'usesSerial'].some(flag => source.operationalFlags?.[flag] === true)
            || !Array.isArray(source.activeWarehouseIds) || !source.activeWarehouseIds.includes(warehouseId)) throw denied();
        if (anchored.length && (!original || Array.isArray(original) || original.id !== line.id
            || !Array.isArray(original.activeWarehouseIds) || v3ArticleSemantics(original) !== v3ArticleSemantics(source))) throw denied();
        if (original?.activeWarehouseIds.includes(warehouseId)) return;

        // The newly covered path only applies to an ordinary direct sale under current article authority.
        if (hasSpecialSource || source.active !== true || source.sellable !== true
            || source.article_formats != null || source.articleFormats != null
            || ((source.tracking_contract_version !== undefined || source.tracking_authorities !== undefined)
                && (source.tracking_contract_version !== 1 || !Array.isArray(source.tracking_authorities)
                    || source.tracking_authorities.length !== 0))
            || source.kitInventoryMode === 'COMPONENTS' || source.kit_inventory_mode === 'COMPONENTS'
            || [source.recipeDetails, source.recipe_details].some(recipe => recipe != null && (!Array.isArray(recipe) || recipe.length > 0))
            || line.inventoryPresentation || line.articleFormat || line.articleFormatSnapshot || line.formatWireLine
            || line.trackingData?.length || line.recipeDetails?.length || line.kitInventoryMode === 'COMPONENTS'
            || line.selected_combo_items?.length || line.selected_modifiers?.length || line.selected_fraction_parts?.length) throw denied();
        try {
            const restaurant = v3RestaurantContract(source);
            if (restaurant.production_area_id || restaurant.product_type === 'SERVICE' || restaurant.combo_groups?.length
                || restaurant.modifier_groups?.length || restaurant.fraction_rule) throw denied();
        } catch { throw denied(); }
        if (original) return;

        // An absent article is only evidence of a new item when the old dataset is still complete.
        const retained = await read(`SELECT 1 FROM sync_v3_sessions s
          JOIN sync_v3_dataset_progress d ON d.sync_id=s.sync_id AND d.dataset='articles'
          WHERE s.sync_id=? AND s.sync_version=? AND s.contract_version>=2 AND s.status IN ('ACTIVE','ROLLED_BACK')
          AND d.status='VALIDATED' AND d.applied_count=d.expected_count AND d.applied_chunks=d.expected_chunks
          AND d.expected_count=(SELECT COUNT(*) FROM master_v3_articles WHERE sync_version=s.sync_version)
          AND d.expected_chunks=(SELECT COUNT(*) FROM sync_v3_chunks WHERE sync_id=s.sync_id AND dataset=d.dataset)
          AND d.expected_count=(SELECT COALESCE(SUM(record_count),0) FROM sync_v3_chunks WHERE sync_id=s.sync_id AND dataset=d.dataset)`,
          [inventory.syncId, inventory.syncVersion]);
        if (!retained.values?.length) throw denied();
    }

    private async assertV3FinancialBaseline(documents: DurableDocumentMutation[], verifiedFiscalReturnSource?: DurableDocumentMutation): Promise<void> {
        const retainedSources = new Map<string,{document:any;lines:Map<string,any[]>}>();
        const reads = new Map<string, Promise<any>>();
        const read = (sql: string, values: any[]) => {
          const key = JSON.stringify([sql, values]);
          if (!reads.has(key)) reads.set(key, this.ensureDb().query(sql, values));
          return reads.get(key)!;
        };
        const demands = new Map<string, { baseline: string; productId: string; warehouseId: string; quantity: number; quantityScale?:4|6; exactQuantity?:string; nonFormatWriter?:boolean }>();
        for (const mutation of documents) {
            const document = mutation.document as any;
            // Only the exact E34 mutation validated by consumeNativeFiscalReturn has sealed stock proof.
            if (mutation.collectionName === 'transactions' && mutation.requireAbsent &&
                (mutation !== verifiedFiscalReturnSource || mutation.inventoryPresentationPrecondition)) await assertPresentationCommit(document,mutation.inventoryPresentationPrecondition,async<T>(sql:string,values:(string|number|null)[])=>(await read(sql,values)).values as T[] || [],mutation.v3StockRequirements||[]);
            if(mutation.collectionName==='inventoryLedger'&&!document.articleFormatEventId
              &&(Number(document.qtyIn || 0)!==0||Number(document.qtyOut || 0)!==0)) {
              await assertNoReconciledOrdinaryWriter(async<T>(sql:string,values:(string|number|null)[])=>(await read(sql,values)).values as T[] || [],document.warehouseId);
            }
            if (mutation.requireAbsent || mutation.expectedDocument !== undefined) {
              const stored = await read('SELECT data FROM documents WHERE collection_name = ? AND doc_id = ?', [mutation.collectionName, document.id]);
              if (mutation.requireAbsent && stored.values?.length) throw new Error('SYNC_V3_DUPLICATE_COMMIT');
              if (mutation.expectedDocument !== undefined && stored.values?.[0]?.data !== mutation.expectedDocument) {
                throw new Error('SYNC_V3_CONCURRENT_FINANCIAL_UPDATE');
              }
            }
            if (mutation.v3ExpectedRetainedDocument) {
              const expected = mutation.v3ExpectedRetainedDocument;
              if(['transactions','transactionHistory'].includes(expected.collection) && document.id !== expected.id
                && (document.documentType !== 'REFUND' || document.originalTransactionId !== expected.id)) {
                throw new Error('SYNC_V3_RETAINED_SOURCE_REQUIRED');
              }
              const stored = await read('SELECT data FROM documents WHERE collection_name = ? AND doc_id = ?', [expected.collection, expected.id]);
              if (stored.values?.[0]?.data !== expected.expected) throw new Error('SYNC_V3_RETAINED_TICKET_CHANGED');
              const retained = JSON.parse(expected.expected);
              if(['transactions','transactionHistory'].includes(expected.collection)&&document.id!==expected.id&&document.originalTransactionId===expected.id
                && !['COMPLETED','PARTIAL_REFUND'].includes(retained.status)) throw Error('SYNC_V3_REFUND_ORIGINAL_NOT_REFUNDABLE');
              if(expected.collection==='transactionHistory' && !retained.zReportId) throw Error('SYNC_V3_RETAINED_SOURCE_REQUIRED');
              const reservation = expected.collection === 'reservations' ? retained : retained.sourceCollection === 'reservations'
                ? JSON.parse(retained.sourceExpected) : undefined;
              if (reservation) {
                assertV3ReservationSource(reservation,document.v3Binding,document.v3WarehouseId,mutation.v3ReservationExpiration === true);
                if (mutation.v3ReservationExpiration) {
                  if (mutation.collectionName === 'reservations' ? document.status !== 'EXPIRED' || document.id !== reservation.id
                    : mutation.collectionName !== 'v3RestoredTicketSources' || document.state !== 'CANCELLED' || document.cancelReason !== 'EXPIRED'
                      || document.id !== reservationClaimId(reservation.id)) throw new Error('SYNC_V3_RESERVATION_EXPIRY_INVALID');
                  const prefix = reservationClaimId(reservation.id)+':payment:';
                  const active = await read("SELECT intent_id FROM payment_intents_v2 WHERE substr(payment_id,1,?)=? AND status IN ('AUTHORIZING','AUTHORIZED','UNKNOWN','RECONCILIATION_REQUIRED') LIMIT 1",[prefix.length,prefix]);
                  if (active.values?.length) throw new Error('SYNC_V3_RESERVATION_PAYMENT_RECONCILIATION_REQUIRED');
                }
                const original = await read('SELECT data FROM documents WHERE collection_name = ? AND doc_id = ?', ['reservations',reservation.id]);
                if (original.values?.[0]?.data !== JSON.stringify(reservation)) throw new Error('SYNC_V3_RESERVATION_SOURCE_CHANGED');
                if (expected.collection !== 'reservations' && (retained.id !== reservationClaimId(reservation.id) || retained.state !== 'PENDING'
                  || retained.sourceId !== reservation.id)) throw new Error('SYNC_V3_RESERVATION_SOURCE_CHANGED');
                if (document.items?.length && ['transactions','transactionHistory','v3RestoredTicketSources'].includes(mutation.collectionName)) {
                  assertV3ReservationLines(reservation,document.items);
                  if (mutation.collectionName === 'transactions' || mutation.collectionName === 'transactionHistory') assertV3ReservationInvoice(reservation,document);
                }
              }

              if (!['transactions','transactionHistory'].includes(expected.collection)) {
                const closed = await read(`SELECT doc_id FROM documents WHERE
                  (collection_name='v3TicketSettlements' AND doc_id=?) OR
                  (collection_name IN ('transactions','transactionHistory') AND json_extract(data,'$.restaurantOrderId')=?
                    AND COALESCE(json_extract(data,'$.type'),'SALE') != 'REFUND') LIMIT 1`,[expected.id,expected.id]);
                if(closed.values?.length) throw new Error('SYNC_V3_RETAINED_TICKET_CHANGED');
              }
            }
            if (mutation.collectionName === 'catalogEdits' && document.mutation?.domain === 'item_operations'
              && document.mutation?.field === 'production_area_id' && mutation.v3CurrentCatalog) {
              const current = mutation.v3CurrentCatalog;
              const active = await read(`SELECT o.binding FROM master_v3_operational_owner o
                JOIN master_v3_state s ON s.singleton=1 WHERE o.singleton=1 AND o.binding=?
                AND o.sync_id=? AND o.sync_version=? AND s.active_sync_id=o.sync_id AND s.active_version=o.sync_version`,
                [current.binding,current.syncId,current.syncVersion]);
              if (!active.values?.length) throw new Error('SYNC_V3_CATALOG_VERSION_CHANGED');
            }
            if (!document.v3InventoryBaseline) continue;
            const [binding, syncId, syncVersion, inventoryVersion, cursor] = JSON.parse(document.v3InventoryBaseline);
            const current = mutation.v3CurrentCatalog || { syncId, syncVersion, binding };
            if (current.binding !== binding) throw new Error('SYNC_V3_MOVEMENT_AUTHORITY_INVALID');
            const result = await read(`SELECT o.binding FROM master_v3_operational_owner o
              JOIN master_v3_state s ON s.singleton = 1 JOIN master_v3_inventory_state i ON i.singleton = 1
              WHERE o.singleton = 1 AND o.binding = ? AND o.sync_id = ? AND o.sync_version = ?
              AND s.active_sync_id = o.sync_id AND s.active_version = o.sync_version
              AND i.sync_id = ? AND i.sync_version = ?
              AND i.inventory_version = ? AND i.cursor = ?`, [binding, current.syncId, current.syncVersion, syncId, syncVersion, inventoryVersion, cursor]);
            if (!result.values?.length || document.v3Binding !== binding) throw new Error('SYNC_V3_RUNTIME_VERSION_CHANGED');
            if (current.syncId !== syncId || current.syncVersion !== syncVersion) {
              const receipt = await read(`SELECT sync_id FROM master_v3_catalog_owners WHERE sync_id = ? AND sync_version = ?
                AND binding = ? AND inventory_sync_id = ? AND inventory_sync_version = ? AND inventory_version = ? AND inventory_cursor = ?`,
                [current.syncId, current.syncVersion, binding, syncId, syncVersion, inventoryVersion, cursor]);
              if (!receipt.values?.length) throw new Error('SYNC_V3_STOCK_AUTHORITY_INVALID');
            }
            const verifiedReturnHistory = verifiedFiscalReturnSource && mutation.requireAbsent &&
                mutation.collectionName === 'transactionHistory' && document.id === verifiedFiscalReturnSource.document.id &&
                JSON.stringify(mutation.v3ExpectedRetainedDocument) === JSON.stringify(verifiedFiscalReturnSource.v3ExpectedRetainedDocument) &&
                JSON.stringify(document) === JSON.stringify(verifiedFiscalReturnSource.document);
            const verifiedReturn = mutation === verifiedFiscalReturnSource || verifiedReturnHistory;
            for (const line of document.items || []) {
              // A sealed E34 proves its replenishment inside this write transaction.
              // Coverage of a live balance is still required for other checkout writes.
              if (mutation.requireAbsent && mutation.collectionName === 'transactions'
                && mutation !== verifiedFiscalReturnSource
                && (current.syncId !== syncId || current.syncVersion !== syncVersion)
                && line.isInventoriable && line.operationalFlags?.trackInventory !== false && line.type !== 'SERVICE') {
                const coverage = await read('SELECT item_id FROM master_v3_inventory_balances WHERE item_id=? AND warehouse_id=?', [line.id,document.v3WarehouseId]);
                if (!coverage.values?.length) {
                  await this.assertKnownSparseNegativeArticle(read, line, document.v3WarehouseId, { syncId, syncVersion }, current,
                    Boolean(mutation.v3ExpectedRetainedDocument || document.articleFormatEventId || document.restaurantOrderId));
                }
              }
              const stamp = line.v3SaleAuthority;
              if (!stamp || stamp.binding !== binding || stamp.warehouseId !== document.v3WarehouseId) throw new Error('SYNC_V3_MOVEMENT_AUTHORITY_INVALID');
              const explicit = stamp.inventorySyncId !== undefined || stamp.inventorySyncVersion !== undefined;
              if (explicit && (!stamp.inventorySyncId || !Number.isSafeInteger(stamp.inventorySyncVersion))) throw new Error('SYNC_V3_STOCK_AUTHORITY_INVALID');
              if ((stamp.inventorySyncId || stamp.syncId) !== syncId || (stamp.inventorySyncVersion ?? stamp.syncVersion) !== syncVersion
                || stamp.inventoryVersion !== inventoryVersion || stamp.inventoryCursor !== cursor) throw new Error('SYNC_V3_STOCK_AUTHORITY_INVALID');
              if (stamp.syncId !== current.syncId || stamp.syncVersion !== current.syncVersion) {
                const context = mutation.v3ExpectedRetainedDocument || (mutation.expectedDocument && mutation.collectionName === 'transactions'
                  ? { collection: 'transactions', id: document.id, expected: mutation.expectedDocument } : undefined);
                if (!context || !['parkedTickets','transactions','transactionHistory','v3RestoredTicketSources','reservations'].includes(context.collection)
                  || context.collection === 'reservations' && document.sourceId !== context.id && document.reservationId !== context.id
                  || context.collection === 'v3RestoredTicketSources' && context.id.startsWith('reservation:') && document.id !== context.id && document.v3ReservationClaimId !== context.id
                  || !['transactions','transactionHistory','reservations'].includes(context.collection) && !context.id.startsWith('reservation:') && document.restaurantOrderId !== context.id
                  || ['transactions','transactionHistory'].includes(context.collection) && document.id !== context.id && document.originalTransactionId !== context.id) {
                  throw new Error('SYNC_V3_RETAINED_SOURCE_REQUIRED');
                }
                const stored = await read('SELECT data FROM documents WHERE collection_name = ? AND doc_id = ?', [context.collection, context.id]);
                if (stored.values?.[0]?.data !== context.expected) throw new Error('SYNC_V3_RETAINED_TICKET_CHANGED');
                const sourceKey=JSON.stringify([context.collection,context.id,context.expected]);
                if(!retainedSources.has(sourceKey)) {
                  const document=JSON.parse(context.expected); const lines=new Map<string,any[]>();
                  for(const source of document.items || []) {
                    const key=JSON.stringify([source.cartId,source.id]);lines.set(key,[...(lines.get(key)||[]),source]);
                  }
                  retainedSources.set(sourceKey,{document,lines});
                }
                const source=retainedSources.get(sourceKey)!;
                if (context.collection === 'v3RestoredTicketSources' && !['PENDING','PARKED'].includes(source.document.state)) throw new Error('SYNC_V3_RETAINED_TICKET_CHANGED');
                const formatSourceLine = document.articleFormatEventId && line.formatWireLine?.source_line_id;
                const sourceLineId = formatSourceLine || line.cartId;
                const sources = source.lines.get(JSON.stringify([sourceLineId,line.id])) || [];
                if (formatSourceLine && (source.document.articleFormatEventId !== document.articleFormatWire?.source_event_id
                  || JSON.stringify(sources[0]?.articleFormat) !== JSON.stringify(line.articleFormat))) throw new Error('SYNC_V3_RETAINED_LINE_CHANGED');
                if (sources.length !== 1 || (!verifiedReturn && !sameV3RetainedLine(sources[0], formatSourceLine ? {...line,cartId:sourceLineId} : line,
                  document.documentType === 'REFUND'))) {
                  throw new Error('SYNC_V3_RETAINED_LINE_CHANGED');
                }
                if (!['transactions','transactionHistory'].includes(context.collection)) {
                  const closed = await read(`SELECT doc_id FROM documents WHERE
                    (collection_name='v3TicketSettlements' AND doc_id=?) OR
                    (collection_name IN ('transactions','transactionHistory') AND json_extract(data,'$.restaurantOrderId')=?
                      AND COALESCE(json_extract(data,'$.type'),'SALE') != 'REFUND') LIMIT 1`, [context.id,context.id]);
                  if (closed.values?.length) throw new Error('SYNC_V3_RETAINED_TICKET_CHANGED');
                }
                const receipt = await read(`SELECT sync_id FROM master_v3_catalog_owners WHERE sync_id = ? AND sync_version = ?
                  AND binding = ? AND inventory_sync_id = ? AND inventory_sync_version = ? AND inventory_version = ? AND inventory_cursor = ?`,
                  [stamp.syncId, stamp.syncVersion, binding, syncId, syncVersion, inventoryVersion, cursor]);
                if (!receipt.values?.length) throw new Error('SYNC_V3_RETAINED_OWNER_REQUIRED');
              }
            }
            for (const requirement of mutation.v3StockRequirements || []) {
              if (requirement.baseline !== document.v3InventoryBaseline || requirement.warehouseId !== document.v3WarehouseId
                || !Number.isFinite(requirement.quantity) || requirement.quantity <= 0 || (requirement.quantityScale!==undefined && requirement.quantityScale!==4&&requirement.quantityScale!==6)) throw new Error('SYNC_V3_MOVEMENT_AUTHORITY_INVALID');
              const key = JSON.stringify([requirement.baseline, requirement.productId, requirement.warehouseId]);
              const prior = demands.get(key);
              const exactQuantity=new Money(String(requirement.quantity)).plus(prior?.exactQuantity || String(prior?.quantity || 0)).toFixed();
              const quantityScale=requirement.quantityScale || prior?.quantityScale;
              if(prior?.quantityScale&&requirement.quantityScale&&prior.quantityScale!==requirement.quantityScale)throw Error('TRACKING_BASE_PRECISION_INVALID');
              if(quantityScale===6){base6(requirement.quantity);const exact=new Money(exactQuantity);if(exact.dp()>6||exact.abs().times(1000000).gt(Number.MAX_SAFE_INTEGER))throw Error('TRACKING_BASE_PRECISION_INVALID');}
              if(quantityScale===4){
                base4(requirement.quantity);
                const exact=new Money(exactQuantity);
                if(exact.dp()>4 || exact.abs().gt('99999999999.9999'))throw new Error('POS_FORMAT_PRECISION_INVALID');
              }
              demands.set(key, { ...requirement, quantity: requirement.quantity + (prior?.quantity || 0),quantityScale,exactQuantity,nonFormatWriter:!document.articleFormatEventId||prior?.nonFormatWriter });
            }
        }
        // Both this read and every ledger write occur after BEGIN, under the shared native write queue.
        for (const demand of demands.values()) {
          if(demand.nonFormatWriter)await assertNoReconciledOrdinaryWriter(async<T>(sql:string,values:(string|number|null)[])=>(await read(sql,values)).values as T[] || [],demand.warehouseId);
          if(demand.quantityScale===6){const stock=await readV3Base6Stock(async<T>(sql:string,values:(string|number|null)[])=>(await read(sql,values)).values as T[]||[],demand.baseline,demand.productId,demand.warehouseId);if(new Money(demand.exactQuantity!).gt(stock.available))throw Error('SYNC_V3_STOCK_INSUFFICIENT');continue;}
          if(demand.quantityScale===4){
            const stock=await readV3Base4Stock(async<T>(sql:string,values:(string|number|null)[])=>(await read(sql,values)).values as T[] || [],demand.baseline,demand.productId,demand.warehouseId);
            if(new Money(demand.exactQuantity!).gt(stock.available))throw new Error('SYNC_V3_STOCK_INSUFFICIENT');
            continue;
          }
          const result = await read(`SELECT
            COALESCE((SELECT qty_on_hand - qty_reserved - qty_committed FROM master_v3_inventory_balances
              WHERE item_id = ? AND warehouse_id = ?), 0) + COALESCE((SELECT SUM(
                COALESCE(json_extract(data, '$.qtyIn'), 0) - COALESCE(json_extract(data, '$.qtyOut'), 0))
              FROM documents WHERE collection_name = 'inventoryLedger'
                AND json_extract(data, '$.v3InventoryBaseline') = ?
                AND json_extract(data, '$.productId') = ? AND json_extract(data, '$.warehouseId') = ?), 0) AS available`,
            [demand.productId, demand.warehouseId, demand.baseline, demand.productId, demand.warehouseId]);
          if (demand.quantity > Number(result.values?.[0]?.available || 0)) throw new Error('SYNC_V3_STOCK_INSUFFICIENT');
        }
    }

    private async executeUnlocked(statements: Array<{ statement: string; values: any[] }>, precondition?: () => Promise<void|false>, nativeFinancial = false,
        postcondition?: () => Promise<void>, source = 'other'): Promise<void> {
        const db = this.ensureDb();
        const executable = statements.map((entry) => ({
            statement: entry.statement.trim(),
            values: entry.values,
        }));

        if(nativeFinancial){await this.withNativeTransaction(async()=>{const proceed=await precondition?.();if(proceed!==false)for(const entry of executable)await db.run(entry.statement,entry.values,false);await postcondition?.();});return;}

        if (!precondition && !postcondition && typeof (db as any).executeSet === 'function') {
            const result = await measureSettingsReturnQa(`sqlite.lane.executeSet.${source}.${executable.length}`,
                () => db.executeSet(executable, true, 'no'));
            if (source === 'replaceConfig' && result?.changes?.changes === 0) {
                markSettingsReturnQa('sqlite.lane.replaceConfig.noChanges');
            }
            return;
        }

        await db.execute('BEGIN TRANSACTION;', false);
        try {
            const proceed=await precondition?.();
            if(proceed!==false)for (const entry of executable) {
                await db.run(entry.statement, entry.values, false);
            }
            await postcondition?.();
            await db.execute('COMMIT;', false);
        } catch (error) {
            await this.rollbackTransaction(db);
            throw error;
        }
    }

    /** A rolled back transaction must actually close: a silent rollback failure leaves the
     * connection inside a transaction, which then blocks or corrupts later writes. */
    private async rollbackTransaction(db: SQLiteDBConnectionInstance): Promise<void> {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                await db.execute('ROLLBACK;', false);
                return;
            } catch (error) {
                if (attempt === 1) {
                    console.error('[CapacitorSQLiteAdapter] ROLLBACK failed; the connection may still be inside a transaction', error);
                }
            }
        }
    }

    private withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
        const guarded=()=>{
            if(this.financialConnectionError)throw this.financialConnectionError;
            return operation();
        };
        const result = this.writeQueue.then(guarded, guarded);
        this.writeQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    private resolveDocumentId(collectionName: string, doc: any, index: number): string {
        if (collectionName === 'config') {
            return String(doc?.id || 'current');
        }
        if (collectionName === 'globalSequenceCounter') {
            return 'value';
        }
        const explicitId = doc?.id ?? doc?._id ?? doc?.uuid;
        if (explicitId !== undefined && explicitId !== null && String(explicitId).trim()) {
            return String(explicitId);
        }
        return `${collectionName}_${index}`;
    }

    private toStoredDocuments(collectionName: string, data: any): any[] {
        if (collectionName === 'config' && data && !Array.isArray(data)) {
            return [{ ...compactStoredTerminalCatalog(data), id: (data as any).id || 'current' }];
        }

        if (collectionName === 'globalSequenceCounter' && typeof data === 'number') {
            return [{ id: 'value', count: data }];
        }

        return Array.isArray(data) ? data : [];
    }

    private fromStoredDocuments(collectionName: string, docs: any[]): any {
        if (collectionName === 'config') {
            const realDocs = docs.filter((doc: any) => doc?.id !== '_db_initialized' && doc?.id !== 'config_metadata');
            if (!realDocs.length) return {};
            const current = realDocs.find((doc: any) => doc?.id === 'current');
            return current || realDocs[0] || {};
        }

        if (collectionName === 'globalSequenceCounter') {
            const row = docs.find((doc: any) => doc?.id === 'value');
            return typeof row?.count === 'number' ? row.count : 0;
        }

        return docs;
    }

    private readNumericResult(values: any[] | undefined, key: string): number {
        if (!Array.isArray(values) || values.length === 0) return 0;
        const row = values[0];
        if (row && typeof row === 'object' && key in row) {
            return Number((row as Record<string, unknown>)[key] || 0);
        }
        return 0;
    }

    private async migrateLegacyCollectionsBlobTable(): Promise<void> {
        const db = this.ensureDb();
        const migrated = await this.getMetaValue(DOCUMENT_SCHEMA_MIGRATION_KEY);
        if (migrated === '1') return;

        const hasLegacyTable = await this.hasLegacyCollectionsBlobTable();
        if (!hasLegacyTable) {
            await this.setMetaValue(DOCUMENT_SCHEMA_MIGRATION_KEY, '1');
            return;
        }

        const existingDocsCount = this.readNumericResult(
            (await db.query('SELECT COUNT(*) as count FROM documents'))?.values,
            'count'
        );
        if (existingDocsCount > 0) {
            await this.setMetaValue(DOCUMENT_SCHEMA_MIGRATION_KEY, '1');
            return;
        }

        console.log('[CapacitorSQLiteAdapter] Migrating legacy collection blobs to document rows...');
        const keyResult = await db.query('SELECT key FROM collections ORDER BY key ASC');
        const keyRows = Array.isArray(keyResult?.values) ? keyResult.values : [];
        let migratedRows = 0;

        for (const keyRow of keyRows) {
            const collectionName = keyRow && typeof keyRow === 'object'
                ? String((keyRow as Record<string, unknown>).key || '')
                : '';
            if (!collectionName) continue;

            const result = await db.query(
                'SELECT key, value FROM collections WHERE key = ? LIMIT 1',
                [collectionName]
            );
            const row = Array.isArray(result?.values) ? result.values[0] : null;
            const rawValue = row && typeof row === 'object' ? (row as Record<string, unknown>).value : null;
            if (typeof rawValue !== 'string' || !rawValue.trim()) continue;
            if (rawValue.length > MAX_DOCUMENT_JSON_BYTES) {
                console.error(
                    `[CapacitorSQLiteAdapter] Skipping oversized legacy blob ${collectionName} `
                    + `(${rawValue.length} bytes) during migration`
                );
                continue;
            }

            try {
                const parsed = JSON.parse(rawValue);
                const docs = this.toStoredDocuments(collectionName, parsed);
                await this.replaceStoredDocuments(collectionName, docs);
                migratedRows += docs.length;
            } catch (error) {
                console.warn(`[CapacitorSQLiteAdapter] Failed to migrate ${collectionName}:`, error);
            }
        }

        await this.setMetaValue(DOCUMENT_SCHEMA_MIGRATION_KEY, '1');
        console.log(`[CapacitorSQLiteAdapter] Migrated ${migratedRows} documents from legacy blobs.`);
    }

    private async hasLegacyCollectionsBlobTable(): Promise<boolean> {
        const db = this.ensureDb();
        const tableResult = await db.query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='collections'"
        );
        if (!Array.isArray(tableResult?.values) || tableResult.values.length === 0) return false;

        const pragmaResult = await db.query('PRAGMA table_info(collections);');
        const columns = new Set(
            (Array.isArray(pragmaResult?.values) ? pragmaResult.values : [])
                .map((row: any) => String(row?.name || ''))
                .filter(Boolean)
        );
        return columns.has('key') && columns.has('value');
    }

    private async getMetaValue(key: string): Promise<string | null> {
        const db = this.ensureDb();
        const result = await db.query('SELECT value FROM storage_meta WHERE key = ? LIMIT 1', [key]);
        const row = Array.isArray(result?.values) ? result.values[0] : null;
        const value = row && typeof row === 'object' ? (row as Record<string, unknown>).value : null;
        return typeof value === 'string' ? value : null;
    }

    private async setMetaValue(key: string, value: string): Promise<void> {
        const db = this.ensureDb();
        await this.withWriteLock(() => db.run(
            'INSERT OR REPLACE INTO storage_meta (key, value, updatedAt) VALUES (?, ?, ?)',
            [key, value, new Date().toISOString()]
        ));
    }
}
