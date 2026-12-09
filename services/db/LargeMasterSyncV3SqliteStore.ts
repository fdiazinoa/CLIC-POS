import { collectBaselineReferenceInventory, type BaselineReferenceInventoryOptions } from '../diagnostics/BaselineReferenceInventory';
import { describeV3BaselineChange } from '../sync/LargeMasterSyncV3MigrationDiagnostic';
import {readReconciledInventory} from '../articleFormats/inventoryJournal';
import { authorizeV3TaxClassification } from '../sync/LargeMasterSyncV3TaxClassification';
import { v3ArticleSemantics, v3TaxSemantics, v3TariffSemantics, v3VariantSemantics } from '../sync/LargeMasterSyncV3StockAuthority';
import type { LargeMasterSyncV3InventoryAuthority, LargeMasterSyncV3StagingReplacement, LargeMasterSyncV3CatalogTransition, LargeMasterSyncV3IdentityReadContext } from '../sync/LargeMasterSyncV3Types';
import { normalizeV3CategoryKey, type V3CategoryFilter, type V3OperationalCategory } from '../sync/LargeMasterSyncV3Categories';
import {
  LARGE_MASTER_SYNC_V3_DATASETS,
  LargeMasterSyncV3Error,
  type LargeMasterSyncV3Chunk,
  type LargeMasterSyncV3Dataset,
  type LargeMasterSyncV3Manifest,
  type LargeMasterSyncV3InventorySnapshot,
  type LargeMasterSyncV3Progress,
  type LargeMasterSyncV3RuntimeVersion,
  type LargeMasterSyncV3Store,
  type V3CatalogSaleRead, type V3CatalogSaleReadStage,
  type V3CatalogPageRequest, type V3CatalogPage, type V3ProductionCatalogRequest, type V3ProductionCatalogPage,
} from '../sync/LargeMasterSyncV3Types';
import { isLargeMasterSyncV3OperationalWindowHeld, reserveLargeMasterSyncV3BaselineMutation } from '../sync/LargeMasterSyncV3OperationGate';

type QueryResult = { values?: Array<Record<string, unknown>> };
type SQLiteStatement = { statement: string; values: unknown[] };
type SQLiteConnection = {
  execute(sql: string, transaction?: boolean): Promise<unknown>;
  executeSet?(set: SQLiteStatement[], transaction?: boolean, returnMode?: string): Promise<unknown>;
  query(sql: string, values?: unknown[]): Promise<QueryResult>;
  run(sql: string, values?: unknown[], transaction?: boolean): Promise<unknown>;
};
export type LargeMasterSyncV3WriteLock = <T>(operation: () => Promise<T>) => Promise<T>;
export type LargeMasterSyncV3SqliteFaultPoint =
  | 'apply_after_records'
  | 'apply_before_commit'
  | 'dataset_before_validate'
  | 'activation_after_pointer'
  | 'activation_after_inventory'
  | 'activation_after_owner';
export type LargeMasterSyncV3SqliteFaultHook = (
  point: LargeMasterSyncV3SqliteFaultPoint,
  context: Record<string, unknown>,
) => void | Promise<void>;

type RecordObject = Record<string, unknown>;
const CHUNK_SUB_BATCH_SIZE = 250;
const INVENTORY_SNAPSHOT_SQL = `SELECT i.sync_id, i.sync_version, i.inventory_version, i.cursor
      FROM master_v3_inventory_state i JOIN master_v3_state s ON s.singleton = 1
      WHERE i.singleton = 1
      AND (s.active_sync_id = i.sync_id AND s.active_version = i.sync_version
        AND s.active_sync_id = ? AND s.active_version = ? OR EXISTS (
        SELECT 1 FROM master_v3_catalog_owners r JOIN master_v3_operational_owner o ON o.singleton = 1
        WHERE r.sync_id = ? AND r.sync_version = ? AND r.binding = o.binding
        AND r.inventory_sync_id = i.sync_id AND r.inventory_sync_version = i.sync_version
        AND r.inventory_version = i.inventory_version AND r.inventory_cursor = i.cursor))`;
const object = (value: unknown): RecordObject => value && typeof value === 'object' && !Array.isArray(value)
  ? value as RecordObject : {};
const requiredId = (row: RecordObject, key: string): string => {
  const value = String(row[key] ?? '').trim();
  if (!value) throw new LargeMasterSyncV3Error('SYNC_V3_RECORD_INVALID', `Falta ${key}`);
  return value;
};
const optionalText = (value: unknown): string | null => value == null || String(value).trim() === ''
  ? null : String(value);
const booleanInt = (value: unknown): number => value === false ? 0 : 1;
const finiteNumber = (value: unknown, key: string): number => {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new LargeMasterSyncV3Error('SYNC_V3_RECORD_INVALID', `${key} inválido`);
  return number;
};
const now = () => new Date().toISOString();
const rows = (result: QueryResult): Array<Record<string, unknown>> => Array.isArray(result.values) ? result.values : [];
const first = (result: QueryResult): Record<string, unknown> | null => rows(result)[0] || null;
const operationalRecord = (row: RecordObject): RecordObject => {
  if (typeof row.record_json !== 'string') throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_RECORD_MISSING');
  try {
    const parsed: unknown = JSON.parse(row.record_json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_RECORD_INVALID');
    }
    return parsed as RecordObject;
  } catch {
    throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_RECORD_INVALID');
  }
};
const requireOperationalVersion = (runtime: LargeMasterSyncV3RuntimeVersion): void => {
  if ((runtime.contractVersion || 1) < 2) throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_CONTRACT_REQUIRED');
};

export class LargeMasterSyncV3SqliteStore implements LargeMasterSyncV3Store {
  constructor(
    private readonly connection: () => SQLiteConnection,
    private readonly writeLock: LargeMasterSyncV3WriteLock,
    private readonly fault?: LargeMasterSyncV3SqliteFaultHook,
    private readonly readOwnedConfig?: LargeMasterSyncV3IdentityReadContext['readConfig'],
  ) {}

  async readBaselineReferenceInventory(options: BaselineReferenceInventoryOptions) {
    return collectBaselineReferenceInventory(this.connection(), options);
  }

  private assertOperationalWindow(): void {
    if (isLargeMasterSyncV3OperationalWindowHeld()) throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_WINDOW_HELD');
  }

  private async withBaselineMutation<T>(operation: () => Promise<T>): Promise<T> {
    const release = reserveLargeMasterSyncV3BaselineMutation();
    try { return await operation(); } finally { release(); }
  }

