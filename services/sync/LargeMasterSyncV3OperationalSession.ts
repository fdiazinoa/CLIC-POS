import { assertSealedReturnOriginalLine } from '../fiscal/RetainedReturnLine';
import { configuredFiscalBaseCurrency } from '../fiscal/DopFiscalSettlement';
import { markSettingsReturnV3Failure, measureSettingsReturnQa } from '../../settingsReturnQaTrace';
import { markInteractionStage, measureInteractionStage, type PosInteractionTrace } from '../../utils/interactionPerformance';
import { v3ConfigScopeChangeReason, v3OperationalConfigContext, type V3OperationalAuthorityConfig } from './LargeMasterSyncV3OperationalConfigScope';
import {readOfflineV3OperationalAuthority,type V3LocalOperationalIdentity,type V3OfflineOperationalAuthority} from './OfflineV3OperationalIdentity';
import {readOperationalCatalogBindingProof} from './OperationalTerminalConfig';
import {resolveSyncTarget} from './SyncProfile';
import {assertInventoryPresentationEligible} from '../inventoryPresentations/eligibility';
import { presentationUnitPrice } from '../inventoryPresentations/contract';
import Decimal from 'decimal.js';
import {createPresentationRuntime,presentationAuthority,validatePresentationCart} from '../inventoryPresentations/runtime';
import {presentationInventoryQuantity} from '../inventoryPresentations/selection';
import { assertV3ReservationSource, assertV3ReservationLines, validateV3ReservationPricing } from './LargeMasterSyncV3ReservationAuthority';
import {requiresProductStockAvailability} from '../../utils/productStockPolicy';
import { v3TaxSemantics } from './LargeMasterSyncV3StockAuthority';
import { db } from '../../utils/db';
import { readV3RetainedCheckout, assertV3RetainedLine, type V3RetainedContext, type V3RetainedReference } from './LargeMasterSyncV3RetainedCheckout';
import { v3StockSource, sameV3StockAuthority, v3RetainedLineFingerprint, v3RefundAnchor } from './LargeMasterSyncV3StockAuthority';
import { assertLargeMasterSyncV3NativeAndroid } from './LargeMasterSyncV3Platform';
import type { BusinessConfig, CartItem, Product, ProductVariant, TaxDefinition, V3SaleAuthorityStamp, Transaction } from '../../types';
import { dbAdapter } from '../db';
import { LARGE_MASTER_SYNC_V3_CANDIDATE_ENABLED } from './LargeMasterSyncV3Authority';
import { LARGE_MASTER_SYNC_V3_CANARY } from './LargeMasterSyncV3Canary';
import { readOperationalTerminalBinding } from './OperationalTerminalConfig';
import { readLargeMasterSyncV3BoundIdentity, validatedLargeMasterSyncV3ErpSyncBase, type LargeMasterSyncV3BoundIdentity } from './LargeMasterSyncV3BoundTransport';
import { isDegradableOfflineIdentityFailure } from '../fiscal/OfflineFiscalFailurePolicy';
import { prepareLargeMasterSyncV3Candidate, prepareLargeMasterSyncV3CatalogOnly, prepareLargeMasterSyncV3UnusedBaseline, isLargeMasterSyncV3Stale, type LargeMasterSyncV3CandidateReady } from './LargeMasterSyncV3Candidate';
import { LargeMasterSyncV3Runtime } from './LargeMasterSyncV3Runtime';
import { LargeMasterSyncV3OperationalCatalog } from './LargeMasterSyncV3OperationalCatalog';
import { buildLargeMasterSyncV3CheckoutFiscalInput } from './LargeMasterSyncV3CheckoutAuthority';
import { LargeMasterSyncV3Error, type LargeMasterSyncV3Store, type LargeMasterSyncV3InventoryAuthority, type LargeMasterSyncV3IdentityReadContext } from './LargeMasterSyncV3Types';
import { requiresV3SaleAvailability, type V3FinancialIntent } from './LargeMasterSyncV3RefundAuthority';
import type { DurableDocumentMutation } from '../db/DatabaseAdapter';
import { validateV3PinnedLineSource } from './LargeMasterSyncV3LineSource';
import { assertV3TariffConversion } from './LargeMasterSyncV3TariffFx';
import { largeMasterSyncV3DownloadOrigin } from './LargeMasterSyncV3DownloadOrigin';
import { createLargeMasterSyncV3SessionCoordinator } from './LargeMasterSyncV3SetupCompletion';
import type { LargeMasterSyncV3Metric } from './LargeMasterSyncV3Client';

import { v3BindingKey } from './LargeMasterSyncV3BindingKey';
export { v3BindingKey } from './LargeMasterSyncV3BindingKey';

export const v3InventoryBaselineKey = (binding: string, stamp: V3SaleAuthorityStamp): string =>
  JSON.stringify([binding, v3StockSource(stamp).syncId, v3StockSource(stamp).syncVersion, stamp.inventoryVersion, stamp.inventoryCursor]);

export type V3CodeMatch = { product: Product; quantity: number; price: number; modifiers: string[];
  selectedVariant?: ProductVariant; variantInfo?: string };

/** A credit note was issued with a tax classification that the current master no longer declares. */
export type V3TaxClassificationNotice = { taxId: string; before: string; after: string | null };

// Only scope comparisons use this projection. Legacy layouts still go through the full decoder.
const readOperationalConfigScope = (source: 'open' | 'identity' | 'acquire' | 'publish' | 'assertCurrent') =>
  measureSettingsReturnQa(`v3.authority.configScope.${source}`, async (): Promise<V3OperationalAuthorityConfig> =>
    await dbAdapter.readV3OperationalAuthorityConfig?.() ?? await db.get('config') as unknown as BusinessConfig);

const configContextFlights = new Map<string, Promise<LargeMasterSyncV3OperationalSession>>();
const errorCode=(error:unknown)=>(error as {code?:string})?.code||(error instanceof Error?error.message:String(error));
/** The fiscal guard can be unavailable offline while the terminal identity is still perfectly readable
 * from the persisted config. This fallback NEVER authorizes issuance: the fiscal checkout keeps its own
 * fail-closed reserve, so the catalog/UI can stay usable with a warning instead of a fatal banner. */
const offlineIdentityFallback=(config:BusinessConfig|null|undefined):V3LocalOperationalIdentity|null=>{
 if(!config?.terminals?.length)return null;
 const target=resolveSyncTarget();
 if(target.kind!=='ERP_ACTIVE'||target.useLocalTarget||!target.baseUrl)return null;
 const terminal=config.terminals.find(row=>String(row.config?.erpTerminalId||row.id)===String(target.terminalId));
 const binding=terminal?.config?.erpBinding,deviceId=terminal?.config?.currentDeviceId;
 if(!binding?.tenantId||!binding.companyId||!binding.storeId||!deviceId)return null;
 try{return {tenantId:binding.tenantId,terminalId:String(target.terminalId),deviceId,erpSyncBaseUrl:validatedLargeMasterSyncV3ErpSyncBase(target.baseUrl)};}catch{return null;}
};