  private async assertUnmovedBaseline(requireOperationalWindow = true): Promise<void> {
    if (requireOperationalWindow) this.assertOperationalWindow();
    const exists = first(await this.connection().query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'documents'"));
    if (!exists) { if (requireOperationalWindow) this.assertOperationalWindow(); return; }
    const moved = first(await this.connection().query(`SELECT doc_id FROM documents
      WHERE collection_name = 'inventoryLedger' AND json_extract(data, '$.v3InventoryBaseline') IS NOT NULL LIMIT 1`));
    if (moved) {
      const error = new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_COVERAGE_REQUIRED');
      error.baselineMigration = { reference: { collection: 'inventoryLedger', documentId: String(moved.doc_id),
        path: '$.v3InventoryBaseline', kind: 'INVENTORY_MOVEMENT' } };
      throw error;
    }
    if (requireOperationalWindow) this.assertOperationalWindow();
  }

  async assertCanRefresh(): Promise<void> { await this.assertUnmovedBaseline(); }

  async getOperationalOwner(): Promise<{ syncId: string; syncVersion: number; binding: string } | null> {
    const row = first(await this.connection().query('SELECT sync_id, sync_version, binding FROM master_v3_operational_owner WHERE singleton = 1'));
    return row ? { syncId: String(row.sync_id), syncVersion: Number(row.sync_version), binding: String(row.binding) } : null;
  }

  async setOperationalOwner(runtime: LargeMasterSyncV3RuntimeVersion, binding: string): Promise<void> {
    await this.writeLock(() => this.withBaselineMutation(async () => {
      const db = this.connection();
      await db.execute('BEGIN IMMEDIATE TRANSACTION;', false);
      try {
        await this.assertUnmovedBaseline();
        const active = await this.getActiveRuntimeVersion();
        if (active?.syncId !== runtime.syncId || active.syncVersion !== runtime.syncVersion || !binding) {
          throw new LargeMasterSyncV3Error('SYNC_V3_RUNTIME_VERSION_CHANGED');
        }
        this.assertOperationalWindow();
        await db.run(`INSERT INTO master_v3_operational_owner(singleton, sync_id, sync_version, binding)
          VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET sync_id=excluded.sync_id,
          sync_version=excluded.sync_version, binding=excluded.binding`, [runtime.syncId, runtime.syncVersion, binding], false);
        this.assertOperationalWindow();
        await db.execute('COMMIT;', false);
      } catch (error) {
        await db.execute('ROLLBACK;', false).catch(() => undefined);
        throw error;
      }
    }));
  }

  async getLocalInventoryDelta(baseline: string, itemId: string, warehouseId: string): Promise<number> {
    const delta=await this.singleInventoryDeltaUnlessSelected(baseline,itemId,warehouseId);
    if(delta!==undefined)return delta;
    const selected=await this.reconciledAdjustments(baseline,[itemId],warehouseId);
    if(!selected)throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    return selected[itemId];
  }

  /** One durable single-item read while OFF. NULL is reserved for any selected baseline, never for missing legacy rows. */
  private async singleInventoryDeltaUnlessSelected(baseline:string,itemId:string,warehouseId:string):Promise<number|undefined> {
    const legacy=`SELECT COALESCE(SUM(
      COALESCE(json_extract(data, '$.qtyIn'), 0) - COALESCE(json_extract(data, '$.qtyOut'), 0)), 0)
      FROM documents WHERE collection_name = 'inventoryLedger'
      AND json_extract(data, '$.v3InventoryBaseline') = ?
      AND json_extract(data, '$.productId') = ? AND json_extract(data, '$.warehouseId') = ?`;
    let row:Record<string,unknown>|null;
    try {
      row=first(await this.connection().query(`SELECT CASE WHEN EXISTS(
        SELECT 1 FROM article_format_inventory_state WHERE baseline_id IS NOT NULL
      ) THEN NULL ELSE (${legacy}) END AS delta`,[baseline,itemId,warehouseId]));
    } catch(error) {
      if(!(error instanceof Error&&/^no such table: (?:main\.)?article_format_inventory_state$/.test(error.message)))throw error;
      // Historical isolated stores can lack the additive table. No cache: every later call probes durable state again.
      row=first(await this.connection().query(`SELECT (${legacy}) AS delta`,[baseline,itemId,warehouseId]));
    }
    if(!row||!Object.prototype.hasOwnProperty.call(row,'delta'))throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    return row.delta===null?undefined:Number(row.delta || 0);
  }

  async getLocalInventoryDeltas(baseline: string, itemIds: string[], warehouseId: string): Promise<Record<string, number>> {
    if (!itemIds.length) return {};
    if (itemIds.length > 100) throw new LargeMasterSyncV3Error('SYNC_V3_QUERY_LIMIT');
    const selected=await this.reconciledAdjustments(baseline,itemIds,warehouseId);
    if(selected)return selected;
    return this.legacyInventoryDeltas(baseline,itemIds,warehouseId);
  }

  async getOperationalStockProjection(baseline:string,itemIds:string[],warehouseId:string):Promise<{mode:'RECONCILED_AVAILABLE'|'LEGACY_DELTA';quantities:Record<string,number>}> {
    if(itemIds.length>100)throw new LargeMasterSyncV3Error('SYNC_V3_QUERY_LIMIT');
    if(!itemIds.length)return {mode:'LEGACY_DELTA',quantities:{}};
    if(itemIds.length===1){
      const delta=await this.singleInventoryDeltaUnlessSelected(baseline,itemIds[0],warehouseId);
      if(delta!==undefined)return {mode:'LEGACY_DELTA',quantities:{[itemIds[0]]:delta}};
    }
    const query=async<T>(sql:string,values:(string|number|null)[])=>rows(await this.connection().query(sql,values)) as T[];
    const selected=await readReconciledInventory(query,baseline,itemIds,warehouseId);
    if(selected)return {mode:'RECONCILED_AVAILABLE',quantities:Object.fromEntries(Object.entries(selected).map(([id,stock])=>[id,stock.available.toNumber()]))};
    if(itemIds.length===1)throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    return {mode:'LEGACY_DELTA',quantities:await this.legacyInventoryDeltas(baseline,itemIds,warehouseId)};
  }

  private async legacyInventoryDeltas(baseline:string,itemIds:string[],warehouseId:string):Promise<Record<string,number>> {
    const result = await this.connection().query(`SELECT json_extract(data, '$.productId') AS item_id,
      SUM(COALESCE(json_extract(data, '$.qtyIn'), 0) - COALESCE(json_extract(data, '$.qtyOut'), 0)) AS delta
      FROM documents WHERE collection_name = 'inventoryLedger'
      AND json_extract(data, '$.v3InventoryBaseline') = ? AND json_extract(data, '$.warehouseId') = ?
      AND json_extract(data, '$.productId') IN (${itemIds.map(() => '?').join(',')})
      GROUP BY json_extract(data, '$.productId')`, [baseline, warehouseId, ...itemIds]);
    return Object.fromEntries(rows(result).map(row => [String(row.item_id), Number(row.delta)]));
  }

  private async reconciledAdjustments(baseline:string,itemIds:string[],warehouseId:string):Promise<Record<string,number>|undefined> {
    const query=async<T>(sql:string,values:(string|number|null)[])=>rows(await this.connection().query(sql,values)) as T[];
    const selected=await readReconciledInventory(query,baseline,itemIds,warehouseId);
    if(!selected)return undefined;
    const originals=await query<any>(`SELECT item_id,qty_on_hand,qty_reserved,qty_committed FROM master_v3_inventory_balances WHERE warehouse_id=? AND item_id IN (${itemIds.map(()=>'?').join(',')})`,[warehouseId,...itemIds]);
    return Object.fromEntries(itemIds.map(id=>{
      const original=originals.filter(r=>r.item_id===id);
      if(original.length!==1)throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
      return [id,selected[id].available.minus(String(original[0].qty_on_hand)).plus(String(original[0].qty_reserved)).plus(String(original[0].qty_committed)).toNumber()];
    }));
  }

  async getOperationalSupports(runtime: LargeMasterSyncV3RuntimeVersion, itemIds: string[], warehouseId: string,
    checkInventory = false) {
    requireOperationalVersion(runtime);
    const balances: Record<string, { qtyOnHand: number; qtyReserved: number; qtyCommitted: number }> = {};
    const variants: Record<string, Record<string, unknown>[]> = {};
    if (!itemIds.length) return { balances, variants };
    if (itemIds.length > 100) throw new LargeMasterSyncV3Error('SYNC_V3_QUERY_LIMIT');
    const placeholders = itemIds.map(() => '?').join(',');
    // The single-article path needs the same live inventory check as getInventoryBalance.
    // An explicit marker distinguishes an absent baseline from an article with no balance.
    const inventoryCte = checkInventory ? `WITH inventory AS (${INVENTORY_SNAPSHOT_SQL})` : '';
    const marker = checkInventory
      ? "UNION ALL SELECT 'inventory', NULL, NULL, NULL, NULL, NULL, NULL FROM inventory"
      : '';
    const params = checkInventory ? [runtime.syncId, runtime.syncVersion, runtime.syncId, runtime.syncVersion] : [];
    const result = await this.connection().query(`${inventoryCte}
      SELECT 'balance' AS kind, item_id AS article_id, qty_on_hand, qty_reserved, qty_committed,
        NULL AS record_json, NULL AS variant_id
      FROM master_v3_inventory_balances WHERE warehouse_id = ? AND item_id IN (${placeholders})
      UNION ALL
      SELECT 'variant', article_id, NULL, NULL, NULL, record_json, variant_id
      FROM master_v3_variants WHERE sync_version = ? AND article_id IN (${placeholders}) AND active = 1
      ${marker}
      ORDER BY variant_id`,
    [...params, warehouseId, ...itemIds, runtime.syncVersion, ...itemIds]);
    const supportRows = rows(result);
    if (checkInventory && !supportRows.some(row => row.kind === 'inventory')) {
      throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    }
    for (const row of supportRows) {
      if (row.kind === 'variant') (variants[String(row.article_id)] ||= []).push(operationalRecord(row));
      else if (row.kind === 'balance') balances[String(row.article_id)] = {
        qtyOnHand: Number(row.qty_on_hand), qtyReserved: Number(row.qty_reserved), qtyCommitted: Number(row.qty_committed),
      };
    }
    return { balances, variants };
  }

  async findOperationalCode(runtime: LargeMasterSyncV3RuntimeVersion, code: string): Promise<{ articleId: string; variantId: string | null } | null> {
    requireOperationalVersion(runtime);
    const barcode = await this.findBarcode(runtime, code);
    if (barcode) return barcode;
    const article = rows(await this.connection().query(`SELECT article_id FROM master_v3_articles
      WHERE sync_version = ? AND (article_id = ? OR sku = ?) AND active = 1 AND sellable = 1 LIMIT 2`, [runtime.syncVersion, code, code]));
    if (article.length > 1) throw new LargeMasterSyncV3Error('SYNC_V3_CODE_AMBIGUOUS');
    if (article[0]) return { articleId: String(article[0].article_id), variantId: null };
    const variant = rows(await this.connection().query(`SELECT article_id, variant_id FROM master_v3_variants
      WHERE sync_version = ? AND code = ? AND active = 1 LIMIT 2`, [runtime.syncVersion, code]));
    if (variant.length > 1) throw new LargeMasterSyncV3Error('SYNC_V3_CODE_AMBIGUOUS');
    return variant[0] ? { articleId: String(variant[0].article_id), variantId: String(variant[0].variant_id) } : null;
  }

  async getInventoryAuthority(): Promise<LargeMasterSyncV3InventoryAuthority | null> {
    const row = first(await this.connection().query('SELECT * FROM master_v3_inventory_state WHERE singleton = 1'));
    return row ? { syncId: String(row.sync_id), syncVersion: Number(row.sync_version), contractVersion: 2,
      version: Number(row.inventory_version), cursor: String(row.cursor) } : null;
  }

  async getCatalogReceipt(runtime: LargeMasterSyncV3RuntimeVersion, binding: string): Promise<LargeMasterSyncV3InventoryAuthority | null> {
    const row = first(await this.connection().query(`SELECT * FROM master_v3_catalog_owners
      WHERE sync_id = ? AND sync_version = ? AND binding = ?`, [runtime.syncId, runtime.syncVersion, binding]));
    return row ? { syncId: String(row.inventory_sync_id), syncVersion: Number(row.inventory_sync_version),
      version: Number(row.inventory_version), cursor: String(row.inventory_cursor), contractVersion: 2 } : null;
  }

  /** The callback may read config only while this owner awaits it; retained contexts are revoked. */
  private async assertTransitionIdentity(transition?:LargeMasterSyncV3CatalogTransition):Promise<void> {
    if(!transition?.assertIdentity)return;
    if(!this.readOwnedConfig){await transition.assertIdentity();return;}
    let active=true;
    const context:LargeMasterSyncV3IdentityReadContext=Object.freeze({readConfig:async()=>{
      if(!active)throw new LargeMasterSyncV3Error('SYNC_V3_IDENTITY_READ_CONTEXT_EXPIRED');
      const config=await this.readOwnedConfig!();
      if(!active)throw new LargeMasterSyncV3Error('SYNC_V3_IDENTITY_READ_CONTEXT_EXPIRED');
      return config;
    }});
    try{await transition.assertIdentity(context);}finally{active=false;}
  }

  private async assertCatalogTransition(transition: LargeMasterSyncV3CatalogTransition): Promise<void> {
    if (!transition.assertIdentity) throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
    await this.assertTransitionIdentity(transition);
    this.assertOperationalWindow();
    const [active, owner, inventory] = await Promise.all([this.getActiveRuntimeVersion(), this.getOperationalOwner(), this.getInventoryAuthority()]);
    if (!active || active.syncId !== transition.expectedCatalog.syncId || active.syncVersion !== transition.expectedCatalog.syncVersion
      || owner?.syncId !== active.syncId || owner.syncVersion !== active.syncVersion || owner.binding !== transition.binding
      || !inventory || JSON.stringify([inventory.syncId, inventory.syncVersion, inventory.version, inventory.cursor]) !==
        JSON.stringify([transition.inventory.syncId, transition.inventory.syncVersion, transition.inventory.version, transition.inventory.cursor])) {
      throw new LargeMasterSyncV3Error('SYNC_V3_CATALOG_TRANSITION_CHANGED');
    }
    const receipt = await this.getCatalogReceipt(active, transition.binding);
    if (!receipt && (active.syncId !== inventory.syncId || active.syncVersion !== inventory.syncVersion)
      || receipt && JSON.stringify([receipt.syncId, receipt.syncVersion, receipt.version, receipt.cursor]) !==
        JSON.stringify([inventory.syncId, inventory.syncVersion, inventory.version, inventory.cursor])) {
      throw new LargeMasterSyncV3Error('SYNC_V3_STOCK_AUTHORITY_INVALID');
    }
  }

  /** New units need a fresh ERP inventory baseline, never a relabeled old balance. */
  async assertCanReplaceUnusedBaseline(transition: LargeMasterSyncV3CatalogTransition): Promise<void> {
    await this.assertCatalogTransition(transition);
    await this.assertUnusedSourcesAfterWrites();
    await this.assertCatalogTransition(transition);
  }

  private async assertUnusedSourcesAfterWrites(): Promise<void> {
    try { await this.assertUnmovedBaseline(); }
    catch (error) {
      if (error instanceof LargeMasterSyncV3Error && error.code === 'SYNC_V3_INVENTORY_COVERAGE_REQUIRED') {
        const blocked = new LargeMasterSyncV3Error('SYNC_V3_BASELINE_MIGRATION_REQUIRED');
        blocked.baselineMigration = error.baselineMigration;
        throw blocked;
      }
      throw error;
    }
    const blockedSource = (row: RecordObject, path: string, malformed = false) => {
      const error = new LargeMasterSyncV3Error('SYNC_V3_BASELINE_MIGRATION_REQUIRED');
      error.baselineMigration = { reference: { collection: String(row.collection_name), documentId: String(row.doc_id),
        path, kind: malformed ? 'MALFORMED_SOURCE' : 'RETAINED_SOURCE' } };
      return error;
    };
    const db = this.connection();
    const table = first(await db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='documents'"));
    if (!table) return;
    // Parse every retained business source, including nested refund/history records. Malformed state denies repair.
    let after = '';
    while (true) {
      const batch = rows(await db.query(`SELECT collection_name, doc_id, data FROM documents
        WHERE collection_name IN ('parkedTickets','v3RestoredTicketSources','reservations','transactions','transactionHistory')
        AND collection_name || ':' || doc_id > ? ORDER BY collection_name || ':' || doc_id LIMIT 250`, [after]));
      for (const row of batch) {
        let source: unknown;
        try { source = JSON.parse(String(row.data)); } catch { throw blockedSource(row, '$', true); }
        if (!source || typeof source !== 'object' || Array.isArray(source)) throw blockedSource(row, '$', true);
        const pending: Array<{ value: unknown; path: string }> = [{ value: source, path: '$' }];
        while (pending.length) {
          const { value, path } = pending.pop()!;
          if (!value || typeof value !== 'object') continue;
          if (Array.isArray(value)) { pending.push(...value.map((entry, index) => ({ value: entry, path: `${path}[${index}]` }))); continue; }
          const record = value as RecordObject;
          if ('v3SaleAuthority' in record || 'v3InventoryBaseline' in record || 'v3Binding' in record) {
            const field = ['v3SaleAuthority', 'v3InventoryBaseline', 'v3Binding'].find(key => key in record)!;
            throw blockedSource(row, `${path}.${field}`);
          }
          pending.push(...Object.entries(record).map(([key, entry]) => ({ value: entry, path: `${path}[${JSON.stringify(key)}]` })));
        }
      }
      if (batch.length < 250) break;
      const last = batch[batch.length - 1]; after = String(last.collection_name) + ':' + String(last.doc_id);
    }
  }

  async activateUnusedBaseline(syncId: string, snapshot: LargeMasterSyncV3InventorySnapshot,
    transition: LargeMasterSyncV3CatalogTransition): Promise<LargeMasterSyncV3RuntimeVersion> {
    return this.activateInternal(syncId, transition, snapshot);
  }

  async prepareCatalogOnly(manifest: LargeMasterSyncV3Manifest, transition: LargeMasterSyncV3CatalogTransition, expectedStaging?: LargeMasterSyncV3StagingReplacement): Promise<void> {
    return this.prepareInternal(manifest, transition, expectedStaging);
  }
  async prepare(manifest: LargeMasterSyncV3Manifest): Promise<void> { return this.prepareInternal(manifest); }
  private async prepareInternal(manifest: LargeMasterSyncV3Manifest, transition?: LargeMasterSyncV3CatalogTransition, expectedStaging?: LargeMasterSyncV3StagingReplacement): Promise<void> {
    await this.writeLock(async () => {
      const db = this.connection();
      try {
        // The native bridge can lose a response after BEGIN has already opened the transaction.
        await db.execute('BEGIN IMMEDIATE TRANSACTION;', false);
        // Staging metadata does not replace the active baseline; the client separately waits before chunk apply.
        if (transition) {
          await this.assertCatalogTransition(transition);
          if (manifest.syncVersion < transition.expectedCatalog.syncVersion
            || manifest.syncVersion === transition.expectedCatalog.syncVersion && manifest.syncId !== transition.expectedCatalog.syncId) {
            throw new LargeMasterSyncV3Error('SYNC_V3_STAGING_CONFLICT');
          }
        } else await this.assertUnmovedBaseline(false);
        const existing = first(await db.query(
          'SELECT sync_version, schema_version, contract_version, manifest_json, status FROM sync_v3_sessions WHERE sync_id = ?',
          [manifest.syncId],
        ));
        if (existing && (Number(existing.sync_version) !== manifest.syncVersion
          || Number(existing.schema_version) !== manifest.schemaVersion
          || Number(existing.contract_version) !== Number(manifest.contractVersion || 1)
          || String(existing.manifest_json) !== JSON.stringify(manifest))) {
          throw new LargeMasterSyncV3Error('SYNC_V3_RESUME_MANIFEST_MISMATCH');
        }
        if (existing?.status === 'ROLLED_BACK' || existing?.status === 'FAILED') {
          throw new LargeMasterSyncV3Error('SYNC_V3_SESSION_NOT_RESUMABLE');
        }
        if (expectedStaging) {
          if (!transition || !['STAGING','VALIDATED'].includes(expectedStaging.status)
            || !Number.isSafeInteger(expectedStaging.syncVersion) || !Number.isSafeInteger(manifest.syncVersion)
            || expectedStaging.syncId === manifest.syncId || manifest.syncVersion <= expectedStaging.syncVersion
            || manifest.syncVersion <= transition.expectedCatalog.syncVersion || (manifest.contractVersion || 1) < 2
            || expectedStaging.syncId === transition.expectedCatalog.syncId || expectedStaging.syncVersion === transition.expectedCatalog.syncVersion
            || expectedStaging.syncId === transition.inventory.syncId || expectedStaging.syncVersion === transition.inventory.syncVersion
            || manifest.syncId === transition.inventory.syncId || existing?.status === 'ACTIVE') {
            throw new LargeMasterSyncV3Error('SYNC_V3_STAGING_CONFLICT');
          }
          const versionCollision = first(await db.query('SELECT sync_id FROM sync_v3_sessions WHERE sync_version = ? AND sync_id != ? LIMIT 1', [manifest.syncVersion,manifest.syncId]));
          if (versionCollision) throw new LargeMasterSyncV3Error('SYNC_V3_STAGING_CONFLICT');
          const pending = first(await db.query(`SELECT s.sync_id, s.sync_version, s.status
            FROM sync_v3_sessions s JOIN master_v3_state state ON state.singleton = 1
            WHERE state.staging_sync_id = s.sync_id AND state.staging_version = s.sync_version
              AND state.active_sync_id = ? AND state.active_version = ?`,
          [transition.expectedCatalog.syncId,transition.expectedCatalog.syncVersion]));
          if (!pending || pending.sync_id !== expectedStaging.syncId || Number(pending.sync_version) !== expectedStaging.syncVersion
            || pending.status !== expectedStaging.status) throw new LargeMasterSyncV3Error('SYNC_V3_STAGING_CONFLICT');
          // Retain old rows, chunks and progress as evidence; only its non-active lifecycle changes.
          await db.run(`UPDATE sync_v3_sessions SET status = 'FAILED', error_code = 'SUPERSEDED', updated_at = ?
            WHERE sync_id = ? AND sync_version = ? AND status = ?`,
          [now(),expectedStaging.syncId,expectedStaging.syncVersion,expectedStaging.status],false);
          await db.run(`UPDATE master_v3_state SET staging_sync_id = NULL, staging_version = NULL
            WHERE singleton = 1 AND staging_sync_id = ? AND staging_version = ?
              AND active_sync_id = ? AND active_version = ?`,
          [expectedStaging.syncId,expectedStaging.syncVersion,transition.expectedCatalog.syncId,transition.expectedCatalog.syncVersion],false);
          const cleared = first(await db.query('SELECT staging_sync_id, staging_version FROM master_v3_state WHERE singleton = 1'));
          const superseded = first(await db.query('SELECT status, error_code FROM sync_v3_sessions WHERE sync_id = ?', [expectedStaging.syncId]));
          if (cleared?.staging_sync_id != null || cleared?.staging_version != null
            || superseded?.status !== 'FAILED' || superseded?.error_code !== 'SUPERSEDED') {
            throw new LargeMasterSyncV3Error('SYNC_V3_STAGING_CONFLICT');
          }
        }
        if (existing?.status === 'ACTIVE') {
          const active = first(await db.query(`SELECT active_sync_id, active_version
            FROM master_v3_state WHERE singleton = 1`));
          if (String(active?.active_sync_id || '') !== manifest.syncId
            || Number(active?.active_version) !== manifest.syncVersion) {
            throw new LargeMasterSyncV3Error('SYNC_V3_ACTIVE_POINTER_MISMATCH');
          }
          await this.assertTransitionIdentity(transition);
          await db.execute('COMMIT;', false);
          return;
        }
        const timestamp = now();
        await db.run(`INSERT OR IGNORE INTO sync_v3_sessions
          (sync_id, sync_version, schema_version, contract_version, status, manifest_json, created_at, updated_at)
          VALUES (?, ?, 3, ?, 'STAGING', ?, ?, ?)`,
        [manifest.syncId, manifest.syncVersion, manifest.contractVersion || 1,
          JSON.stringify(manifest), manifest.createdAt, timestamp], false);
        for (const dataset of LARGE_MASTER_SYNC_V3_DATASETS) {
          const expected = manifest.datasets[dataset];
          if (!expected) continue;
          await db.run(`INSERT OR IGNORE INTO sync_v3_dataset_progress
            (sync_id, dataset, expected_count, expected_chunks, expected_checksum,
             applied_count, applied_chunks, status, updated_at)
            VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)`, [
            manifest.syncId,
            dataset,
            expected.count,
            expected.chunks,
            expected.checksum,
            expected.chunks === 0 && expected.count === 0 ? 'COMPLETE' : 'PENDING',
            timestamp,
          ], false);
          const stored = first(await db.query(`SELECT expected_count, expected_chunks, expected_checksum
            FROM sync_v3_dataset_progress WHERE sync_id = ? AND dataset = ?`, [manifest.syncId, dataset]));
          if (!stored || Number(stored.expected_count) !== expected.count
            || Number(stored.expected_chunks) !== expected.chunks
            || String(stored.expected_checksum || '') !== String(expected.checksum || '')) {
            throw new LargeMasterSyncV3Error('SYNC_V3_RESUME_MANIFEST_MISMATCH');
          }
        }
        await db.run(`UPDATE master_v3_state SET staging_version = ?, staging_sync_id = ?, updated_at = ?
          WHERE singleton = 1 AND (staging_sync_id IS NULL OR staging_sync_id = ?)`,
        [manifest.syncVersion, manifest.syncId, timestamp, manifest.syncId], false);
        const state = first(await db.query('SELECT staging_sync_id, staging_version FROM master_v3_state WHERE singleton = 1'));
        if (String(state?.staging_sync_id || '') !== manifest.syncId
          || Number(state?.staging_version) !== manifest.syncVersion) {
          throw new LargeMasterSyncV3Error('SYNC_V3_STAGING_CONFLICT');
        }
        if (expectedStaging && transition) await this.assertCatalogTransition(transition);
        else await this.assertTransitionIdentity(transition);
        await db.execute('COMMIT;', false);
      } catch (error) {
        try { await db.execute('ROLLBACK;', false); }
        catch (rollbackError) {
          const uncertain = new LargeMasterSyncV3Error('SYNC_V3_CONNECTION_UNCERTAIN');
          uncertain.cause = {error,rollbackError};
          throw uncertain;
        }
        throw error;
      }
    });
  }

  async readProgress(syncId: string): Promise<LargeMasterSyncV3Progress | null> {
    const db = this.connection();
    const session = first(await db.query(
      'SELECT sync_id, sync_version, status FROM sync_v3_sessions WHERE sync_id = ?', [syncId],
    ));
    if (!session) return null;
    const progressRows = rows(await db.query(`SELECT dataset, expected_count, expected_chunks,
      expected_checksum, applied_count, applied_chunks, status
      FROM sync_v3_dataset_progress WHERE sync_id = ? ORDER BY rowid`, [syncId]));
    const chunkRows = rows(await db.query(`SELECT dataset, chunk_index, checksum, record_count
      FROM sync_v3_chunks WHERE sync_id = ? AND status = 'APPLIED'
      ORDER BY dataset, chunk_index`, [syncId]));
    return {
      syncId: String(session.sync_id),
      syncVersion: Number(session.sync_version),
      status: String(session.status),
      datasets: progressRows.map(row => ({
        dataset: String(row.dataset) as LargeMasterSyncV3Dataset,
        expectedCount: Number(row.expected_count),
        expectedChunks: Number(row.expected_chunks),
        expectedChecksum: row.expected_checksum == null ? null : String(row.expected_checksum),
        appliedCount: Number(row.applied_count),
        appliedChunks: Number(row.applied_chunks),
        status: String(row.status),
      })),
      chunks: chunkRows.map(row => ({
        dataset: String(row.dataset) as LargeMasterSyncV3Dataset,
        chunkIndex: Number(row.chunk_index),
        checksum: String(row.checksum),
        recordCount: Number(row.record_count),
      })),
    };
  }

  async findIncomplete(): Promise<LargeMasterSyncV3Progress | null> {
    const row = first(await this.connection().query(`SELECT sync_id FROM sync_v3_sessions
      WHERE status IN ('STAGING','VALIDATED') ORDER BY updated_at DESC LIMIT 1`));
    return row ? this.readProgress(String(row.sync_id)) : null;
  }

  async applyChunk(chunk: LargeMasterSyncV3Chunk): Promise<'APPLIED' | 'ALREADY_APPLIED'> {
    return this.writeLock(async () => {
      const db = this.connection();
      await db.execute('BEGIN IMMEDIATE TRANSACTION;', false);
      try {
        const session = first(await db.query(
          "SELECT sync_version, contract_version, status FROM sync_v3_sessions WHERE sync_id = ? AND status = 'STAGING'",
          [chunk.envelope.syncId],
        ));
        if (!session) throw new LargeMasterSyncV3Error('SYNC_V3_SESSION_NOT_STAGING');
        const prior = first(await db.query(`SELECT checksum, record_count FROM sync_v3_chunks
          WHERE sync_id = ? AND dataset = ? AND chunk_index = ?`,
        [chunk.envelope.syncId, chunk.envelope.dataset, chunk.envelope.chunkIndex]));
        if (prior) {
          if (String(prior.checksum) !== chunk.checksum || Number(prior.record_count) !== chunk.recordCount) {
            throw new LargeMasterSyncV3Error('SYNC_V3_CHUNK_REPLAY_MISMATCH');
          }
          await db.execute('COMMIT;', false);
          return 'ALREADY_APPLIED';
        }
        const progress = first(await db.query(`SELECT expected_chunks FROM sync_v3_dataset_progress
          WHERE sync_id = ? AND dataset = ?`, [chunk.envelope.syncId, chunk.envelope.dataset]));
        if (!progress) throw new LargeMasterSyncV3Error('SYNC_V3_DATASET_NOT_DECLARED');
        const expectedChunks = Number(progress.expected_chunks);
        const appliedIndexes = new Set(rows(await db.query(`SELECT chunk_index FROM sync_v3_chunks
          WHERE sync_id = ? AND dataset = ? AND status = 'APPLIED'`,
        [chunk.envelope.syncId, chunk.envelope.dataset])).map(row => Number(row.chunk_index)));
        let firstMissing = 0;
        while (firstMissing < expectedChunks && appliedIndexes.has(firstMissing)) firstMissing += 1;
        if (chunk.envelope.chunkIndex !== firstMissing || chunk.envelope.chunkIndex >= expectedChunks) {
          throw new LargeMasterSyncV3Error('SYNC_V3_CHUNK_OUT_OF_ORDER');
        }
        const syncVersion = Number(session.sync_version);
        for (let offset = 0; offset < chunk.envelope.records.length; offset += CHUNK_SUB_BATCH_SIZE) {
          const batch = chunk.envelope.records.slice(offset, offset + CHUNK_SUB_BATCH_SIZE);
          await this.executeRecordBatch(db, batch.map(rawRecord =>
            this.recordStatement(chunk.envelope.dataset, syncVersion, Number(session.contract_version || 1), object(rawRecord))));
        }
        await this.fault?.('apply_after_records', {
          syncId: chunk.envelope.syncId, dataset: chunk.envelope.dataset, chunkIndex: chunk.envelope.chunkIndex,
        });
        const timestamp = now();
        await db.run(`INSERT INTO sync_v3_chunks
          (sync_id, dataset, chunk_index, checksum, record_count, raw_bytes, status, applied_at)
          VALUES (?, ?, ?, ?, ?, ?, 'APPLIED', ?)`, [
          chunk.envelope.syncId, chunk.envelope.dataset, chunk.envelope.chunkIndex,
          chunk.checksum, chunk.recordCount, chunk.rawBytes, timestamp,
        ], false);
        const aggregate = first(await db.query(`SELECT COUNT(*) AS applied_chunks,
          COALESCE(SUM(record_count), 0) AS applied_count FROM sync_v3_chunks
          WHERE sync_id = ? AND dataset = ? AND status = 'APPLIED'`,
        [chunk.envelope.syncId, chunk.envelope.dataset]));
        const appliedChunks = Number(aggregate?.applied_chunks || 0);
        const appliedCount = Number(aggregate?.applied_count || 0);
        await db.run(`UPDATE sync_v3_dataset_progress SET
          applied_count = ?, applied_chunks = ?,
          status = CASE WHEN ? = expected_chunks THEN 'COMPLETE' ELSE 'APPLYING' END,
          updated_at = ? WHERE sync_id = ? AND dataset = ?`, [
          appliedCount, appliedChunks, appliedChunks, timestamp, chunk.envelope.syncId, chunk.envelope.dataset,
        ], false);
        await db.run('UPDATE sync_v3_sessions SET updated_at = ? WHERE sync_id = ?',
          [timestamp, chunk.envelope.syncId], false);
        await this.fault?.('apply_before_commit', {
          syncId: chunk.envelope.syncId, dataset: chunk.envelope.dataset, chunkIndex: chunk.envelope.chunkIndex,
        });
        await db.execute('COMMIT;', false);
        return 'APPLIED';
      } catch (error) {
        await db.execute('ROLLBACK;', false).catch(() => undefined);
        throw error;
      }
    });
  }

  async markDatasetValidated(syncId: string, dataset: LargeMasterSyncV3Dataset): Promise<void> {
    await this.writeLock(async () => {
      const db = this.connection();
      const current = first(await db.query(`SELECT status, applied_count, expected_count, applied_chunks, expected_chunks
        FROM sync_v3_dataset_progress WHERE sync_id = ? AND dataset = ?`, [syncId, dataset]));
      if (current?.status === 'VALIDATED'
        && Number(current.applied_count) === Number(current.expected_count)
        && Number(current.applied_chunks) === Number(current.expected_chunks)) return;
      await this.fault?.('dataset_before_validate', { syncId, dataset });
      const result = await db.run(`UPDATE sync_v3_dataset_progress SET status = 'VALIDATED',
        updated_at = ? WHERE sync_id = ? AND dataset = ? AND status = 'COMPLETE'
        AND applied_count = expected_count AND applied_chunks = expected_chunks`, [now(), syncId, dataset]);
      const changes = Number((result as { changes?: { changes?: number } })?.changes?.changes ?? 0);
      if (changes !== 1) throw new LargeMasterSyncV3Error('SYNC_V3_DATASET_INCOMPLETE');
    });
  }

  async validateStaging(syncId: string): Promise<void> {
    await this.writeLock(async () => {
      const db = this.connection();
      const session = first(await db.query(
        "SELECT sync_version, status FROM sync_v3_sessions WHERE sync_id = ? AND status IN ('STAGING','VALIDATED')", [syncId],
      ));
      if (!session) throw new LargeMasterSyncV3Error('SYNC_V3_SESSION_NOT_STAGING');
      const incomplete = first(await db.query(`SELECT dataset FROM sync_v3_dataset_progress
        WHERE sync_id = ? AND status != 'VALIDATED' LIMIT 1`, [syncId]));
      if (incomplete) throw new LargeMasterSyncV3Error('SYNC_V3_DATASET_INCOMPLETE');
      const syncVersion = Number(session.sync_version);
      for (const dataset of LARGE_MASTER_SYNC_V3_DATASETS) {
        const expected = first(await db.query(`SELECT expected_count FROM sync_v3_dataset_progress
          WHERE sync_id = ? AND dataset = ?`, [syncId, dataset]));
        if (!expected) continue;
        const actual = first(await db.query(
          `SELECT COUNT(*) AS count FROM master_v3_${dataset} WHERE sync_version = ?`, [syncVersion],
        ));
        if (Number(actual?.count) !== Number(expected.expected_count)) {
          throw new LargeMasterSyncV3Error('SYNC_V3_DATASET_COUNT_MISMATCH', dataset);
        }
      }
      const invalidTaxJson = first(await db.query(`SELECT article_id FROM master_v3_articles
        WHERE sync_version = ? AND (
          json_valid(tax_ids_json) = 0 OR
          CASE WHEN json_valid(tax_ids_json) = 1 THEN json_type(tax_ids_json) != 'array' ELSE 0 END
        ) LIMIT 1`, [syncVersion]));
      if (invalidTaxJson) {
        throw new LargeMasterSyncV3Error('SYNC_V3_ARTICLE_TAX_REFERENCE_INVALID');
      }
      const orphanTax = first(await db.query(`SELECT a.article_id FROM master_v3_articles a
        JOIN sync_v3_sessions s ON s.sync_id = ? AND s.sync_version = a.sync_version
        JOIN json_each(a.tax_ids_json) tax_ref
        LEFT JOIN master_v3_taxes tax ON tax.sync_version = a.sync_version
          AND tax.tax_id = CAST(tax_ref.value AS TEXT)
          AND (s.contract_version < 2 OR tax.active = 1)
        WHERE a.sync_version = ? AND (
          typeof(tax_ref.value) != 'text' OR trim(CAST(tax_ref.value AS TEXT)) = '' OR tax.tax_id IS NULL
        ) LIMIT 1`, [syncId, syncVersion]));
      if (orphanTax) {
        throw new LargeMasterSyncV3Error('SYNC_V3_ARTICLE_TAX_REFERENCE_INVALID');
      }
      const orphanBarcodeVariant = first(await db.query(`SELECT barcode.barcode FROM master_v3_barcodes barcode
        LEFT JOIN master_v3_variants variant ON variant.sync_version = barcode.sync_version
          AND variant.article_id = barcode.article_id AND variant.variant_id = barcode.variant_id
        WHERE barcode.sync_version = ? AND barcode.variant_id != '' AND variant.variant_id IS NULL
        LIMIT 1`, [syncVersion]));
      if (orphanBarcodeVariant) {
        throw new LargeMasterSyncV3Error('SYNC_V3_BARCODE_VARIANT_REFERENCE_INVALID');
      }
      const foreignKeys = rows(await db.query('PRAGMA foreign_key_check;'));
      if (foreignKeys.length) throw new LargeMasterSyncV3Error('SYNC_V3_FOREIGN_KEY_CHECK_FAILED');
      const quick = first(await db.query('PRAGMA quick_check;'));
      if (!quick || !Object.values(quick).some(value => String(value).toLowerCase() === 'ok')) {
        throw new LargeMasterSyncV3Error('SYNC_V3_QUICK_CHECK_FAILED');
      }
      if (session.status !== 'VALIDATED') {
        await db.run("UPDATE sync_v3_sessions SET status = 'VALIDATED', updated_at = ? WHERE sync_id = ?",
          [now(), syncId]);
      }
    });
  }

  async activateCatalogOnly(syncId: string, transition: LargeMasterSyncV3CatalogTransition): Promise<LargeMasterSyncV3RuntimeVersion> {
    return this.activateInternal(syncId, transition);
  }
  async activate(syncId: string): Promise<LargeMasterSyncV3RuntimeVersion> { return this.activateInternal(syncId); }
  private async activateInternal(syncId: string, transition?: LargeMasterSyncV3CatalogTransition, freshInventory?: LargeMasterSyncV3InventorySnapshot): Promise<LargeMasterSyncV3RuntimeVersion> {
    return this.writeLock(() => this.withBaselineMutation(async () => {
      this.assertOperationalWindow();
      const db = this.connection();
      const alreadyActive = first(await db.query(`SELECT s.sync_version, s.contract_version FROM sync_v3_sessions s
        JOIN master_v3_state state ON state.singleton = 1
        WHERE s.sync_id = ? AND s.status = 'ACTIVE'
        AND state.active_sync_id = s.sync_id AND state.active_version = s.sync_version`, [syncId]));
      if (alreadyActive && freshInventory) throw new LargeMasterSyncV3Error('SYNC_V3_ACTIVATION_PRECONDITION_FAILED');
      if (alreadyActive && transition && syncId === transition.inventory.syncId
        && Number(alreadyActive.sync_version) === transition.inventory.syncVersion
        && !await this.getCatalogReceipt({syncId,syncVersion:Number(alreadyActive.sync_version)},transition.binding)) {
        await db.execute('BEGIN IMMEDIATE TRANSACTION;', false);
        try {
          await this.assertCatalogTransition(transition);
          const collision=first(await db.query('SELECT binding FROM master_v3_catalog_owners WHERE sync_id=? AND sync_version=?',[syncId,Number(alreadyActive.sync_version)]));
          if(collision) throw new LargeMasterSyncV3Error('SYNC_V3_RETAINED_OWNER_REQUIRED');
          await db.run('INSERT INTO master_v3_catalog_owners VALUES(?,?,?,?,?,?,?)',[syncId,Number(alreadyActive.sync_version),transition.binding,
            transition.inventory.syncId,transition.inventory.syncVersion,transition.inventory.version,transition.inventory.cursor],false);
          await this.assertTransitionIdentity(transition);
          await db.execute('COMMIT;',false);
        } catch(error) { await db.execute('ROLLBACK;',false); throw error; }
      }
      if (alreadyActive && transition) {
        if (!transition.assertIdentity) throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
        await this.assertTransitionIdentity(transition);
        const [owner, inventory, receipt] = await Promise.all([this.getOperationalOwner(), this.getInventoryAuthority(),
          this.getCatalogReceipt({ syncId, syncVersion: Number(alreadyActive.sync_version) }, transition.binding)]);
        if (owner?.binding !== transition.binding || owner.syncId !== syncId || owner.syncVersion !== Number(alreadyActive.sync_version)
          || !receipt || !inventory || JSON.stringify([receipt.syncId, receipt.syncVersion, receipt.version, receipt.cursor]) !==
          JSON.stringify([transition.inventory.syncId, transition.inventory.syncVersion, transition.inventory.version, transition.inventory.cursor])
          || JSON.stringify([inventory.syncId, inventory.syncVersion, inventory.version, inventory.cursor]) !==
          JSON.stringify([receipt.syncId, receipt.syncVersion, receipt.version, receipt.cursor])) {
          throw new LargeMasterSyncV3Error('SYNC_V3_CATALOG_TRANSITION_CHANGED');
        }
        await this.assertTransitionIdentity(transition);
      }
      if (alreadyActive) return { syncId, syncVersion: Number(alreadyActive.sync_version),
        ...(Number(alreadyActive.contract_version) >= 2
          ? { contractVersion: Number(alreadyActive.contract_version) } : {}) };
      await db.execute('BEGIN IMMEDIATE TRANSACTION;', false);
      try {
        if (transition) await this.assertCatalogTransition(transition);
        else await this.assertUnmovedBaseline();
        if (freshInventory) {
          if (!transition) throw new LargeMasterSyncV3Error('SYNC_V3_BINDING_CHANGED');
          await this.assertCanReplaceUnusedBaseline(transition);
        }
        const session = first(await db.query(
          "SELECT sync_version, contract_version FROM sync_v3_sessions WHERE sync_id = ? AND status = 'VALIDATED'", [syncId],
        ));
        const state = first(await db.query('SELECT * FROM master_v3_state WHERE singleton = 1'));
        if (!session || String(state?.staging_sync_id || '') !== syncId
          || Number(state?.staging_version) !== Number(session.sync_version)) {
          throw new LargeMasterSyncV3Error('SYNC_V3_ACTIVATION_PRECONDITION_FAILED');
        }
        if (freshInventory && (Number(session.contract_version) < 2 || first(await db.query(
          'SELECT sync_id FROM master_v3_catalog_owners WHERE sync_id=? AND sync_version=?', [syncId, Number(session.sync_version)])))) {
          throw new LargeMasterSyncV3Error('SYNC_V3_ACTIVATION_PRECONDITION_FAILED');
        }
        if (transition && !freshInventory) {
          const previous = transition.expectedCatalog.syncVersion;
          const next = Number(session.sync_version);
          for (const [dataset, semantics] of [['taxes', v3TaxSemantics], ['tariffs', v3TariffSemantics], ['variants', v3VariantSemantics]] as const) {
            const predicate = dataset === 'variants' ? ` AND article_id IN (SELECT old.article_id FROM master_v3_articles old
              JOIN master_v3_articles fresh ON fresh.article_id = old.article_id WHERE old.sync_version = ${previous} AND fresh.sync_version = ${next})` : '';
            const oldRows = rows(await db.query(`SELECT record_json FROM master_v3_${dataset} WHERE sync_version = ?${predicate}`, [previous])).map(operationalRecord);
            const newRows = rows(await db.query(`SELECT record_json FROM master_v3_${dataset} WHERE sync_version = ?${predicate}`, [next])).map(operationalRecord);
            if (dataset === 'taxes') {
              const changes = authorizeV3TaxClassification(oldRows, newRows);
              for (const change of changes) await db.run(`INSERT INTO master_v3_tax_classification_audit
                VALUES(?,?,?,?,?,?,?,?,?)`, [syncId,next,transition.binding,transition.expectedCatalog.syncId,previous,
                change.id,change.before,change.after,now()],false);
              continue;
            }
            // A new tariff cannot be referenced by sales from the previous catalog.
            // Keep checking every existing tariff for removal or changed pricing semantics.
            const previousTariffIds = dataset === 'tariffs' ? new Set(oldRows.map(row => row.id)) : null;
            const comparableRows = previousTariffIds ? newRows.filter(row => previousTariffIds.has(row.id)) : newRows;
            const normalize = (records: RecordObject[]) => records.map(semantics).sort();
            if (JSON.stringify(normalize(oldRows)) !== JSON.stringify(normalize(comparableRows))) {
              const error = new LargeMasterSyncV3Error('SYNC_V3_CATALOG_SEMANTICS_CHANGED');
              error.baselineMigration = { change: describeV3BaselineChange(dataset, oldRows, comparableRows, previous, next) };
              throw error;
            }
          }
          let lastArticleId = '';
          while (true) {
            const overlap = rows(await db.query(`SELECT old.article_id, old.record_json AS old_json, fresh.record_json AS fresh_json
              FROM master_v3_articles old JOIN master_v3_articles fresh ON fresh.article_id = old.article_id
              WHERE old.sync_version = ? AND fresh.sync_version = ? AND old.article_id > ? ORDER BY old.article_id LIMIT 250`,
              [transition.inventory.syncVersion, next, lastArticleId]));
            for (const row of overlap) {
              if (v3ArticleSemantics(JSON.parse(String(row.old_json))) !== v3ArticleSemantics(JSON.parse(String(row.fresh_json)))) {
                const error = new LargeMasterSyncV3Error('SYNC_V3_CATALOG_SEMANTICS_CHANGED');
                error.baselineMigration = { change: describeV3BaselineChange('articles',
                  [JSON.parse(String(row.old_json))], [JSON.parse(String(row.fresh_json))], transition.inventory.syncVersion, next) };
                throw error;
              }
            }
            if (overlap.length < 250) break;
            lastArticleId = String(overlap[overlap.length - 1].article_id);
          }
          for (const version of [transition.expectedCatalog, { syncId, syncVersion: next }]) {
            const existing = first(await db.query('SELECT * FROM master_v3_catalog_owners WHERE sync_id = ? AND sync_version = ?', [version.syncId, version.syncVersion]));
            if (existing && (existing.binding !== transition.binding || existing.inventory_sync_id !== transition.inventory.syncId
              || Number(existing.inventory_sync_version) !== transition.inventory.syncVersion
              || Number(existing.inventory_version) !== transition.inventory.version || existing.inventory_cursor !== transition.inventory.cursor)) {
              throw new LargeMasterSyncV3Error('SYNC_V3_RETAINED_OWNER_REQUIRED');
            }
            await db.run(`INSERT INTO master_v3_catalog_owners(sync_id,sync_version,binding,inventory_sync_id,
              inventory_sync_version,inventory_version,inventory_cursor) VALUES(?,?,?,?,?,?,?)
              ON CONFLICT(sync_id,sync_version) DO NOTHING`, [version.syncId, version.syncVersion, transition.binding,
              transition.inventory.syncId, transition.inventory.syncVersion, transition.inventory.version, transition.inventory.cursor], false);
          }
        }
        const timestamp = now();
        this.assertOperationalWindow();
        await db.run(`UPDATE master_v3_state SET
          previous_version = active_version, previous_sync_id = active_sync_id,
          active_version = staging_version, active_sync_id = staging_sync_id,
          staging_version = NULL, staging_sync_id = NULL, updated_at = ? WHERE singleton = 1`, [timestamp], false);
        await this.fault?.('activation_after_pointer', { syncId, syncVersion: Number(session.sync_version) });
        await db.run("UPDATE sync_v3_sessions SET status = 'ACTIVE', activated_at = ?, updated_at = ? WHERE sync_id = ?",
          [timestamp, timestamp, syncId], false);
        if (state?.active_sync_id) {
          await db.run("UPDATE sync_v3_sessions SET status = 'ROLLED_BACK', updated_at = ? WHERE sync_id = ? AND status = 'ACTIVE'",
            [timestamp, state.active_sync_id], false);
        }
        if (freshInventory) {
          await this.writeInventorySnapshot(db, { syncId, syncVersion: Number(session.sync_version), contractVersion: Number(session.contract_version) }, freshInventory);
          await this.fault?.('activation_after_inventory', { syncId });
        }
        if (transition) {
          await db.run(`UPDATE master_v3_operational_owner SET sync_id = ?, sync_version = ? WHERE singleton = 1`,
            [syncId, Number(session.sync_version)], false);
        }
        await this.fault?.('activation_after_owner', { syncId });
        this.assertOperationalWindow();
        await this.assertTransitionIdentity(transition);
        if (freshInventory) {
          await this.assertUnusedSourcesAfterWrites();
          const [active, owner, anchor] = await Promise.all([this.getActiveRuntimeVersion(), this.getOperationalOwner(), this.getInventoryAuthority()]);
          if (active?.syncId !== syncId || active.syncVersion !== Number(session.sync_version)
            || owner?.syncId !== syncId || owner.syncVersion !== active.syncVersion || owner.binding !== transition!.binding
            || anchor?.syncId !== syncId || anchor.syncVersion !== active.syncVersion
            || anchor.version !== freshInventory.version || anchor.cursor !== freshInventory.cursor) {
            throw new LargeMasterSyncV3Error('SYNC_V3_CATALOG_TRANSITION_CHANGED');
          }
          await this.assertTransitionIdentity(transition);
          this.assertOperationalWindow();
        }
        await db.execute('COMMIT;', false);
        return { syncId, syncVersion: Number(session.sync_version),
          ...(Number(session.contract_version) >= 2 ? { contractVersion: Number(session.contract_version) } : {}) };
      } catch (error) {
        await db.execute('ROLLBACK;', false).catch(() => undefined);
        throw error;
      }
    }));
  }

  async rollback(): Promise<LargeMasterSyncV3RuntimeVersion> {
    return this.writeLock(() => this.withBaselineMutation(async () => {
      const db = this.connection();
      await db.execute('BEGIN IMMEDIATE TRANSACTION;', false);
      try {
        await this.assertUnmovedBaseline();
        const state = first(await db.query('SELECT * FROM master_v3_state WHERE singleton = 1'));
        if (!state?.previous_sync_id || state.previous_version == null) {
          throw new LargeMasterSyncV3Error('SYNC_V3_PREVIOUS_VERSION_UNAVAILABLE');
        }
        const timestamp = now();
        this.assertOperationalWindow();
        await db.run(`UPDATE master_v3_state SET
          active_version = previous_version, active_sync_id = previous_sync_id,
          previous_version = active_version, previous_sync_id = active_sync_id,
          updated_at = ? WHERE singleton = 1`, [timestamp], false);
        await db.run("UPDATE sync_v3_sessions SET status = 'ACTIVE', updated_at = ? WHERE sync_id = ?",
          [timestamp, state.previous_sync_id], false);
        if (state.active_sync_id) {
          await db.run("UPDATE sync_v3_sessions SET status = 'ROLLED_BACK', updated_at = ? WHERE sync_id = ?",
            [timestamp, state.active_sync_id], false);
        }
        const restored = first(await db.query(
          'SELECT contract_version FROM sync_v3_sessions WHERE sync_id = ?', [state.previous_sync_id],
        ));
        this.assertOperationalWindow();
        await db.execute('COMMIT;', false);
        return { syncId: String(state.previous_sync_id), syncVersion: Number(state.previous_version),
          ...(Number(restored?.contract_version) >= 2
            ? { contractVersion: Number(restored?.contract_version) } : {}) };
      } catch (error) {
        await db.execute('ROLLBACK;', false).catch(() => undefined);
        throw error;
      }
    }));
  }

  async getActiveRuntimeVersion(): Promise<LargeMasterSyncV3RuntimeVersion | null> {
    const state = first(await this.connection().query(`SELECT state.active_sync_id, state.active_version,
      session.contract_version FROM master_v3_state state
      LEFT JOIN sync_v3_sessions session ON session.sync_id = state.active_sync_id
      WHERE state.singleton = 1`));
    return state?.active_sync_id && state.active_version != null
      ? { syncId: String(state.active_sync_id), syncVersion: Number(state.active_version),
        ...(Number(state.contract_version) >= 2 ? { contractVersion: Number(state.contract_version) } : {}) } : null;
  }

  async readOperationalSnapshot(runtime: LargeMasterSyncV3RuntimeVersion, includeCartConfig = false) {
    requireOperationalVersion(runtime);
    const snapshot = `SELECT s.active_sync_id, s.active_version, o.sync_id AS owner_sync_id,
        o.sync_version AS owner_version, o.binding, i.inventory_version, i.cursor,
        i.sync_id AS inventory_sync_id, i.sync_version AS inventory_sync_version
      FROM master_v3_state s
      LEFT JOIN master_v3_operational_owner o ON o.singleton = 1
      LEFT JOIN inventory i ON 1 = 1
      WHERE s.singleton = 1`;
    // A single read projects terminal authority fields and the current snapshot from the same SQLite view.
    // Leave sibling documents, malformed JSON and large projections to the ordinary config reader.
    const cartAuthority = `, snapshot AS (${snapshot}), cart_config AS MATERIALIZED (
      SELECT CASE WHEN json_valid(doc.data) THEN CASE
        WHEN json_extract(doc.data, '$.id') = 'current' AND json_type(doc.data, '$.terminals') = 'array'
        THEN (
          SELECT CASE WHEN count(*) = count(CASE WHEN json_type(value, '$.config') = 'object' THEN 1 END)
            THEN json_group_array(json_object(
              'id', value -> '$.id',
              'config', json_object(
                'erpTerminalId', value -> '$.config.erpTerminalId',
                'currentDeviceId', value -> '$.config.currentDeviceId',
                'erpBinding', value -> '$.config.erpBinding',
                'inventoryScope', value -> '$.config.inventoryScope',
                'pricing', value -> '$.config.pricing',
                'fiscal', value -> '$.config.fiscal'
              )
            )) END
          FROM (SELECT CASE WHEN terminal.type = 'object' THEN terminal.value END AS value
                FROM json_each(doc.data, '$.terminals') terminal)
        )
        END END AS terminals
      FROM documents doc
      WHERE doc.collection_name = 'config' AND doc.doc_id = 'current'
        AND NOT EXISTS (
          SELECT 1 FROM documents sibling
          WHERE sibling.collection_name = 'config' AND sibling.doc_id <> doc.doc_id
        )
    )
    SELECT snapshot.*, CASE WHEN length(cart_config.terminals) <= 65536 THEN cart_config.terminals END AS config_terminals
      FROM (SELECT 1)
      LEFT JOIN snapshot ON 1 = 1 LEFT JOIN cart_config ON 1 = 1`;
    const statement = `WITH inventory AS (${INVENTORY_SNAPSHOT_SQL})${includeCartConfig ? cartAuthority : ' ' + snapshot}`;
    const row = first(await this.connection().query(statement, [runtime.syncId, runtime.syncVersion, runtime.syncId, runtime.syncVersion]));
    const inventory = row?.inventory_version != null
      ? { version: Number(row.inventory_version), cursor: String(row.cursor) } : null;
    return {
      ...(includeCartConfig ? { configTerminals: typeof row?.config_terminals === 'string'
        ? JSON.parse(row.config_terminals) as import('../../types').BusinessConfig['terminals'] : null } : {}),
      active: row?.active_sync_id && row.active_version != null
        ? { syncId: String(row.active_sync_id), syncVersion: Number(row.active_version) } : null,
      inventory,
      inventoryAuthority: inventory && row?.inventory_sync_id && row.inventory_sync_version != null
        ? { ...inventory, syncId: String(row.inventory_sync_id), syncVersion: Number(row.inventory_sync_version), contractVersion: 2 } : null,
      owner: row?.owner_sync_id != null
        ? { syncId: String(row.owner_sync_id), syncVersion: Number(row.owner_version), binding: String(row.binding) } : null,
    };
  }

  async listArticlesPage(runtime: LargeMasterSyncV3RuntimeVersion, afterArticleId: string | null, limit: number): Promise<Record<string, unknown>[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return rows(await this.connection().query(`SELECT a.article_id AS id, a.sku, a.description,
      a.article_type AS type, a.uom, a.taxable, a.tax_ids_json AS taxIdsJson,
      a.family_id AS familyId, a.category_id AS categoryId, a.active
      FROM master_v3_articles a WHERE a.sync_version = ?
      AND a.article_id > COALESCE(?, '') ORDER BY a.article_id LIMIT ?`,
    [runtime.syncVersion, afterArticleId, safeLimit]));
  }

  /** Four bounded SELECTs (three for an empty page); never transfers full records or legacy data. */
  async readProductionCatalogPage(runtime: LargeMasterSyncV3RuntimeVersion, request: V3ProductionCatalogRequest): Promise<V3ProductionCatalogPage> {
    requireOperationalVersion(runtime);
    const limit = Number.isFinite(request.limit) ? Math.max(1, Math.min(100, Math.floor(request.limit!))) : 80;
    const query = (request.query || '').trim().toLowerCase().slice(0, 120);
    const category = request.categoryId;
    const json = "CASE WHEN json_valid(a.record_json) THEN a.record_json ELSE '{}' END";
    const route = `nullif(trim(json_extract(${json}, '$.production_area_id')), '')`;
    const categoryKey = "coalesce(nullif(a.pos_category_id,''),a.pos_category_key,'')";
    const predicate = `a.sync_version = ? AND (? = '' OR instr(lower(coalesce(a.description,'')),?) > 0
      OR instr(lower(coalesce(a.sku,'')),?) > 0 OR a.article_id IN (SELECT b.article_id FROM master_v3_barcodes b
        WHERE b.sync_version=? AND instr(lower(b.barcode),?)>0))
      AND (? IS NULL OR ${categoryKey} = ?)`;
    const values = [runtime.syncVersion, query, query, query, runtime.syncVersion, query, category ?? null, category ?? null];
    const db = this.connection();
    const total = first(await db.query('SELECT count(*) AS total FROM master_v3_articles WHERE sync_version=?', [runtime.syncVersion]));
    const counts = first(await db.query(`SELECT count(*) AS total, coalesce(sum(CASE WHEN a.article_id>coalesce(?,'') THEN 1 ELSE 0 END),0) AS remaining FROM master_v3_articles a WHERE ${predicate}`, [request.afterId ?? null,...values]));
    const page = rows(await db.query(`SELECT a.article_id AS id,a.description AS name,a.sku,${categoryKey} AS categoryId,
      ${route} AS route,json_extract(${json},'$.product_type') AS productType,
      json_extract(${json},'$.restaurant_unsupported') AS unsupported
      FROM master_v3_articles a WHERE ${predicate} AND a.article_id>coalesce(?,'') ORDER BY a.article_id LIMIT ?`, [...values,request.afterId ?? null,limit]));
    // Grouped metadata, never full article JSON, crosses the native bridge.
    const categories = rows(await db.query(`SELECT ${categoryKey} AS id,min(a.pos_category_label) AS label,count(*) AS count
      FROM master_v3_articles a WHERE a.sync_version=? GROUP BY ${categoryKey} ORDER BY id`,[runtime.syncVersion]));
    const assigned = rows(await db.query(`SELECT ${route} AS id,count(*) AS count FROM master_v3_articles a
      WHERE a.sync_version=? AND ${route} IS NOT NULL GROUP BY ${route}`,[runtime.syncVersion]));
    return {total:Number(total?.total || 0),filteredTotal:Number(counts?.total || 0),
      nextCursor:Number(counts?.remaining || 0)>page.length && page.length ? String(page[page.length-1].id) : null,
      rows:page.map(row=>({id:String(row.id),name:String(row.name || row.id),sku:row.sku == null ? null : String(row.sku),
        categoryId:String(row.categoryId || ''),productionAreaId:row.route == null ? null : String(row.route),
        productType:String(row.productType || 'SIMPLE'),unsupported:Number(row.unsupported)===1})),
      categories:categories.map(row=>({id:String(row.id || ''),label:String(row.label || row.id || 'Sin categoría'),count:Number(row.count)})),
      assignedCounts:Object.fromEntries(assigned.map(row=>[String(row.id),Number(row.count)]))};
  }

  async readLabelCatalogArticles(runtime: LargeMasterSyncV3RuntimeVersion, itemIds: string[]): Promise<Record<string, unknown>[]> {
    requireOperationalVersion(runtime);
    if (!itemIds.length || itemIds.length > 100) return [];
    return rows(await this.connection().query(`SELECT record_json FROM master_v3_articles
      WHERE sync_version = ? AND active = 1 AND article_id IN (${itemIds.map(() => '?').join(',')})`,
    [runtime.syncVersion, ...itemIds])).map(operationalRecord);
  }

  async readAdministrativeCatalogPage(runtime: LargeMasterSyncV3RuntimeVersion, request: V3CatalogPageRequest): Promise<V3CatalogPage> {
    requireOperationalVersion(runtime);
    const inventory = await this.getInventorySnapshotVersion(runtime);
    const anchor = await this.getInventoryAuthority();
    if (!inventory || !anchor || inventory.version !== request.inventoryVersion || inventory.cursor !== request.inventoryCursor) {
      throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    }
    const limit = Number.isFinite(request.limit) ? Math.max(1, Math.min(100, Math.floor(request.limit!))) : 25;
    const query = (request.query || '').trim().toLowerCase().slice(0, 120);
    const none = request.category === 'NONE' ? 1 : 0;
    // category_id is raw ERP article.categoryId, not a POS classification label. ALL has no category predicate.
    let predicate = `a.sync_version = ? AND (? = 0 OR trim(coalesce(a.category_id, '')) = '')
      AND (? = '' OR instr(lower(coalesce(a.description, '')), ?) > 0 OR instr(lower(coalesce(a.sku, '')), ?) > 0
        OR a.article_id IN (SELECT c.article_id FROM master_v3_barcodes c
          WHERE c.sync_version = ? AND instr(lower(c.barcode), ?) > 0))`;
    const bindings = [runtime.syncVersion, none, query, query, query, runtime.syncVersion, query];
    if (request.onlyPriced) {
      predicate += ' AND a.article_id IN (SELECT article_id FROM master_v3_prices WHERE sync_version = ? AND tariff_id = ? AND price IS NOT NULL)';
      bindings.push(runtime.syncVersion, request.tariffId);
    }
    const classificationColumns = {
      departmentId: "json_extract(CASE WHEN json_valid(a.record_json) THEN a.record_json ELSE '{}' END, '$.departmentId')",
      sectionId: "json_extract(CASE WHEN json_valid(a.record_json) THEN a.record_json ELSE '{}' END, '$.sectionId')",
      familyId: 'a.family_id',
      brandId: "json_extract(CASE WHEN json_valid(a.record_json) THEN a.record_json ELSE '{}' END, '$.brandId')",
      categoryId: 'a.category_id',
    } as const;
    for (const key of Object.keys(classificationColumns) as Array<keyof typeof classificationColumns>) {
      const value = request[key]?.trim();
      if (!value) continue;
      predicate += ` AND ${classificationColumns[key]} = ?`;
      bindings.push(value);
    }
    const posCategory = normalizeV3CategoryKey(request.posCategoryId);
    if (posCategory) {
      // Configurations still use label keys for some options. UUIDs remain exact identity filters.
      const isCategoryUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(posCategory);
      predicate += isCategoryUuid ? ' AND a.pos_category_id = ?' : ' AND (a.pos_category_id = ? OR a.pos_category_key = ?)';
      bindings.push(posCategory, ...(isCategoryUuid ? [] : [posCategory]));
    }
    if (request.operationalCategoryKeys !== undefined) {
      const keys = [...new Set(request.operationalCategoryKeys.map(normalizeV3CategoryKey).filter(Boolean))];
      predicate += keys.length ? ` AND (CASE WHEN a.pos_category_id <> '' THEN a.pos_category_id ELSE a.pos_category_key END) IN (${keys.map(() => '?').join(',')})` : ' AND 0';
      bindings.push(...keys);
    }
    const db = this.connection();
    const global = first(await db.query(`SELECT COUNT(*) AS total,
      EXISTS(SELECT 1 FROM master_v3_tariffs WHERE sync_version = ? AND tariff_id = ? AND active = 1) AS validTariff
      FROM master_v3_articles WHERE sync_version = ?`, [runtime.syncVersion, request.tariffId, runtime.syncVersion]));
    if (!global?.validTariff) throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_UNAVAILABLE');
    const counts = first(await db.query(`SELECT COUNT(*) AS filteredTotal,
      coalesce(SUM(CASE WHEN a.article_id > coalesce(?, '') THEN 1 ELSE 0 END), 0) AS remaining
      FROM master_v3_articles a WHERE ${predicate}`, [request.afterId ?? null, ...bindings]));
    const page = rows(await db.query(`SELECT a.article_id AS id, a.description AS name, a.sku,
      a.category_id AS categoryId, a.pos_category_id AS posCategoryId, a.pos_category_label AS posCategoryLabel, a.family_id AS familyId,
      ${classificationColumns.departmentId} AS departmentId, ${classificationColumns.sectionId} AS sectionId,
      ${classificationColumns.brandId} AS brandId,
      a.article_type AS type, a.active, a.sellable, p.price, b.qty_on_hand AS stock,
      CASE WHEN b.item_id IS NULL THEN NULL ELSE b.qty_on_hand - b.qty_reserved - b.qty_committed END AS balance
      FROM master_v3_articles a LEFT JOIN master_v3_prices p ON p.sync_version = a.sync_version
        AND p.article_id = a.article_id AND p.tariff_id = ?
      LEFT JOIN master_v3_inventory_balances b ON b.item_id = a.article_id AND b.warehouse_id = ?
        AND EXISTS(SELECT 1 FROM master_v3_inventory_state i WHERE i.singleton = 1 AND i.sync_id = ?
          AND i.sync_version = ? AND i.inventory_version = ? AND i.cursor = ?)
      WHERE ${predicate} AND a.article_id > coalesce(?, '') ORDER BY a.article_id LIMIT ?`,
    [request.tariffId, request.warehouseId, anchor.syncId, anchor.syncVersion, request.inventoryVersion,
      request.inventoryCursor, ...bindings, request.afterId ?? null, limit]));
    const codes = page.length ? rows(await db.query(`SELECT article_id AS id, MIN(barcode) AS barcode
      FROM master_v3_barcodes WHERE sync_version = ? AND article_id IN (${page.map(() => '?').join(',')})
      GROUP BY article_id LIMIT 100`, [runtime.syncVersion, ...page.map(row => row.id)])) : [];
    const barcodes = new Map(codes.map(row => [String(row.id), String(row.barcode)]));
    return { total: Number(global.total), filteredTotal: Number(counts?.filteredTotal || 0),
      nextCursor: Number(counts?.remaining || 0) > page.length && page.length ? String(page[page.length - 1].id) : null,
      rows: page.map(row => ({ id: String(row.id), name: String(row.name || row.id), sku: row.sku == null ? null : String(row.sku),
        barcode: barcodes.get(String(row.id)) ?? null, categoryId: row.categoryId == null ? null : String(row.categoryId),
        departmentId: row.departmentId == null ? null : String(row.departmentId), sectionId: row.sectionId == null ? null : String(row.sectionId),
        familyId: row.familyId == null ? null : String(row.familyId), brandId: row.brandId == null ? null : String(row.brandId),
        posCategoryId: row.posCategoryId == null ? null : String(row.posCategoryId),
        posCategoryLabel: row.posCategoryLabel == null ? null : String(row.posCategoryLabel),
        type: row.type == null ? null : String(row.type), active: Number(row.active) === 1, sellable: Number(row.sellable) === 1,
        price: row.price == null ? null : Number(row.price), balance: row.balance == null ? null : Number(row.balance),
        stock: row.stock == null ? null : Number(row.stock) })) };
  }

  async getOperationalCategories(runtime: LargeMasterSyncV3RuntimeVersion, tariffId: string): Promise<V3OperationalCategory[]> {
    requireOperationalVersion(runtime);
    // Only category metadata crosses the bridge, irrespective of article count.
    const result = await this.connection().query(`SELECT CASE WHEN a.pos_category_id <> '' THEN a.pos_category_id ELSE a.pos_category_key END AS category_key,
      MIN(a.pos_category_label) AS label,
      MAX(CASE WHEN a.pos_category_id <> '' THEN 1 ELSE 0 END) AS has_explicit_id
      FROM master_v3_articles a INDEXED BY idx_master_v3_articles_pos_category
      WHERE a.sync_version = ? AND a.active = 1 AND a.sellable = 1 AND (a.pos_category_id <> '' OR a.pos_category_key <> '')
      AND EXISTS (SELECT 1 FROM master_v3_prices p WHERE p.sync_version = a.sync_version
        AND p.article_id = a.article_id AND p.tariff_id = ? AND p.price >= 0)
      GROUP BY category_key ORDER BY category_key`, [runtime.syncVersion, tariffId]);
    return rows(result).map(row => ({
      key: String(row.category_key),
      label: String(row.label),
      hasExplicitId: row.has_explicit_id == null ? undefined : Number(row.has_explicit_id) === 1,
    }));
  }

  async searchOperationalArticles(runtime: LargeMasterSyncV3RuntimeVersion, query: string, categoryId: V3CategoryFilter = null, limit = 60): Promise<Record<string, unknown>[]> {
    requireOperationalVersion(runtime);
    const normalizedQuery = query.trim().toLowerCase().slice(0, 120);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const structured = categoryId != null && typeof categoryId === 'object' && !Array.isArray(categoryId)
      ? categoryId as { ids: readonly string[]; aliases: readonly string[] } : null;
    const raw = categoryId == null ? [] : typeof categoryId === 'string' ? [categoryId] : structured ? structured.aliases : categoryId as readonly string[];
    const categoryKeys = [...new Set(raw.map(normalizeV3CategoryKey).filter(Boolean))];
    const identityKeys = structured ? [...new Set(structured.ids.map(normalizeV3CategoryKey).filter(Boolean))] : categoryKeys;
    const placeholders = categoryKeys.map(() => '?').join(',');
    const identityPlaceholders = identityKeys.length ? identityKeys.map(() => '?').join(',') : "NULL";
    const selected = categoryId != null;
    const matchesSearch = `record_json IS NOT NULL AND (? = '' OR instr(lower(coalesce(sku, '')), ?) > 0
      OR instr(lower(coalesce(description, '')), ?) > 0)`;
    const searchValues = [normalizedQuery, normalizedQuery, normalizedQuery];
    let statement: string;
    let parameters: unknown[];
    if (!selected) {
      statement = `SELECT record_json FROM master_v3_articles
        WHERE sync_version = ? AND active = 1 AND sellable = 1 AND ${matchesSearch}
        ORDER BY article_id LIMIT ?`;
      parameters = [runtime.syncVersion, ...searchValues, safeLimit];
    } else if (!categoryKeys.length) {
      statement = 'SELECT record_json FROM master_v3_articles WHERE 0';
      parameters = [];
    } else {
      // Arms are disjoint. Their local top K contain the exact global top K;
      // search predicates run before each LIMIT so later matching SKUs are never lost.
      statement = `SELECT record_json FROM (
        SELECT article_id, record_json FROM (
          SELECT article_id, record_json FROM master_v3_articles INDEXED BY idx_master_v3_articles_pos_identity
          WHERE sync_version = ? AND pos_category_id IN (${identityPlaceholders}) AND active = 1 AND sellable = 1
          AND ${matchesSearch} ORDER BY article_id LIMIT ?)
        UNION ALL SELECT article_id, record_json FROM (
          SELECT article_id, record_json FROM master_v3_articles INDEXED BY idx_master_v3_articles_pos_category_legacy
          WHERE sync_version = ? AND pos_category_key IN (${placeholders}) AND coalesce(pos_category_id, '') = ''
          AND active = 1 AND sellable = 1 AND ${matchesSearch} ORDER BY article_id LIMIT ?)
        ) ORDER BY article_id LIMIT ?`;
      parameters = [runtime.syncVersion, ...identityKeys, ...searchValues, safeLimit,
        runtime.syncVersion, ...categoryKeys, ...searchValues, safeLimit, safeLimit];
    }
    const result = await this.connection().query(statement, parameters);
    return rows(result).map(operationalRecord);
  }

  async readOperationalCatalogSale(runtime: LargeMasterSyncV3RuntimeVersion, articleId: string, tariffId: string,
    observe?: (stage: V3CatalogSaleReadStage) => void): Promise<V3CatalogSaleRead> {
    requireOperationalVersion(runtime);
    const db = this.connection();
    observe?.('SQLITE_START');
    let result: QueryResult;
    try {
      // A missing article or price does not hide a valid inventory snapshot.
      result = await db.query(`WITH inventory AS (${INVENTORY_SNAPSHOT_SQL})
        SELECT inventory.inventory_version, inventory.cursor, a.article_id, a.record_json, p.price
        FROM inventory
        LEFT JOIN master_v3_articles a ON a.sync_version = ? AND a.article_id = ? AND a.active = 1 AND a.sellable = 1
        LEFT JOIN master_v3_prices p ON p.sync_version = a.sync_version AND p.article_id = a.article_id AND p.tariff_id = ?`,
      [runtime.syncId, runtime.syncVersion, runtime.syncId, runtime.syncVersion, runtime.syncVersion, articleId, tariffId]);
    } finally {
      observe?.('SQLITE_END');
    }
    const row = first(result);
    if (!row) return { inventory: null, article: null, price: undefined };
    const article = row.article_id == null ? null : operationalRecord(row);
    if (article && (typeof article.id !== 'string' || article.id.trim() !== articleId)) {
      throw new LargeMasterSyncV3Error('SYNC_V3_ARTICLE_INVALID');
    }
    return {
      inventory: { version: Number(row.inventory_version), cursor: String(row.cursor) },
      article,
      price: row.price == null ? undefined : Number(row.price),
    };
  }

  async getOperationalArticle(runtime: LargeMasterSyncV3RuntimeVersion, articleId: string): Promise<Record<string, unknown> | null> {
    requireOperationalVersion(runtime);
    const row = first(await this.connection().query(`SELECT record_json FROM master_v3_articles
      WHERE sync_version = ? AND article_id = ? AND active = 1 AND sellable = 1`,
    [runtime.syncVersion, articleId]));
    return row ? operationalRecord(row) : null;
  }

  async getAdministrativeTariff(runtime: LargeMasterSyncV3RuntimeVersion, tariffId: string): Promise<{ taxIncluded: boolean }> {
    requireOperationalVersion(runtime);
    const row = first(await this.connection().query(`SELECT record_json FROM master_v3_tariffs
      WHERE sync_version = ? AND tariff_id = ? AND active = 1 LIMIT 1`, [runtime.syncVersion, tariffId]));
    const tariff = row ? operationalRecord(row) : null;
    if (typeof tariff?.taxIncluded !== 'boolean') throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_UNAVAILABLE');
    return { taxIncluded: tariff.taxIncluded };
  }

  async getOperationalTariffs(runtime: LargeMasterSyncV3RuntimeVersion): Promise<Record<string, unknown>[]> {
    requireOperationalVersion(runtime);
    const result = await this.connection().query(`SELECT record_json FROM master_v3_tariffs
      WHERE sync_version = ? AND active = 1 ORDER BY tariff_id`, [runtime.syncVersion]);
    return rows(result).map(operationalRecord);
  }

  async getOperationalTaxes(runtime: LargeMasterSyncV3RuntimeVersion): Promise<Record<string, unknown>[]> {
    requireOperationalVersion(runtime);
    const result = await this.connection().query(`SELECT record_json FROM master_v3_taxes
      WHERE sync_version = ? AND active = 1 ORDER BY tax_id`, [runtime.syncVersion]);
    return rows(result).map(operationalRecord);
  }

  async getOperationalVariants(runtime: LargeMasterSyncV3RuntimeVersion, articleId: string): Promise<Record<string, unknown>[]> {
    requireOperationalVersion(runtime);
    const result = await this.connection().query(`SELECT record_json FROM master_v3_variants
      WHERE sync_version = ? AND article_id = ? AND active = 1 ORDER BY variant_id`,
    [runtime.syncVersion, articleId]);
    return rows(result).map(operationalRecord);
  }

  async getPrices(runtime: LargeMasterSyncV3RuntimeVersion, articleIds: string[], tariffId: string): Promise<Array<{ articleId: string; tariffId: string; price: number }>> {
    const ids = [...new Set(articleIds.map(String).filter(Boolean))].slice(0, 500);
    if (!ids.length || !tariffId) return [];
    const placeholders = ids.map(() => '?').join(',');
    return rows(await this.connection().query(`SELECT p.article_id, p.tariff_id, p.price
      FROM master_v3_prices p WHERE p.sync_version = ?
      AND p.tariff_id = ? AND p.article_id IN (${placeholders})`,
    [runtime.syncVersion, tariffId, ...ids])).map(row => ({
      articleId: String(row.article_id), tariffId: String(row.tariff_id), price: Number(row.price),
    }));
  }

  async findBarcode(runtime: LargeMasterSyncV3RuntimeVersion, barcode: string): Promise<{ articleId: string; variantId: string | null } | null> {
    const row = first(await this.connection().query(`SELECT b.article_id, b.variant_id
      FROM master_v3_barcodes b WHERE b.sync_version = ? AND b.barcode = ? LIMIT 1`,
    [runtime.syncVersion, barcode]));
    return row ? { articleId: String(row.article_id), variantId: String(row.variant_id || '') || null } : null;
  }

  private async writeInventorySnapshot(db: SQLiteConnection, runtime: LargeMasterSyncV3RuntimeVersion,
    snapshot: LargeMasterSyncV3InventorySnapshot): Promise<void> {
    requireOperationalVersion(runtime);
    if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 0 || typeof snapshot.cursor !== 'string'
      || !snapshot.cursor.trim() || !Array.isArray(snapshot.balances)) throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_INVALID');
    this.assertOperationalWindow();
    await db.run('DELETE FROM master_v3_inventory_balances', [], false);
    for (let offset = 0; offset < snapshot.balances.length; offset += CHUNK_SUB_BATCH_SIZE) {
      const statements = snapshot.balances.slice(offset, offset + CHUNK_SUB_BATCH_SIZE).map(balance => {
        if (!balance || typeof balance.item_id !== 'string' || !balance.item_id.trim()
          || typeof balance.warehouse_id !== 'string' || !balance.warehouse_id.trim()
          || typeof balance.updated_at !== 'string' || !balance.updated_at.trim()
          || ![balance.qty_on_hand, balance.qty_reserved, balance.qty_committed]
            .every(value => typeof value === 'number' && Number.isFinite(value))) {
          throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_INVALID');
        }
        return { statement: `INSERT INTO master_v3_inventory_balances
          (item_id, warehouse_id, qty_on_hand, qty_reserved, qty_committed, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)`, values: [balance.item_id, balance.warehouse_id,
          balance.qty_on_hand, balance.qty_reserved, balance.qty_committed, balance.updated_at] };
      });
      await this.executeRecordBatch(db, statements);
    }
    await db.run(`INSERT INTO master_v3_inventory_state
      (singleton, sync_id, sync_version, inventory_version, cursor, updated_at)
      VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET sync_id=excluded.sync_id,
      sync_version=excluded.sync_version, inventory_version=excluded.inventory_version,
      cursor=excluded.cursor, updated_at=excluded.updated_at`,
    [runtime.syncId, runtime.syncVersion, snapshot.version, snapshot.cursor, now()], false);
  }

  async replaceInventorySnapshot(runtime: LargeMasterSyncV3RuntimeVersion, snapshot: LargeMasterSyncV3InventorySnapshot): Promise<void> {
    requireOperationalVersion(runtime);
    if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 0
      || typeof snapshot.cursor !== 'string' || !snapshot.cursor.trim()
      || !Array.isArray(snapshot.balances)) {
      throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_INVALID');
    }
    return this.writeLock(() => this.withBaselineMutation(async () => {
      const db = this.connection();
      await db.execute('BEGIN IMMEDIATE TRANSACTION;', false);
      try {
        await this.assertUnmovedBaseline();
        const active = first(await db.query(`SELECT active_sync_id, active_version
          FROM master_v3_state WHERE singleton = 1`));
        if (String(active?.active_sync_id || '') !== runtime.syncId
          || Number(active?.active_version) !== runtime.syncVersion) {
          throw new LargeMasterSyncV3Error('SYNC_V3_RUNTIME_VERSION_CHANGED');
        }
        const previous = first(await db.query(`SELECT sync_id, sync_version, inventory_version, cursor
          FROM master_v3_inventory_state WHERE singleton = 1`));
        if (previous && String(previous.sync_id) === runtime.syncId
          && Number(previous.sync_version) === runtime.syncVersion
          && (snapshot.version < Number(previous.inventory_version)
            || (snapshot.version === Number(previous.inventory_version)
              && snapshot.cursor !== String(previous.cursor)))) {
          throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_STALE');
        }
        await this.writeInventorySnapshot(db, runtime, snapshot);
        this.assertOperationalWindow();
        await db.execute('COMMIT;', false);
      } catch (error) {
        await db.execute('ROLLBACK;', false).catch(() => undefined);
        throw error;
      }
    }));
  }

  async getInventorySnapshotVersion(runtime: LargeMasterSyncV3RuntimeVersion): Promise<{ version: number; cursor: string } | null> {
    requireOperationalVersion(runtime);
    const row = first(await this.connection().query(INVENTORY_SNAPSHOT_SQL,
    [runtime.syncId, runtime.syncVersion, runtime.syncId, runtime.syncVersion]));
    return row ? { version: Number(row.inventory_version), cursor: String(row.cursor) } : null;
  }

  async getInventoryBalance(runtime: LargeMasterSyncV3RuntimeVersion, itemId: string, warehouseId: string): Promise<{
    qtyOnHand: number; qtyReserved: number; qtyCommitted: number;
  } | null> {
    requireOperationalVersion(runtime);
    const row = first(await this.connection().query(`SELECT i.cursor, b.qty_on_hand, b.qty_reserved, b.qty_committed
      FROM master_v3_inventory_state i JOIN master_v3_state s ON s.singleton = 1
      LEFT JOIN master_v3_inventory_balances b ON b.item_id = ? AND b.warehouse_id = ?
      WHERE i.singleton = 1
      AND (s.active_sync_id = i.sync_id AND s.active_version = i.sync_version
        AND s.active_sync_id = ? AND s.active_version = ? OR EXISTS (
        SELECT 1 FROM master_v3_catalog_owners r JOIN master_v3_operational_owner o ON o.singleton = 1
        WHERE r.sync_id = ? AND r.sync_version = ? AND r.binding = o.binding
        AND r.inventory_sync_id = i.sync_id AND r.inventory_sync_version = i.sync_version
        AND r.inventory_version = i.inventory_version AND r.inventory_cursor = i.cursor))`,
    [itemId, warehouseId, runtime.syncId, runtime.syncVersion, runtime.syncId, runtime.syncVersion]));
    if (!row) throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    return row.qty_on_hand == null ? null : {
      qtyOnHand: Number(row.qty_on_hand), qtyReserved: Number(row.qty_reserved),
      qtyCommitted: Number(row.qty_committed),
    };
  }