/** One bound, immutable baseline. ACK never removes local stock movements. */
export class LargeMasterSyncV3OperationalSession {
  private constructor(
    readonly ready: LargeMasterSyncV3CandidateReady,
    readonly binding: string,
    private readonly store: LargeMasterSyncV3Store,
    private readonly v3BaseUrl: string,
    private readonly identity: V3LocalOperationalIdentity,
    private offlineAuthority?:V3OfflineOperationalAuthority,
    private readonly expectedConfigScope?:string,
    private readonly setupCredentialGuard?:string,
    /** Set when the catalog opened with the configured local identity because the fiscal guard could not
     * be read offline. It is a warning for the cashier, never an authorization to emit. */
    readonly offlineDegradedNotice?:string,
  ) {}

  async trackingOwner(){
    await this.assertCurrent();
    const {terminal}=v3OperationalConfigContext(await db.get('config') as unknown as BusinessConfig,this.identity),erp=terminal.config.erpBinding;
    if(!erp?.companyId||!erp.storeId)throw Error('TRACKING_OWNER_REQUIRED');
    return {tenantId:this.identity.tenantId,companyId:erp.companyId,storeId:erp.storeId,terminalId:this.identity.terminalId,deviceId:this.identity.deviceId};
  }

  static async open(refresh = false, metric?: (metric: LargeMasterSyncV3Metric) => void, cachedOnly = false): Promise<LargeMasterSyncV3OperationalSession> {
    const observe = (event: LargeMasterSyncV3Metric) => { try { metric?.(event); } catch { /* Observer only. */ } };
    if (!LARGE_MASTER_SYNC_V3_CANDIDATE_ENABLED || LARGE_MASTER_SYNC_V3_CANARY) {
      throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_BUILD_REQUIRED');
    }
    assertLargeMasterSyncV3NativeAndroid();
    const v3BaseUrl = largeMasterSyncV3DownloadOrigin();
    let identity:V3LocalOperationalIdentity,offlineAuthority:V3OfflineOperationalAuthority|undefined;
    let offlineDegradedNotice:string|undefined;
    try{identity=readLargeMasterSyncV3BoundIdentity();}catch(error){try{offlineAuthority=await readOfflineV3OperationalAuthority();identity=offlineAuthority.identity;}catch(offlineError){const code=errorCode(offlineError);const fallback=isDegradableOfflineIdentityFailure(code)?offlineIdentityFallback(await db.get('config') as unknown as BusinessConfig):null;if(!fallback)throw offlineError;identity=fallback;offlineDegradedNotice=code;}}
    const binding = v3BindingKey(identity, v3BaseUrl);
    const credentialGuard = readOperationalTerminalBinding();
    await dbAdapter.connect();
    const configScope = (config: V3OperationalAuthorityConfig) => v3OperationalConfigContext(config, identity).scope;
    const expectedScope = configScope(await readOperationalConfigScope('open'));
    const assertIdentity = async (owned?: LargeMasterSyncV3IdentityReadContext) => {
      const currentScope=configScope(owned ? await owned.readConfig() : await readOperationalConfigScope('identity'));
      if(largeMasterSyncV3DownloadOrigin()!==v3BaseUrl)throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED',undefined,false,'ORIGIN');
      if (currentScope !== expectedScope) {
        throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED', undefined, false, v3ConfigScopeChangeReason(expectedScope, currentScope));
      }
      try{if(JSON.stringify(readLargeMasterSyncV3BoundIdentity())!==JSON.stringify(identity)||readOperationalTerminalBinding()!==credentialGuard)throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED',undefined,false,'CREDENTIAL');}
      catch(error){
        // Download/activation owns its SQL connection and retains live transport authority.
        if(owned)throw error;
        let local:V3OfflineOperationalAuthority;try{local=await readOfflineV3OperationalAuthority();}catch{
          // The degraded local identity was already checked against the config scope above; it may only
          // keep the catalog open, so it is accepted here without granting fiscal authority.
          if(offlineDegradedNotice&&v3BindingKey(identity,v3BaseUrl)===binding)return;
          throw error;
        }
        if(v3BindingKey(local.identity,v3BaseUrl)!==binding)throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
        offlineAuthority=local;
      }
    };
    await assertIdentity();
    const store = dbAdapter.masterSyncV3Store;
    if (!store?.getOperationalOwner || !store.setOperationalOwner || !store.getLocalInventoryDelta) {
      throw new LargeMasterSyncV3Error('SYNC_V3_NATIVE_STORE_UNAVAILABLE');
    }
    let ready: LargeMasterSyncV3CandidateReady | null = null;
    const runtime = await LargeMasterSyncV3Runtime.open(store);
    const owner = await store.getOperationalOwner();
    if (owner && owner.binding !== binding) throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
    // Restarting the POS must pick up a newer master (version or cursors) without a manual action.
    // The probe reuses the server session, so it is cheap and never downloads datasets.
    if (!refresh && !cachedOnly && !offlineAuthority && runtime && owner) {
      if (await isLargeMasterSyncV3Stale(store, v3BaseUrl, observe)) {
        observe({ event: 'setup_phase', phase: 'stale_master_detected' });
        refresh = true;
      }
    }
    if (!refresh && runtime && (runtime.version.contractVersion || 1) >= 2 && owner?.binding === binding
      && owner.syncId === runtime.version.syncId && owner.syncVersion === runtime.version.syncVersion) {
      const inventory = await runtime.getInventorySnapshotVersion();
      if (inventory) {
        const anchor = await store.getInventoryAuthority?.();
        ready = { runtime, inventoryVersion: inventory.version, inventoryCursor: inventory.cursor,
          ...(anchor && (anchor.syncId !== runtime.version.syncId || anchor.syncVersion !== runtime.version.syncVersion)
            ? { inventorySyncId: anchor.syncId, inventorySyncVersion: anchor.syncVersion } : {}) };
      }
    }
    if(!ready&&offlineAuthority)throw new LargeMasterSyncV3Error('SYNC_V3_OFFLINE_CACHED_RUNTIME_REQUIRED');
    if (!ready && cachedOnly) throw new LargeMasterSyncV3Error('SYNC_V3_OFFLINE_CACHED_RUNTIME_REQUIRED');
    if (!ready) {
      const anchor = await store.getInventoryAuthority?.();
      const catalogOnly = Boolean(refresh && runtime && owner?.binding === binding && anchor);
      if (catalogOnly) {
        try { ready = await prepareLargeMasterSyncV3CatalogOnly(store, v3BaseUrl, binding, observe, undefined, assertIdentity); }
        catch (error) {
          if (!(error instanceof LargeMasterSyncV3Error) || error.code !== 'SYNC_V3_CATALOG_SEMANTICS_CHANGED') throw error;
          try {
            ready = await prepareLargeMasterSyncV3UnusedBaseline(store, v3BaseUrl,
              { expectedCatalog: runtime!.version, inventory: anchor!, binding, assertIdentity }, observe);
          } catch (blocked) {
            if (blocked instanceof LargeMasterSyncV3Error && blocked.code === 'SYNC_V3_BASELINE_MIGRATION_REQUIRED') {
              blocked.baselineMigration = { ...blocked.baselineMigration, change: error.baselineMigration?.change };
            }
            throw blocked;
          }
        }
      } else ready = await prepareLargeMasterSyncV3Candidate(store, v3BaseUrl, observe);
      await assertIdentity();
      observe({ event: 'setup_phase', phase: 'owner' });
      if (!catalogOnly) await store.setOperationalOwner(ready.runtime.version, binding);
    } else {
      observe({ event: 'setup_phase', phase: 'cached' });
    }
    return new LargeMasterSyncV3OperationalSession(ready, binding, store, v3BaseUrl, identity,offlineAuthority,expectedScope,credentialGuard,offlineDegradedNotice);
  }

  /** Renew only the UI read context. Never downloads, changes the old session, or retries a sale. */
  static async acquireConfigContext(config: BusinessConfig, localTerminalId: string): Promise<LargeMasterSyncV3OperationalSession> {
    const requested = v3OperationalConfigContext(config, { localTerminalId });
    const readAuthority = async () => {
      const guard = readOperationalTerminalBinding();
      const origin = largeMasterSyncV3DownloadOrigin();
      let identity: V3LocalOperationalIdentity, mode: 'bound' | 'offline';
      try { identity = readLargeMasterSyncV3BoundIdentity(); mode = 'bound'; }
      catch {
        try { identity = (await readOfflineV3OperationalAuthority()).identity; mode = 'offline'; }
        catch (offlineError) {
          // Same non-blocking fallback as `open`: only a local session/transport/reserve-reconciliation
          // fault may open the catalog; the fiscal identity itself is never relaxed here.
          const code = errorCode(offlineError);
          const fallback = isDegradableOfflineIdentityFailure(code) ? offlineIdentityFallback(config) : null;
          if (!fallback) throw offlineError;
          identity = fallback; mode = 'offline';
        }
      }
      const proof = readOperationalCatalogBindingProof();
      const canonical = v3OperationalConfigContext(config, { localTerminalId, ...identity });
      if (!proof || proof.companyId !== canonical.terminal.config.erpBinding?.companyId
        || canonical.terminal.config.erpBinding?.tenantId !== identity.tenantId
        || proof.tenantId !== identity.tenantId || proof.terminalId !== identity.terminalId
        || proof.deviceId !== identity.deviceId || guard !== readOperationalTerminalBinding()
        || origin !== largeMasterSyncV3DownloadOrigin()) throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
      return { guard, origin, identity, proof, mode };
    };
    const authority = await readAuthority();
    const key = JSON.stringify([requested.scope, localTerminalId, authority]);
    let pending = configContextFlights.get(key);
    if (!pending) {
      pending = (async () => {
        const persisted = await readOperationalConfigScope('acquire');
        if (v3OperationalConfigContext(persisted, { localTerminalId, ...authority.identity }).scope !== requested.scope)
          throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
        await dbAdapter.connect();
        const store = dbAdapter.masterSyncV3Store;
        const readCached = async () => {
          const runtime = await store?.getActiveRuntimeVersion();
          const owner = await store?.getOperationalOwner?.();
          const inventory = runtime && await store?.getInventorySnapshotVersion(runtime);
          if (!runtime || (runtime.contractVersion || 1) < 2 || !owner || !inventory
            || owner.binding !== v3BindingKey(authority.identity, authority.origin)
            || owner.syncId !== runtime.syncId || owner.syncVersion !== runtime.syncVersion)
            throw new LargeMasterSyncV3Error('SYNC_V3_OFFLINE_CACHED_RUNTIME_REQUIRED');
          return JSON.stringify([runtime, owner, inventory, await store?.getInventoryAuthority?.()]);
        };
        const cached = await readCached();
        const session = await LargeMasterSyncV3OperationalSession.open(false, undefined, true);
        if (await readCached() !== cached) throw new LargeMasterSyncV3Error('SYNC_V3_RUNTIME_VERSION_CHANGED');
        if (session.expectedConfigScope !== requested.scope || JSON.stringify(await readAuthority()) !== JSON.stringify(authority))
          throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
        session.assertSetupIdentity();
        await session.assertCurrent();
        const assertPublicationAuthority = async () => {
          if (JSON.stringify(await readAuthority()) !== JSON.stringify(authority)) throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
          const current = await readOperationalConfigScope('publish');
          if (v3OperationalConfigContext(current, { localTerminalId, ...authority.identity }).scope !== requested.scope)
            throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
          if (await readCached() !== cached) throw new LargeMasterSyncV3Error('SYNC_V3_RUNTIME_VERSION_CHANGED');
          session.assertSetupIdentity();
        };
        // Cached reads may overlap startup preparation. Revalidate the complete authority
        // before capturing a fresh publication generation; never retry a financial action.
        for (let attempt = 0; ; attempt++) {
          await assertPublicationAuthority();
          const generation = getLargeMasterSyncV3OperationalSession.captureConfigContext();
          try {
            await getLargeMasterSyncV3OperationalSession.publishConfigContext(session, generation, assertPublicationAuthority);
            break;
          } catch (error) {
            if (attempt >= 2 || (error as { code?: string }).code !== 'SYNC_V3_UI_CONTEXT_CHANGED') throw error;
            // A refresh owns publication until its shared flight finishes. Immediate
            // retries only exhaust the budget while SQLite is still being checked.
            // Await that owner, then revalidate all authority above before publishing.
            try { await getLargeMasterSyncV3OperationalSession.waitForPendingContext(); }
            catch (pendingError) {
              if ((pendingError as { code?: string }).code !== 'SYNC_V3_UI_CONTEXT_CHANGED') throw pendingError;
            }
          }
        }
        return session;
      })();
      configContextFlights.set(key, pending);
      void pending.finally(() => { if (configContextFlights.get(key) === pending) configContextFlights.delete(key); }).catch(() => undefined);
    }
    return pending;
  }

  needsSessionRenewal(): boolean {
    if (this.setupCredentialGuard === readOperationalTerminalBinding()) return false;
    try {
      const current = readLargeMasterSyncV3BoundIdentity();
      return v3BindingKey(current, largeMasterSyncV3DownloadOrigin()) === this.binding;
    } catch {
      return false;
    }
  }

  async assertCurrent(add?: { trace: PosInteractionTrace; recheck?: boolean }): Promise<void> {
    await this.readCurrentAuthority(add);
  }

  private async readCurrentAuthority(
    add?: { trace: PosInteractionTrace; recheck?: boolean },
    expectedInventory?: LargeMasterSyncV3InventoryAuthority,
  ): Promise<LargeMasterSyncV3InventoryAuthority | undefined> {
    assertLargeMasterSyncV3NativeAndroid();
    try{
      const current=readLargeMasterSyncV3BoundIdentity();
      if(v3BindingKey(current,this.v3BaseUrl)!==this.binding||current.syncToken!==this.identity.syncToken)throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
      this.offlineAuthority=undefined;
    }catch(error){
      let local:V3OfflineOperationalAuthority;try{local=await readOfflineV3OperationalAuthority();}catch(offlineError){
        // A degraded session keeps the catalog alive: report the local reserve reason (which the POS
        // degrades to a warning only when a valid reserve exists) instead of the transport error.
        if(this.offlineDegradedNotice&&isDegradableOfflineIdentityFailure(errorCode(offlineError)))throw offlineError;
        throw error;
      }
      if(v3BindingKey(local.identity,largeMasterSyncV3DownloadOrigin())!==this.binding)throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
      this.offlineAuthority=local;
    }
    const assertConfig = (config: V3OperationalAuthorityConfig) => {
      try {
        const currentScope = v3OperationalConfigContext(config, this.identity).scope;
        if (currentScope !== this.expectedConfigScope) {
          const reason = v3ConfigScopeChangeReason(this.expectedConfigScope!, currentScope);
          throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED', undefined, false, reason);
        }
      } catch (error) {
        if (add) markSettingsReturnV3Failure(add.recheck ? 'add-recheck-config' : 'add-initial-config', error);
        throw error;
      }
    };
    const readSnapshot = async (): ReturnType<NonNullable<LargeMasterSyncV3Store['readOperationalSnapshot']>> => this.store.readOperationalSnapshot
      ? this.store.readOperationalSnapshot(this.ready.runtime.version)
      : {
        active: await this.store.getActiveRuntimeVersion(),
        inventory: await this.ready.runtime.getInventorySnapshotVersion(),
        owner: await this.store.getOperationalOwner!(),
      };
    const readAuthority = async () => {
      const scopeRequired = this.expectedConfigScope !== undefined;
      const stage = add?.recheck ? 'ADD_RECHECK' : 'ADD_AUTHORITY';
      if (scopeRequired && add && dbAdapter.readV3OperationalAuthority) {
        return dbAdapter.readV3OperationalAuthority(this.ready.runtime.version, assertConfig,
          point => markInteractionStage(add.trace, `${stage}_${point}`));
      }

      if (scopeRequired) {
        const checkConfig = async () => {
          assertConfig(await readOperationalConfigScope('assertCurrent'));
        };
        if (add) await measureInteractionStage(add.trace, `${stage}_CONFIG_START`, `${stage}_CONFIG_END`, checkConfig);
        else await checkConfig();
      }
      return add ? measureInteractionStage(add.trace, `${stage}_SNAPSHOT_START`, `${stage}_SNAPSHOT_END`, readSnapshot)
        : readSnapshot();
    };
    const { active, inventory, owner, inventoryAuthority } = await readAuthority();
    if (active?.syncId !== this.ready.runtime.version.syncId
      || active.syncVersion !== this.ready.runtime.version.syncVersion
      || inventory?.version !== this.ready.inventoryVersion || inventory.cursor !== this.ready.inventoryCursor
      || owner?.binding !== this.binding || owner.syncId !== active.syncId || owner.syncVersion !== active.syncVersion) {
      throw new LargeMasterSyncV3Error('SYNC_V3_RUNTIME_VERSION_CHANGED');
    }
    if (expectedInventory && (!inventoryAuthority || inventoryAuthority.syncId !== expectedInventory.syncId
      || inventoryAuthority.syncVersion !== expectedInventory.syncVersion
      || inventoryAuthority.version !== expectedInventory.version || inventoryAuthority.cursor !== expectedInventory.cursor)) {
      throw new LargeMasterSyncV3Error('SYNC_V3_RUNTIME_VERSION_CHANGED');
    }
    return inventoryAuthority ?? undefined;
  }

  /** Pairing-only synchronous guard. Raw credentials/profile include the captured company/tenant/device/token.
   * Never call async identity recovery or a DB getter while the native CAS owns its writer lane. */
  assertSetupIdentity(): void {
    assertLargeMasterSyncV3NativeAndroid();
    if (this.setupCredentialGuard === undefined
      || readOperationalTerminalBinding() !== this.setupCredentialGuard
      || largeMasterSyncV3DownloadOrigin() !== this.v3BaseUrl) {
      throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
    }
  }

  assertFinancialOfflineAuthority(transaction:Transaction):void {
    if(!this.offlineAuthority)return;
    if((!transaction.fiscalOfflineLeaseId&&!transaction.fiscalAllocationAuthorizationId)||!transaction.fiscalWorkflowCheckoutId||transaction.documentType!=='TICKET'
      ||!transaction.items.length||transaction.items.some(line=>line.quantity<=0||line.articleFormat&&transaction.inventoryEffectsContract!=='WAREHOUSE_RESERVATION_V1'))throw new LargeMasterSyncV3Error('SYNC_V3_OFFLINE_FINANCIAL_AUTHORITY_REQUIRED');
    const recovery=this.offlineAuthority.recovery;if(!recovery)return;
    let cart:any;try{cart=JSON.parse(recovery.cartIdentity);}catch{throw new LargeMasterSyncV3Error('SYNC_V3_OFFLINE_FINANCIAL_AUTHORITY_REQUIRED');}
    if(transaction.id!==recovery.transactionId||transaction.fiscalWorkflowCheckoutId!==recovery.checkoutId||(recovery.authorizationId?transaction.fiscalAllocationAuthorizationId!==recovery.authorizationId:transaction.fiscalOfflineLeaseId!==recovery.leaseId)
      ||(cart.customerId||null)!==(transaction.customerId||null)||cart.fiscalType!==transaction.ncfType
      ||JSON.stringify(cart.fiscalSaleContext)!==JSON.stringify(transaction.fiscalSaleContext)
      ||!Array.isArray(cart.items)||cart.items.length!==transaction.items.length||transaction.items.some(line=>{
        const originals=cart.items.filter((old:CartItem)=>old.id===line.id&&old.cartId===line.cartId);
        return originals.length!==1||originals[0].quantity!==line.quantity||v3RetainedLineFingerprint(originals[0])!==v3RetainedLineFingerprint(line);
      })||transaction.payments.length!==recovery.paymentIds.length||transaction.payments.some(payment=>!recovery.paymentIds.includes(payment.id)))throw new LargeMasterSyncV3Error('SYNC_V3_OFFLINE_FINANCIAL_AUTHORITY_REQUIRED');
  }

  async catalog(tariffId: string, warehouseId: string) {
    await this.assertCurrent();
    return LargeMasterSyncV3OperationalCatalog.open(this.ready, tariffId, warehouseId);
  }

  /** Catalog read for callers that just ran assertCurrent themselves (one set of identity reads). */
  private catalogAfterAssert(tariffId: string, warehouseId: string) {
    return LargeMasterSyncV3OperationalCatalog.open(this.ready, tariffId, warehouseId);
  }

  async projectConfig(config: BusinessConfig): Promise<BusinessConfig> {
    const [tariffs, sourceTaxes] = await Promise.all([
      this.ready.runtime.getOperationalTariffs(), this.ready.runtime.getOperationalTaxes(),
    ]);
    return this.projectConfigRows(config, tariffs, sourceTaxes);
  }

  /** A credit note repeats the issued document: its tax photo is the ticket's generation, never today's. */
  async projectRefundConfig(config: BusinessConfig, stamp: V3SaleAuthorityStamp, lines: CartItem[] = []): Promise<BusinessConfig> {
    await this.assertCurrent();
    const source = { syncId: stamp.syncId, syncVersion: stamp.syncVersion };
    if (!source.syncId || !Number.isSafeInteger(source.syncVersion)) {
      throw new LargeMasterSyncV3Error('SYNC_V3_STOCK_AUTHORITY_INVALID');
    }
    const [tariffs, sourceTaxes] = await Promise.all([
      this.store.getOperationalTariffs({ ...source, contractVersion: 2 }),
      this.store.getOperationalTaxes({ syncId: source.syncId, syncVersion: source.syncVersion, contractVersion: 2 }),
    ]);
    if (!Array.isArray(sourceTaxes)) {
      throw new LargeMasterSyncV3Error('SYNC_V3_RETAINED_OWNER_REQUIRED');
    }
    // A retained ticket can contain catalog generations sharing one inventory anchor.
    // Collect the taxes actually used in each generation; the first line's table may not
    // contain a tax introduced for an article added later to that same ticket.
    if (lines.length) {
      const epochs = new Map<string, Promise<Record<string, unknown>[]>>();
      epochs.set(JSON.stringify([source.syncId, source.syncVersion]), Promise.resolve(sourceTaxes));
      const used = new Map<string, Record<string, unknown>>();
      for (const line of lines) {
        const row = line.v3SaleAuthority;
        if (!row || !Array.isArray(line.appliedTaxIds)) throw new LargeMasterSyncV3Error('SYNC_V3_LINE_INVALID');
        const key = JSON.stringify([row.syncId, row.syncVersion]);
        if (!epochs.has(key)) epochs.set(key, this.store.getOperationalTaxes({ syncId: row.syncId, syncVersion: row.syncVersion, contractVersion: 2 }));
        const taxes = await epochs.get(key)!;
        for (const id of line.appliedTaxIds) {
          const matches = taxes.filter(tax => tax.id === id);
          if (matches.length !== 1) throw new LargeMasterSyncV3Error('SYNC_V3_TAX_UNAVAILABLE');
          const previous = used.get(id);
          // Conflicting ORIGINAL definitions cannot share a single financial tax identity.
          // This is distinct from harmless drift against today's master.
          if (previous && v3TaxSemantics(previous) !== v3TaxSemantics(matches[0])) {
            throw new LargeMasterSyncV3Error('SYNC_V3_RETAINED_TAX_CLASSIFICATION_CHANGED');
          }
          used.set(id, matches[0]);
        }
      }
      return this.projectConfigRows(config, tariffs, [...used.values()]);
    }
    return this.projectConfigRows(config, tariffs, sourceTaxes);
  }

  private projectConfigRows(config: BusinessConfig, tariffs: Awaited<ReturnType<LargeMasterSyncV3Runtime['getOperationalTariffs']>>,
    sourceTaxes: Record<string, unknown>[]): BusinessConfig {
    const taxes: TaxDefinition[] = sourceTaxes.map((row: any) => {
      const type = row.type === 'SALES' ? 'VAT' : row.type;
      if (!['VAT', 'SERVICE_CHARGE', 'EXEMPT'].includes(String(type)) || typeof row.rate !== 'number'
        || !Number.isFinite(row.rate) || row.rate < 0 || row.rate > 1) {
        throw new LargeMasterSyncV3Error('SYNC_V3_TAX_INVALID');
      }
      return { id: String(row.id), code: typeof row.code === 'string' ? row.code : undefined,
        name: String(row.name), rate: row.rate, active: row.active !== false, type: type as TaxDefinition['type'] };
    });
    return { ...config, taxes, taxRate: 0, tariffs: tariffs.map(row => {
      if (typeof row.taxIncluded !== 'boolean') throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_UNAVAILABLE');
      return { ...row, id: String(row.id), name: String(row.name), taxIncluded: row.taxIncluded };
    }) as BusinessConfig['tariffs'] };
  }

  async withStock(product: Product, warehouseId: string): Promise<Product> {
    const stamp = product.v3SaleAuthority;
    if (!stamp) throw new LargeMasterSyncV3Error('SYNC_V3_CART_LEGACY_LINE');
    if(product.type==='SERVICE'||product.isInventoriable!==true||!requiresProductStockAvailability(product))return {...product,v3SaleAuthority:{...stamp,binding:this.binding,warehouseId}};
    const baseline=v3InventoryBaselineKey(this.binding,stamp);
    if(!this.store.getOperationalStockProjection&&!Number.isFinite(product.stock))throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    const projection=this.store.getOperationalStockProjection ? await this.store.getOperationalStockProjection(baseline,[product.id],warehouseId)
      : {mode:'LEGACY_DELTA' as const,quantities:{[product.id]:await this.store.getLocalInventoryDelta!(baseline,product.id,warehouseId)}};
    if(projection.mode==='RECONCILED_AVAILABLE'&&!Object.prototype.hasOwnProperty.call(projection.quantities,product.id))throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    const value=projection.quantities[product.id] ?? 0;
    if(!Number.isFinite(value)||projection.mode==='LEGACY_DELTA'&&!Number.isFinite(product.stock))throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    return { ...product, v3SaleAuthority: { ...stamp, binding: this.binding, warehouseId },
      stock:projection.mode==='RECONCILED_AVAILABLE'?value:product.stock+value,
      stockBalances:{...product.stockBalances,[warehouseId]:projection.mode==='RECONCILED_AVAILABLE'?value:(product.stockBalances?.[warehouseId] || 0)+value} };
  }

  async withStocks(products: Product[], warehouseId: string): Promise<Product[]> {
    if (!products.length) return [];
    const stamp = products[0].v3SaleAuthority;
    if (!stamp) throw new LargeMasterSyncV3Error('SYNC_V3_NATIVE_STORE_UNAVAILABLE');
    const checked=products.filter(p=>p.type!=='SERVICE'&&p.isInventoriable===true&&requiresProductStockAvailability(p));
    if(checked.length&&!this.store.getOperationalStockProjection&&(!this.store.getLocalInventoryDeltas||checked.some(p=>!Number.isFinite(p.stock))))throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    const baseline=v3InventoryBaselineKey(this.binding,stamp);
    const projection=checked.length ? this.store.getOperationalStockProjection
      ? await this.store.getOperationalStockProjection(baseline,checked.map(p=>p.id),warehouseId)
      : {mode:'LEGACY_DELTA' as const,quantities:await this.store.getLocalInventoryDeltas!(baseline,checked.map(p=>p.id),warehouseId)}
      : {mode:'LEGACY_DELTA' as const,quantities:{}};
    if(projection.mode==='RECONCILED_AVAILABLE'&&checked.some(p=>!Object.prototype.hasOwnProperty.call(projection.quantities,p.id)))throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    if(Object.values(projection.quantities).some(d=>!Number.isFinite(d))||projection.mode==='LEGACY_DELTA'&&checked.some(p=>!Number.isFinite(p.stock)))throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    return products.map(product => {
      const value=projection.quantities[product.id] ?? 0;
      const absolute=projection.mode==='RECONCILED_AVAILABLE'&&Object.prototype.hasOwnProperty.call(projection.quantities,product.id);
      return {...product,v3SaleAuthority:{...product.v3SaleAuthority!,binding:this.binding,warehouseId},
        stock:absolute?value:product.stock+value,
        stockBalances:{...product.stockBalances,[warehouseId]:absolute?value:(product.stockBalances?.[warehouseId] || 0)+value}};
    });
  }

  async validate(config: BusinessConfig, lines: CartItem[], tariffId: string, warehouseId: string,
    intent: V3FinancialIntent = 'SALE', onValidatedSource?: (line: CartItem, source: Product) => void, reference?: V3RetainedReference, fiscalDeliveryOnly = false,
    onTaxClassificationChanged?: (notice: V3TaxClassificationNotice) => void, addTrace?: PosInteractionTrace): Promise<V3RetainedContext | undefined> {
    let initialInventory: LargeMasterSyncV3InventoryAuthority | undefined;
    if (addTrace) initialInventory = await measureInteractionStage(addTrace, 'ADD_AUTHORITY_START', 'ADD_AUTHORITY_END',
      () => this.readCurrentAuthority({ trace: addTrace }));
    else await this.assertCurrent();
    const prepare = <T>(step: 'ADD_PRESENTATION_PROOF' | 'ADD_RETAINED_SOURCE' | 'ADD_INVENTORY_ANCHOR' | 'ADD_CATALOG_OPEN', read: () => T | Promise<T>) =>
      addTrace ? measureInteractionStage(addTrace, `${step}_START`, `${step}_END`, read) : read();
    if (!lines.length) throw new LargeMasterSyncV3Error('SYNC_V3_CART_EMPTY');
    let presentationProof: Awaited<ReturnType<LargeMasterSyncV3OperationalSession['presentationProof']>>;
    if (!fiscalDeliveryOnly && lines.some(line => line.inventoryPresentation !== undefined)) {
      if (intent === 'REFUND') {
        // sourceFor verifies the retained ticket and ERP snapshot instead of repricing a return.
        if (!reference?.sealedReturnPreparation) throw Error('INVENTORY_PRESENTATION_SOURCE_REQUIRED_NOT_YET_SUPPORTED');
      } else {
        presentationProof = await prepare('ADD_PRESENTATION_PROOF', () => this.presentationProof(config, lines));
      }
    }
    const authority = lines[0].v3SaleAuthority;
    const refund = intent === 'REFUND';
    const sealedReturnPreparation = reference?.sealedReturnPreparation;
    // A credit note reverses the invoice as issued, so the ticket's own inventory authority is the
    // anchor. Only a sale/checkout has to match the live baseline.
    if (!authority || authority.binding !== this.binding || authority.warehouseId !== warehouseId
      || authority.tariffId !== tariffId
      || (!refund && (authority.inventoryVersion !== this.ready.inventoryVersion
        || authority.inventoryCursor !== this.ready.inventoryCursor))) throw new LargeMasterSyncV3Error('SYNC_V3_CART_MIXED_VERSION');
    const retained = await prepare('ADD_RETAINED_SOURCE', () => readV3RetainedCheckout(reference, refund));
    if (retained?.reservation) { assertV3ReservationSource(retained.reservation,this.binding,warehouseId); assertV3ReservationLines(retained.reservation,lines); validateV3ReservationPricing(retained.reservation,config); }
    const reusableInventory = !refund && !retained && !fiscalDeliveryOnly ? initialInventory : undefined;
    const anchor = await prepare('ADD_INVENTORY_ANCHOR', async () => {
      if (refund) return v3RefundAnchor(authority);
      if (reusableInventory) {
        markInteractionStage(addTrace, 'ADD_INVENTORY_ANCHOR_REUSED');
        return reusableInventory;
      }
      return await this.store.getInventoryAuthority?.() || {
        syncId: this.ready.inventorySyncId || this.ready.runtime.version.syncId,
        syncVersion: this.ready.inventorySyncVersion ?? this.ready.runtime.version.syncVersion,
        version: this.ready.inventoryVersion, cursor: this.ready.inventoryCursor,
      };
    });
    const currentCatalog = await prepare('ADD_CATALOG_OPEN', () => this.catalogAfterAssert(tariffId, warehouseId));
    // Reuse reads only inside this validation. Each line still checks its own authority and price.
    const currentArticles = new Map<string, ReturnType<typeof currentCatalog.get>>();
    // A previously issued source with no conversion must never acquire the current FX quote
    // retroactively. Neither a new sale nor an uncommitted retained cart can take this route.
    const historicalPriceAlreadyIssued = (line: CartItem) => (refund || fiscalDeliveryOnly) && !line.tariffConversion;
    const readCurrentArticle = (line: CartItem, trace?: PosInteractionTrace) => {
      const historical = historicalPriceAlreadyIssued(line);
      const key = JSON.stringify([line.id, historical]);
      let article = currentArticles.get(key);
      if (!article) {
        article = currentCatalog.get(line.id, trace, !!addTrace && !refund && !retained && !fiscalDeliveryOnly, historical);
        currentArticles.set(key, article);
      }
      return article;
    };
    const sourceCatalogs = new Map<string, LargeMasterSyncV3OperationalCatalog>();
    let currentTaxes: Promise<Record<string, unknown>[]> | undefined;
    const sourceTaxes = new Map<string, Promise<Record<string, unknown>[]>>();
    const sourceFor = async (line: CartItem, trace?: PosInteractionTrace) => {
      const stamp = line.v3SaleAuthority;
      if (!stamp || stamp.binding !== this.binding || stamp.warehouseId !== warehouseId || stamp.tariffId !== tariffId
        || stamp.taxIncluded !== authority.taxIncluded || !sameV3StockAuthority(stamp, anchor)) {
        throw new LargeMasterSyncV3Error('SYNC_V3_CART_MIXED_VERSION');
      }
      // A refund is authorized by the independently read original even when its catalog is still current.
      if (refund && sealedReturnPreparation) {
        if (!retained || sealedReturnPreparation.originalReference.transactionId !== retained.id) {
          throw new LargeMasterSyncV3Error('SYNC_V3_RETAINED_SOURCE_REQUIRED');
        }
        assertSealedReturnOriginalLine(retained.items, line, sealedReturnPreparation);
      } else if (refund) assertV3RetainedLine(line, retained, true);
      if (stamp.syncId === this.ready.runtime.version.syncId && stamp.syncVersion === this.ready.runtime.version.syncVersion) {
        return readCurrentArticle(line, trace);
      }
      if (!refund) assertV3RetainedLine(line, retained);
      // Delivery of an already committed invoice is distinct from a new sale/refund checkout.
      if (!fiscalDeliveryOnly) {
        const epoch = JSON.stringify([stamp.syncId,stamp.syncVersion]);
        if (!sourceTaxes.has(epoch)) sourceTaxes.set(epoch,this.store.getOperationalTaxes({ syncId: stamp.syncId, syncVersion: stamp.syncVersion, contractVersion: 2 }));
        const oldTaxes = await sourceTaxes.get(epoch)!;
        const newTaxes = await (currentTaxes ??= this.ready.runtime.getOperationalTaxes());
        for (const id of line.appliedTaxIds || []) {
          const old = oldTaxes.filter(row => row.id === id), current = newTaxes.filter(row => row.id === id);
          // The ticket's own generation must still classify its tax; otherwise the source is corrupt.
          if (old.length !== 1) throw new LargeMasterSyncV3Error('SYNC_V3_RETAINED_TAX_CLASSIFICATION_CHANGED');
          if (current.length === 1 && v3TaxSemantics(old[0]) === v3TaxSemantics(current[0])) continue;
          // A credit note mirrors the issued document: report the drift, never block the reversal.
          if (!refund) throw new LargeMasterSyncV3Error('SYNC_V3_RETAINED_TAX_CLASSIFICATION_CHANGED');
          // Readable on purpose: this text ends up in the ERP journal NOTA.
          const describe = (row?: Record<string, any>) => row
            ? `${String(row.type)} ${Math.round(Number(row.rate) * 1000) / 10}%${row.active === false ? ' (inactivo)' : ''}`
            : null;
          onTaxClassificationChanged?.({ taxId: id, before: describe(old[0])!, after: describe(current[0]) });
        }
      }
      const receipt = await this.store.getCatalogReceipt?.({ syncId: stamp.syncId, syncVersion: stamp.syncVersion }, this.binding);
      if (!receipt || !sameV3StockAuthority(stamp, receipt)) throw new LargeMasterSyncV3Error('SYNC_V3_RETAINED_OWNER_REQUIRED');
      const key = JSON.stringify([stamp.syncId, stamp.syncVersion]);
      if (!sourceCatalogs.has(key)) sourceCatalogs.set(key, await LargeMasterSyncV3OperationalCatalog.open({
        runtime: LargeMasterSyncV3Runtime.retained(this.store, { syncId: stamp.syncId, syncVersion: stamp.syncVersion, contractVersion: 2 }),
        inventoryVersion: anchor.version, inventoryCursor: anchor.cursor,
        inventorySyncId: anchor.syncId, inventorySyncVersion: anchor.syncVersion }, tariffId, warehouseId));
      return sourceCatalogs.get(key)!.get(line.id, trace, false, historicalPriceAlreadyIssued(line));
    };
    // Only an independently read retained account permits mixed source generations.
    const fiscalLines = retained ? lines.map(line => ({ ...line, v3SaleAuthority: authority })) : lines;
    buildLargeMasterSyncV3CheckoutFiscalInput(config, fiscalLines, authority, config.taxes || []);
    const demand = new Map<string, number>(),presentationItems=new Set(lines.filter(line=>line.inventoryPresentation!==undefined).map(line=>line.id));
    for (const line of lines) demand.set(line.id,presentationItems.has(line.id)?new Decimal(demand.get(line.id)||0).plus(Math.max(0,presentationInventoryQuantity(line))).toNumber():(demand.get(line.id)||0)+Math.max(0,line.quantity));
    for (const line of lines) {
      const stamp = line.v3SaleAuthority;
      const currentGeneration = stamp?.syncId === this.ready.runtime.version.syncId
        && stamp.syncVersion === this.ready.runtime.version.syncVersion;
      // Trace the first line's reads with the same route the validator already uses.
      const source = addTrace && addTrace.stages.ADD_CATALOG_READ_START === undefined
        ? await measureInteractionStage(addTrace, 'ADD_CATALOG_READ_START', 'ADD_CATALOG_READ_END', () => sourceFor(line, addTrace))
        : await sourceFor(line);
      const current = currentGeneration ? source : await readCurrentArticle(line);
      if (intent === 'SALE' && !current) throw new LargeMasterSyncV3Error('SYNC_V3_ARTICLE_UNAVAILABLE');
      if (!source || source.product.appliedTaxIds?.join('|') !== line.appliedTaxIds?.join('|')) {
        throw new LargeMasterSyncV3Error('SYNC_V3_ARTICLE_UNAVAILABLE');
      }
      let expectedConversion = source.product.tariffConversion;
      if(line.inventoryPresentation&&presentationProof){
        assertInventoryPresentationEligible(source.product);
        const master=JSON.parse(presentationProof.masters[line.inventoryPresentation.masterRevision]||'null');
        const base=master?.basePrices?.find((row:any)=>row.tariffId===tariffId);
        if(!base||!new Decimal(base.price).eq(expectedConversion?.sourceUnitPrice ?? source.product.price)||base.taxIncluded!==source.authority.taxIncluded)throw Error('INVENTORY_PRESENTATION_CATALOG_PRICE_CHANGED');
        if (expectedConversion) {
          const format = master.formats.find((row: { id: string }) => row.id === line.inventoryPresentation!.format.id);
          if (!format) throw Error('INVENTORY_PRESENTATION_CATALOG_PRICE_CHANGED');
          expectedConversion = { ...expectedConversion, sourceCommercialPrice: presentationUnitPrice(format, tariffId, master) };
        }
      } else if ((fiscalDeliveryOnly || (refund && sealedReturnPreparation)) && line.inventoryPresentation && expectedConversion && line.tariffConversion) {
        // The original sale fixed the commercial amount for delivery and sealed reversals.
        expectedConversion = { ...expectedConversion, sourceCommercialPrice: line.tariffConversion.sourceCommercialPrice };
      }
      if (expectedConversion && configuredFiscalBaseCurrency(config) !== 'DOP') throw Error('SYNC_V3_TARIFF_FX_BASE_REQUIRED');
      assertV3TariffConversion(line, expectedConversion, tariffId);
      validateV3PinnedLineSource(line, source.product, source.authority);
      onValidatedSource?.(line, source.product);
      if (!source.product.activeInWarehouses?.includes(warehouseId)) throw new LargeMasterSyncV3Error('SYNC_V3_WAREHOUSE_UNAVAILABLE');
      if (source.product.type !== 'SERVICE' && source.product.isInventoriable === true
        && requiresV3SaleAvailability(intent, source.product.operationalFlags?.trackInventory === true,
        source.product.operationalFlags?.allowNegativeStock === true)) {
        const stock = addTrace && addTrace.stages.ADD_STOCK_READ_START === undefined
          ? await measureInteractionStage(addTrace, 'ADD_STOCK_READ_START', 'ADD_STOCK_READ_END', () => this.withStock(source.product, warehouseId))
          : await this.withStock(source.product, warehouseId);
        if((demand.get(line.id) || 0)>stock.stock)throw new LargeMasterSyncV3Error('SYNC_V3_STOCK_INSUFFICIENT');
      }
    }
    if (addTrace) await measureInteractionStage(addTrace, 'ADD_RECHECK_START', 'ADD_RECHECK_END',
      () => this.readCurrentAuthority({ trace: addTrace, recheck: true }, reusableInventory));
    else await this.assertCurrent();
    return retained;
  }

  async presentationProof(config:BusinessConfig,lines:CartItem[]){
    if(!lines.some(line=>line.inventoryPresentation!==undefined))return;
    const terminal=config.terminals.find(row=>row.config.currentDeviceId===this.identity.deviceId&&(row.config.erpTerminalId||row.id)===this.identity.terminalId);
    if(!terminal)throw Error('INVENTORY_PRESENTATION_SCOPE_CHANGED');
    return validatePresentationCart(createPresentationRuntime(()=>presentationAuthority(config,terminal.id)),lines);
  }

  async stockRequirements(config: BusinessConfig, lines: CartItem[], warehouseId: string,
    intent: V3FinancialIntent): Promise<NonNullable<DurableDocumentMutation['v3StockRequirements']>> {
    if (intent === 'REFUND') return [];
    const catalog = await this.catalog(lines[0].v3SaleAuthority!.tariffId, warehouseId);
    const demands = new Map<string, number>();
    const baseItems=new Set(lines.filter(line=>line.inventoryPresentation||line.trackingData?.length).map(line=>line.id));
    const trackingItems=new Set(lines.filter(line=>line.trackingData?.length).map(line=>line.id));
    for (const line of lines) {
      if (line.quantity <= 0) throw new LargeMasterSyncV3Error('SYNC_V3_LINE_INVALID');
      const source = await catalog.get(line.id);
      if (!source) throw new LargeMasterSyncV3Error('SYNC_V3_ARTICLE_UNAVAILABLE');
      if (source.product.type !== 'SERVICE' && source.product.isInventoriable === true && requiresV3SaleAvailability(intent,
        source.product.operationalFlags?.trackInventory === true,
        source.product.operationalFlags?.allowNegativeStock === true)) {
        demands.set(line.id,baseItems.has(line.id)?new Decimal(demands.get(line.id)||0).plus(presentationInventoryQuantity(line)).toNumber():(demands.get(line.id)||0)+line.quantity);
      }
    }
    return [...demands].map(([productId, quantity]) => ({ productId, quantity, warehouseId,...(trackingItems.has(productId)?{quantityScale:6 as const}:baseItems.has(productId)?{quantityScale:4 as const}:{}),
      baseline: v3InventoryBaselineKey(this.binding, lines[0].v3SaleAuthority!) }));
  }
}

const readSessionScope = () => {
  const proof = readOperationalCatalogBindingProof();
  const origin = largeMasterSyncV3DownloadOrigin();
  try {
    const identity = readLargeMasterSyncV3BoundIdentity();
    return JSON.stringify([v3BindingKey(identity, origin), identity.syncToken, proof]);
  } catch {
    return JSON.stringify(['offline-observation', proof, resolveSyncTarget().baseUrl, origin]);
  }
};

const openCachedSession = (_refresh: boolean, metric?: (metric: LargeMasterSyncV3Metric) => void) =>
  LargeMasterSyncV3OperationalSession.open(false, metric, true);

export const isRecoverableV3SessionRead = (error: unknown): boolean => {
  const failure = error as Partial<LargeMasterSyncV3Error> | null;
  return failure?.code === 'SYNC_V3_UI_CONTEXT_CHANGED' || failure?.code === 'SYNC_V3_RUNTIME_VERSION_CHANGED'
    || (failure?.code === 'SYNC_V3_BINDING_CHANGED' && failure.bindingReason === 'CONFIG_SCOPE');
};

const cachedSessionRecovery = { openCached: openCachedSession, canReopen: isRecoverableV3SessionRead };
export const getLargeMasterSyncV3OperationalSession = createLargeMasterSyncV3SessionCoordinator(
  (refresh, metric) => LargeMasterSyncV3OperationalSession.open(refresh, metric),
  readSessionScope,
  cachedSessionRecovery,
);

/** Reversal path: reuse the active runtime and never negotiate a master. A credit note reverses a
 * document that was already issued, so refreshing the catalog must never decide whether it prints.
 * Its separate cache may reopen the active SQLite snapshot when the runtime or config moves. */
export const getLargeMasterSyncV3RetainedSession = createLargeMasterSyncV3SessionCoordinator(
  openCachedSession,
  readSessionScope,
  cachedSessionRecovery,
);

export const acquireLargeMasterSyncV3ConfigContext = (config: BusinessConfig, localTerminalId: string) =>
  LargeMasterSyncV3OperationalSession.acquireConfigContext(config, localTerminalId);