  async getPragmaSnapshot(): Promise<Record<string, string | number | null>> {
    const result: Record<string, string | number | null> = {};
    for (const name of ['journal_mode', 'synchronous', 'busy_timeout', 'foreign_keys', 'cache_size', 'temp_store']) {
      const row = first(await this.connection().query(`PRAGMA ${name};`));
      result[name] = row ? (Object.values(row)[0] as string | number | null) : null;
    }
    return result;
  }

  async getDatabaseSizeBytes(): Promise<number> {
    const pageCount = first(await this.connection().query('PRAGMA page_count;'));
    const pageSize = first(await this.connection().query('PRAGMA page_size;'));
    return Number(pageCount?.page_count || Object.values(pageCount || {})[0] || 0)
      * Number(pageSize?.page_size || Object.values(pageSize || {})[0] || 0);
  }

  async cleanupExpiredVersions(olderThanIso: string, maxVersions = 1): Promise<number> {
    const limit = Math.max(1, Math.min(5, Math.floor(maxVersions)));
    return this.writeLock(async () => {
      const db = this.connection();
      const hasDocuments = first(await db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='documents'"));
      const financialReferences = hasDocuments ? `AND NOT EXISTS (SELECT 1 FROM documents d, json_each(d.data, '$.items') line
          WHERE d.collection_name IN ('parkedTickets','v3RestoredTicketSources','reservations','transactions','transactionHistory')
          AND (d.collection_name != 'v3RestoredTicketSources' OR json_extract(d.data,'$.state') IN ('PENDING','PARKED'))
          AND json_extract(line.value, '$.v3SaleAuthority.syncVersion') = s.sync_version)` : '';
      const candidates = rows(await db.query(`SELECT s.sync_id, s.sync_version
        FROM sync_v3_sessions s, master_v3_state state
        WHERE state.singleton = 1 AND s.status = 'ROLLED_BACK'
        AND COALESCE(s.activated_at, s.updated_at) < ?
        AND NOT EXISTS (SELECT 1 FROM master_v3_inventory_state i WHERE i.sync_version = s.sync_version)
        ${financialReferences}
        AND s.sync_version NOT IN (
          COALESCE(state.active_version, -1), COALESCE(state.previous_version, -1),
          COALESCE(state.staging_version, -1)
        ) ORDER BY COALESCE(s.activated_at, s.updated_at) LIMIT ?`, [olderThanIso, limit]));
      let removed = 0;
      for (const candidate of candidates) {
        await db.execute('BEGIN IMMEDIATE TRANSACTION;', false);
        try {
          for (const dataset of ['prices', 'barcodes', 'variants', 'articles', 'tariffs', 'taxes'] as const) {
            await db.run(`DELETE FROM master_v3_${dataset} WHERE sync_version = ?`,
              [Number(candidate.sync_version)], false);
          }
          await db.run('DELETE FROM master_v3_catalog_owners WHERE sync_id = ?', [String(candidate.sync_id)], false);
          await db.run('DELETE FROM sync_v3_sessions WHERE sync_id = ?', [String(candidate.sync_id)], false);
          await db.execute('COMMIT;', false);
          removed += 1;
        } catch (error) {
          await db.execute('ROLLBACK;', false).catch(() => undefined);
          throw error;
        }
      }
      return removed;
    });
  }

  private async executeRecordBatch(db: SQLiteConnection, statements: SQLiteStatement[]): Promise<void> {
    if (!statements.length) return;
    if (typeof db.executeSet === 'function') {
      await db.executeSet(statements, false, 'no');
      return;
    }
    // better-sqlite3 and host test adapters do not expose the Capacitor bridge batch API.
    for (const entry of statements) await db.run(entry.statement, entry.values, false);
  }

  private recordStatement(dataset: LargeMasterSyncV3Dataset, version: number, contractVersion: number, row: RecordObject): SQLiteStatement {
    const recordJson = contractVersion >= 2 ? JSON.stringify(row) : null;
    if (dataset === 'articles') {
      const taxIds = Array.isArray(row.taxIds) ? row.taxIds.map(String) : [];
      if (contractVersion >= 2 && (typeof row.active !== 'boolean'
        || typeof row.sellable !== 'boolean' || typeof row.inventoriable !== 'boolean'
        || typeof row.taxable !== 'boolean' || !Array.isArray(row.taxIds)
        || (row.active && row.sellable && (typeof row.name !== 'string' || !row.name.trim())))) {
        throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_ARTICLE_INVALID');
      }
      return { statement: `INSERT INTO master_v3_articles
        (sync_version, article_id, sku, description, article_type, uom, taxable, tax_ids_json,
         family_id, category_id, active, sellable, record_json, pos_category_key, pos_category_label, pos_category_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sync_version, article_id) DO UPDATE SET sku=excluded.sku, description=excluded.description,
        article_type=excluded.article_type, uom=excluded.uom, taxable=excluded.taxable,
        tax_ids_json=excluded.tax_ids_json, family_id=excluded.family_id, category_id=excluded.category_id,
        active=excluded.active, sellable=excluded.sellable, record_json=excluded.record_json,
        pos_category_key=excluded.pos_category_key, pos_category_label=excluded.pos_category_label, pos_category_id=excluded.pos_category_id`,
      values: [version, requiredId(row, 'id'), optionalText(row.sku), optionalText(row.name || row.description), optionalText(row.type),
        optionalText(row.uom), row.taxable === true ? 1 : 0, JSON.stringify(taxIds), optionalText(row.familyId),
        optionalText(row.categoryId), booleanInt(row.active), booleanInt(row.sellable), recordJson,
        normalizeV3CategoryKey(row.category), typeof row.category === 'string' ? row.category.trim() : '', normalizeV3CategoryKey(row.posCategoryId)] };
    }
    if (dataset === 'prices') {
      if (contractVersion >= 2 && (typeof row.price !== 'number'
        || !Number.isFinite(row.price) || row.price < 0)) {
        throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_PRICE_INVALID');
      }
      return { statement: `INSERT INTO master_v3_prices(sync_version, article_id, tariff_id, price) VALUES (?, ?, ?, ?)
        ON CONFLICT(sync_version, article_id, tariff_id) DO UPDATE SET price=excluded.price`,
      values: [version, requiredId(row, 'articleId'), requiredId(row, 'tariffId'), finiteNumber(row.price, 'price')] };
    }
    if (dataset === 'tariffs') {
      if (contractVersion >= 2 && (typeof row.taxIncluded !== 'boolean'
        || typeof row.active !== 'boolean'
        || (row.active && (typeof row.name !== 'string' || !row.name.trim())))) {
        throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_TARIFF_INVALID');
      }
      return { statement: `INSERT INTO master_v3_tariffs(sync_version, tariff_id, code, name, currency, active, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(sync_version, tariff_id) DO UPDATE SET
        code=excluded.code, name=excluded.name, currency=excluded.currency,
        active=excluded.active, record_json=excluded.record_json`,
      values: [version, requiredId(row, 'id'), optionalText(row.code), optionalText(row.name),
        optionalText(row.currency), booleanInt(row.active), recordJson] };
    }
    if (dataset === 'taxes') {
      if (contractVersion >= 2 && (typeof row.active !== 'boolean'
        || (row.active && (typeof row.name !== 'string' || !row.name.trim()
          || typeof row.rate !== 'number' || !Number.isFinite(row.rate)
          || row.rate < 0 || row.rate > 1)))) {
        throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_TAX_INVALID');
      }
      return { statement: `INSERT INTO master_v3_taxes(sync_version, tax_id, code, name, rate, active, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(sync_version, tax_id) DO UPDATE SET
        code=excluded.code, name=excluded.name, rate=excluded.rate,
        active=excluded.active, record_json=excluded.record_json`,
      values: [version, requiredId(row, 'id'), optionalText(row.code), optionalText(row.name),
        row.rate == null ? null : finiteNumber(row.rate, 'rate'), booleanInt(row.active), recordJson] };
    }
    if (dataset === 'variants') {
      if (contractVersion >= 2 && (typeof row.active !== 'boolean'
        || !Array.isArray(row.barcodes) || !row.attributeValues
        || typeof row.attributeValues !== 'object' || Array.isArray(row.attributeValues))) {
        throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_VARIANT_INVALID');
      }
      return { statement: `INSERT INTO master_v3_variants(sync_version, article_id, variant_id, code, description, active, record_json)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(sync_version, article_id, variant_id) DO UPDATE SET
        code=excluded.code, description=excluded.description,
        active=excluded.active, record_json=excluded.record_json`,
      values: [version, requiredId(row, 'articleId'), requiredId(row, 'id'), optionalText(row.code),
        optionalText(row.description), booleanInt(row.active), recordJson] };
    }
    if (dataset === 'barcodes') {
      const barcode = String(row.code ?? row.barcode ?? '').trim();
      if (!barcode) throw new LargeMasterSyncV3Error('SYNC_V3_RECORD_INVALID', 'Falta code/barcode');
      return { statement: `INSERT INTO master_v3_barcodes(sync_version, barcode, article_id, variant_id)
        VALUES (?, ?, ?, ?) ON CONFLICT(sync_version, barcode, article_id, variant_id) DO NOTHING`,
      values: [version, barcode, requiredId(row, 'articleId'), optionalText(row.variantId) || ''] };
    }
    throw new LargeMasterSyncV3Error('SYNC_V3_DATASET_UNSUPPORTED');
  }

}
