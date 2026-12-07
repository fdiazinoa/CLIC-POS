import {build} from 'esbuild';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LARGE_MASTER_SYNC_V3_SCHEMA_SQL } from '../services/db/LargeMasterSyncV3Schema';
import { LargeMasterSyncV3SqliteStore } from '../services/db/LargeMasterSyncV3SqliteStore';
import { CapacitorSQLiteAdapter } from '../services/db/adapters/CapacitorSQLiteAdapter';
import type { DurableDocumentMutation } from '../services/db/DatabaseAdapter';
import { resetLargeMasterSyncV3OperationGateForTests, setLargeMasterSyncV3CriticalOperation } from '../services/sync/LargeMasterSyncV3OperationGate';
import { v3StockSource } from '../services/sync/LargeMasterSyncV3StockAuthority';
import { LargeMasterSyncV3Runtime } from '../services/sync/LargeMasterSyncV3Runtime';
import { LargeMasterSyncV3OperationalCatalog } from '../services/sync/LargeMasterSyncV3OperationalCatalog';
import { beginPosInteraction } from '../utils/interactionPerformance';

const baseline = JSON.stringify(['binding', 'S', 47, 4, 'C']);
const stamp = { binding: 'binding', warehouseId: 'W', syncId: 'S', syncVersion: 47, tariffId: 'T', taxIncluded: false,
  inventoryVersion: 4, inventoryCursor: 'C' };
const oldLine = { id: 'P', cartId: 'old-line', price: 70, quantity: 1, type: 'PRODUCT', isInventoriable: true,
  taxable: true, appliedTaxIds: ['TX'], v3SaleAuthority: stamp };
function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec('CREATE TABLE documents(collection_name TEXT,doc_id TEXT,data TEXT,sort_order INTEGER,updatedAt TEXT,PRIMARY KEY(collection_name,doc_id));');
  sql.exec(LARGE_MASTER_SYNC_V3_SCHEMA_SQL);
  const bridge = { query: async (query: string, values: any[] = []) => ({ values: sql.prepare(query).all(...values) }),
    run: async (query: string, values: any[] = []) => { const result=sql.prepare(query).run(...values);if(query.includes('UPDATE master_v3_operational_owner SET sync_id'))lastActivationWrite();return result; }, execute: async (query: string) => { sql.exec(query); } };
  let tail: Promise<unknown> = Promise.resolve();
  const lock = <T>(operation: () => Promise<T>): Promise<T> => { const next = tail.then(operation); tail = next.catch(() => {}); return next; };
  let fail = false; let lastActivationWrite:()=>void=()=>{};
  const store = new LargeMasterSyncV3SqliteStore(() => bridge, lock, point => { if (fail && point === 'activation_after_pointer') throw Error('disk fault'); });
  const adapter = new CapacitorSQLiteAdapter(); Object.assign(adapter, { db: bridge, isReady: true });
  const article = { id: 'P', name: 'Agua', type: 'PRODUCT', inventoriable: true, uom: 'UN', taxable: true, taxIds: ['TX'],
    active: true, sellable: true, activeWarehouseIds:['W'], operationalFlags: { trackInventory: true }, familyId: 'old-family' };
  function stage(id: string, version: number, price = 85, patch: Record<string, unknown> = {}) {
    sql.prepare(`INSERT INTO sync_v3_sessions(sync_id,sync_version,schema_version,contract_version,status,manifest_json,created_at,updated_at)
      VALUES(?,?,3,2,'VALIDATED','{}','2020','2020')`).run(id, version);
    const row = { ...article, familyId: 'new-family', ...patch };
    sql.prepare(`INSERT INTO master_v3_articles(sync_version,article_id,sku,description,article_type,uom,taxable,tax_ids_json,active,sellable,record_json)
      VALUES(?,?,'BEB003','Agua','PRODUCT','UN',1,'["TX"]',1,1,?)`).run(version, 'P', JSON.stringify(row));
    sql.prepare('INSERT INTO master_v3_tariffs(sync_version,tariff_id,active,record_json) VALUES(?,\'T\',1,?)').run(version, JSON.stringify({ id: 'T', taxIncluded: false, active: true }));
    sql.prepare('INSERT INTO master_v3_taxes(sync_version,tax_id,active,rate,record_json) VALUES(?,\'TX\',1,.18,?)').run(version, JSON.stringify({ id: 'TX',name:'ITBIS', type: 'SALES', rate: .18,active:true }));
    sql.prepare('INSERT INTO master_v3_prices VALUES(?,?,?,?)').run(version, 'P', 'T', price);
    sql.prepare('UPDATE master_v3_state SET staging_sync_id=?,staging_version=? WHERE singleton=1').run(id, version);
  }
  stage('S', 47, 70, { familyId: 'old-family' });
  sql.exec("UPDATE sync_v3_sessions SET status='ACTIVE' WHERE sync_id='S'; UPDATE master_v3_state SET active_sync_id='S',active_version=47,staging_sync_id=NULL,staging_version=NULL WHERE singleton=1; INSERT INTO master_v3_operational_owner VALUES(1,'S',47,'binding'); INSERT INTO master_v3_inventory_state VALUES(1,'S',47,4,'C','now'); INSERT INTO master_v3_inventory_balances VALUES('P','W',100,0,0,'now');");
  const read = (collection: string) => sql.prepare('SELECT data FROM documents WHERE collection_name=? ORDER BY doc_id').all(collection).map(row => String(row.data));
  const insert = (collection: string, document: any) => sql.prepare('INSERT OR REPLACE INTO documents(collection_name,doc_id,data) VALUES(?,?,?)').run(collection, document.id, JSON.stringify(document));
  const transition = async () => ({ assertIdentity:()=>{}, binding: 'binding', expectedCatalog: (await store.getActiveRuntimeVersion())!, inventory: (await store.getInventoryAuthority())! });
  const stock = async () => 100 + await store.getLocalInventoryDelta(baseline, 'P', 'W');
  return { sql, bridge, store, adapter, stage, insert, read, transition, stock, onLastActivationWrite:(callback:()=>void)=>{lastActivationWrite=callback;}, fail: (value: boolean) => { fail = value; } };
}
function financial(id: string, quantity: number, version = 47, sourceId = 'S'): DurableDocumentMutation[] {
  const scope = { v3Binding: 'binding', v3WarehouseId: 'W', v3InventoryBaseline: baseline };
  const current = { syncId: sourceId, syncVersion: version, binding: 'binding' };
  return [{ collectionName: 'transactions', document: { id, ...scope }, requireAbsent: true, v3CurrentCatalog: current,
    v3StockRequirements: [{ baseline, productId: 'P', warehouseId: 'W', quantity }] },
    { collectionName: 'inventoryLedger', document: { id: 'ledger-' + id, ...scope, productId: 'P', warehouseId: 'W', qtyOut: quantity, qtyIn: 0, syncStatus: 'PENDING' }, requireAbsent: true, v3CurrentCatalog: current }];
}

test('operational snapshot matches the separate reads before and after catalog rotation', async () => {
  const f = fixture();
  try {
    const compare = async (version: {syncId: string; syncVersion: number; contractVersion: number}) => {
      const snapshot = await f.adapter.masterSyncV3Store.readOperationalSnapshot(version);
      const active = await f.store.getActiveRuntimeVersion();
      assert.deepEqual(snapshot.active, active && { syncId: active.syncId, syncVersion: active.syncVersion });
      assert.deepEqual(snapshot.inventory, await f.store.getInventorySnapshotVersion(version));
      assert.deepEqual(snapshot.inventoryAuthority, await f.store.getInventoryAuthority());
      assert.deepEqual(snapshot.owner, await f.store.getOperationalOwner());
    };
    const original = { syncId: 'S', syncVersion: 47, contractVersion: 2 };
    await compare(original);
    f.stage('N', 102);
    await f.store.activateCatalogOnly('N', await f.transition());
    await compare({ syncId: 'N', syncVersion: 102, contractVersion: 2 });
    await compare(original);
  } finally { f.sql.close(); }
});

test('traced V3 add batches the initial snapshot, article and exact tariff price behind the native write lane', async () => {
  const f = fixture();
  try {
    const runtime = (await LargeMasterSyncV3Runtime.open(f.adapter.masterSyncV3Store))!;
    const catalog = await LargeMasterSyncV3OperationalCatalog.open({ runtime, inventoryVersion: 4, inventoryCursor: 'C' }, 'T', 'W');
    const legacy = await catalog.get('P');
    const stages = ['ADD_CATALOG_PRIMARY_QUEUE_START', 'ADD_CATALOG_PRIMARY_QUEUE_END',
      'ADD_CATALOG_PRIMARY_SQLITE_START', 'ADD_CATALOG_PRIMARY_SQLITE_END'] as const;
    const trace = beginPosInteraction('ADD_TICKET_ITEM');
    const queries: string[] = [];
    const query = f.bridge.query;
    f.bridge.query = async (...args) => { queries.push(args[0]); return query(...args); };
    let release!: () => void;
    const blocker = new Promise<void>(resolve => { release = resolve; });
    const hold = (f.adapter as unknown as { withWriteLock(work: () => Promise<void>): Promise<void> })
      .withWriteLock(() => blocker);
    const reading = catalog.get('P', trace, true);
    try {
      await Promise.resolve();
      assert.ok(trace.stages[stages[0]] !== undefined);
      assert.equal(trace.stages[stages[1]], undefined);
      assert.deepEqual(queries, []);
    } finally { release(); }
    await hold;
    assert.deepEqual(await reading, legacy);
    assert.deepEqual(Object.keys(trace.stages).filter(stage => stage.startsWith('ADD_CATALOG_PRIMARY_')), [...stages]);
    assert.equal(queries.length, 3); // Primary read, combined balance and variants, final snapshot.
    assert.match(queries[1], /master_v3_inventory_balances/);
    assert.match(queries[1], /master_v3_variants/);
    assert.match(queries[0], /WITH inventory AS/);
    assert.match(queries[0], /master_v3_articles[\s\S]*master_v3_prices/);
    assert.ok(trace.stages.ADD_CATALOG_SNAPSHOT_AFTER_END !== undefined);

    queries.length = 0;
    assert.deepEqual(await catalog.get('P', undefined, true), legacy);
    assert.equal(queries.length, 3);

    const read = (articleId: string, tariffId: string) =>
      f.adapter.masterSyncV3Store.readOperationalCatalogSale(runtime.version, articleId, tariffId);
    const noPrice = await read('P', 'OTHER');
    assert.ok(noPrice.article);
    assert.equal(noPrice.price, undefined);
    assert.equal((await read('missing', 'T')).article, null);
    f.sql.exec("UPDATE master_v3_articles SET sellable = 0 WHERE article_id = 'P'");
    assert.equal((await read('P', 'T')).article, null);
    f.sql.exec("UPDATE master_v3_articles SET sellable = 1 WHERE article_id = 'P'");
    f.bridge.query = async (...args) => {
      const result = await query(...args);
      if (args[0].includes('FROM master_v3_variants')) f.sql.exec("UPDATE master_v3_inventory_state SET cursor = 'changed'");
      return result;
    };
    const stale = beginPosInteraction('ADD_TICKET_ITEM');
    await assert.rejects(() => catalog.get('P', stale, true), /SYNC_V3_INVENTORY_NOT_READY/);
    assert.ok(stale.stages.ADD_CATALOG_SUPPORT_END !== undefined);
    assert.ok(stale.stages.ADD_CATALOG_SNAPSHOT_AFTER_END !== undefined);
    const outdated = beginPosInteraction('ADD_TICKET_ITEM');
    await assert.rejects(() => catalog.get('P', outdated, true), /SYNC_V3_INVENTORY_NOT_READY/);
    assert.equal(outdated.stages.ADD_CATALOG_SUPPORT_START, undefined);
  } finally { f.sql.close(); }
});

test('the fiscal authority read preserves the relevant config JSON and omits unrelated data', async () => {
  const f = fixture();
  try {
    const config = { companyInfo: { rnc: '101010101', name: 'QA' },
      terminals: [{ id: 'T', config: { fiscal: { enabled: false, environment: 0 } } }],
      products: [{ id: 'unused' }] };
    const put = f.sql.prepare("INSERT INTO documents(collection_name,doc_id,data) VALUES ('config','current',?)");
    put.run(JSON.stringify(config));
    assert.deepEqual(await f.adapter.readOfflineFiscalAuthorityConfig(), {
      companyInfo: { rnc: config.companyInfo.rnc }, terminals: config.terminals,
    });
    f.sql.exec("UPDATE documents SET data='malformed' WHERE collection_name='config'");
    assert.equal(await f.adapter.readOfflineFiscalAuthorityConfig(), null);
  } finally { f.sql.close(); }
});

test('real SQLite catalog-only 70→85 preserves stock anchor and PENDING/APPLIED deltas across three generations/restart', async () => {
  const f = fixture();
  try {
    await f.adapter.saveDocumentsAtomically(financial('old-sale', 1)); assert.equal(await f.stock(), 99);
    const beforeLedger = f.read('inventoryLedger'); const anchor = JSON.stringify(await f.store.getInventoryAuthority());
    const ticket = { id: 'ticket', tableId: '12', items: [oldLine] }; f.insert('parkedTickets', ticket);
    for (const [id, version] of [['N', 102], ['N2', 103], ['N3', 104]] as const) {
      f.stage(id, version); const transition = await f.transition(); await f.store.activateCatalogOnly(id, transition);
      assert.equal(await f.stock(), 99); assert.deepEqual(f.read('inventoryLedger'), beforeLedger);
      assert.equal(JSON.stringify(await f.store.getInventoryAuthority()), anchor);
      assert.deepEqual(f.read('parkedTickets'), [JSON.stringify(ticket)]);
      const runtime = (await f.store.getActiveRuntimeVersion())!;
      assert.deepEqual(await f.store.getInventorySnapshotVersion(runtime), { version: 4, cursor: 'C' });
      const page = await f.store.readAdministrativeCatalogPage(runtime, { tariffId: 'T', warehouseId: 'W', inventoryVersion: 4, inventoryCursor: 'C' });
      assert.equal(page.rows[0].price, 85);
      await f.store.cleanupExpiredVersions('2099', 5);
    }
    const restarted = new LargeMasterSyncV3SqliteStore(() => ({ query: async (q, p = []) => ({ values: f.sql.prepare(q).all(...p as any[]) }), run: async (q, p = []) => f.sql.prepare(q).run(...p as any[]), execute: async q => { f.sql.exec(q); } }), async op => op());
    assert.equal((await restarted.getOperationalOwner())?.syncVersion, 104);
    assert.equal(await restarted.getLocalInventoryDelta(baseline, 'P', 'W'), -1);
    await f.adapter.saveDocumentsAtomically(financial('new-sale', 1, 104, 'N3')); assert.equal(await f.stock(), 98);
    const ledger = JSON.parse(f.read('inventoryLedger')[0]); ledger.syncStatus = 'APPLIED_ERP'; f.insert('inventoryLedger', ledger);
    assert.equal(await f.stock(), 98); await assert.rejects(f.store.assertCanRefresh(), /INVENTORY_COVERAGE_REQUIRED/);
  } finally { f.sql.close(); }
});

test('adding tariffs activates their exact prices without changing the inventory baseline or historical documents', async () => {
  const f = fixture();
  try {
    await f.adapter.saveDocumentsAtomically(financial('old-sale', 1));
    const ledger = f.read('inventoryLedger');
    const sales = f.read('transactions');
    const anchor = await f.store.getInventoryAuthority();

    f.stage('N', 102);
    const tariff = f.sql.prepare('INSERT INTO master_v3_tariffs(sync_version,tariff_id,active,record_json) VALUES(102,?,1,?)');
    const price = f.sql.prepare("INSERT INTO master_v3_prices VALUES(102,'P',?,?)");
    for (const [id, amount] of [['MAYORISTA', 60], ['ERP', 65]] as const) {
      tariff.run(id, JSON.stringify({ id, taxIncluded: true, active: true }));
      price.run(id, amount);
    }
    await f.store.activateCatalogOnly('N', await f.transition());

    const runtime = (await f.store.getActiveRuntimeVersion())!;
    assert.deepEqual((await f.store.getOperationalTariffs(runtime)).map(row => row.id).sort(), ['ERP', 'MAYORISTA', 'T']);
    for (const [tariffId, amount] of [['MAYORISTA', 60], ['ERP', 65], ['T', 85]] as const) {
      const page = await f.store.readAdministrativeCatalogPage(runtime, { tariffId, warehouseId: 'W', inventoryVersion: 4, inventoryCursor: 'C' });
      assert.equal(page.rows[0].price, amount);
    }
    assert.deepEqual(await f.store.getInventoryAuthority(), anchor);
    assert.deepEqual(f.read('inventoryLedger'), ledger);
    assert.deepEqual(f.read('transactions'), sales);
    assert.equal(await f.stock(), 99);
  } finally { f.sql.close(); }
});

for (const change of ['remove', 'change tax inclusion'] as const) {
  test(`adding tariffs does not permit an existing tariff to ${change}`, async () => {
    const f = fixture();
    try {
      f.stage('N', 102);
      f.sql.prepare('INSERT INTO master_v3_tariffs(sync_version,tariff_id,active,record_json) VALUES(102,?,1,?)')
        .run('NEW', JSON.stringify({ id: 'NEW', taxIncluded: false, active: true }));
      if (change === 'remove') {
        f.sql.exec("DELETE FROM master_v3_prices WHERE sync_version=102 AND tariff_id='T'; DELETE FROM master_v3_tariffs WHERE sync_version=102 AND tariff_id='T';");
      } else {
        f.sql.prepare("UPDATE master_v3_tariffs SET record_json=? WHERE sync_version=102 AND tariff_id='T'")
          .run(JSON.stringify({ id: 'T', taxIncluded: true, active: true }));
      }
      await assert.rejects(f.store.activateCatalogOnly('N', await f.transition()), {
        code: 'SYNC_V3_CATALOG_SEMANTICS_CHANGED',
        baselineMigration: { change: { dataset: 'tariffs', recordId: 'T', fromVersion: 47, toVersion: 102,
          fields: change === 'remove' ? [{ field: 'registro', before: 'presente', after: 'ausente' }]
            : [{ field: 'taxIncluded', before: 'false', after: 'true' }] } },
      });
      assert.equal((await f.store.getActiveRuntimeVersion())?.syncVersion, 47);
    } finally { f.sql.close(); }
  });
}

test('activation fault restores pointer/owner/receipts atomically; foreign collision and replay binding deny', async () => {
  const f = fixture(); try {
    f.stage('N', 102); const transition = await f.transition(); f.fail(true);
    await assert.rejects(f.store.activateCatalogOnly('N', transition), /disk fault/);
    assert.equal((await f.store.getOperationalOwner())?.syncId, 'S'); assert.equal((await f.store.getActiveRuntimeVersion())?.syncId, 'S');
    assert.equal(f.sql.prepare('SELECT COUNT(*) AS count FROM master_v3_catalog_owners').get()?.count, 0);
    f.fail(false); f.sql.exec("INSERT INTO master_v3_catalog_owners VALUES('N',102,'foreign','S',47,4,'C');");
    await assert.rejects(f.store.activateCatalogOnly('N', transition), /RETAINED_OWNER_REQUIRED/);
    assert.equal((await f.store.getActiveRuntimeVersion())?.syncId, 'S');
    f.sql.exec("DELETE FROM master_v3_catalog_owners;"); await f.store.activateCatalogOnly('N', transition);
    await f.store.activateCatalogOnly('N', transition);
    await assert.rejects(f.store.activateCatalogOnly('N', { ...transition, binding: 'foreign' }), /TRANSITION_CHANGED/);
  } finally { f.sql.close(); }
});

for (const patch of [{ uom: 'KG' }, { inventoriable: false }, { taxable: false }, { operationalFlags: { trackInventory: false } }]) test(`overlap semantics ${JSON.stringify(patch)} deny without owner/anchor changes`, async () => {
  const f = fixture(); try { f.stage('N', 102, 85, patch); await assert.rejects(f.store.activateCatalogOnly('N', await f.transition()), /SEMANTICS_CHANGED/);
    assert.equal((await f.store.getOperationalOwner())?.syncId, 'S'); assert.equal(await f.stock(), 100);
  } finally { f.sql.close(); }
});

test('native retained mixed old70/new85 requires actual ticket CAS, closes once and rejects loose old stamps', async () => {
  const f = fixture(); try {
    const ticket = { id: 'ticket', tableId: '12', items: [oldLine], paymentFraction: { parts: [{ status: 'PAID' }, { status: 'PENDING' }] } };
    f.insert('parkedTickets', ticket); f.stage('N', 102); await f.store.activateCatalogOnly('N', await f.transition());
    const newLine = { ...oldLine, cartId: 'new-line', price: 85, v3SaleAuthority: { ...stamp, syncId: 'N', syncVersion: 102, inventorySyncId: 'S', inventorySyncVersion: 47 } };
    const documents = financial('mixed', 2, 102, 'N');
    Object.assign(documents[0].document, { items: [oldLine, newLine], restaurantOrderId: 'ticket' });
    await assert.rejects(f.adapter.saveDocumentsAtomically(documents), /RETAINED_SOURCE_REQUIRED/);
    assert.deepEqual(f.read('transactions'), []);
    documents[0].v3ExpectedRetainedDocument = { collection: 'parkedTickets', id: 'ticket', expected: JSON.stringify(ticket) };
    const changed = { ...ticket, paymentFraction: { parts: [{ status: 'PAID' }, { status: 'PAID' }] } }; f.insert('parkedTickets', changed);
    await assert.rejects(f.adapter.saveDocumentsAtomically(documents), /RETAINED_TICKET_CHANGED/);
    documents[0].v3ExpectedRetainedDocument.expected = JSON.stringify(changed);
    documents.push({ collectionName: 'v3TicketSettlements', document: { id: 'ticket', transactionId: 'mixed' }, requireAbsent: true,
      v3ExpectedRetainedDocument: documents[0].v3ExpectedRetainedDocument });
    await f.adapter.saveDocumentsAtomically(documents); assert.equal(await f.stock(), 98);
    assert.equal(JSON.parse(f.read('transactions')[0]).items[0].price, 70); assert.equal(JSON.parse(f.read('transactions')[0]).items[1].price, 85);
    const replay = financial('replay', 2, 102, 'N'); Object.assign(replay[0].document, documents[0].document, { id: 'replay' }); replay[0].v3ExpectedRetainedDocument = documents[0].v3ExpectedRetainedDocument;
    await assert.rejects(f.adapter.saveDocumentsAtomically(replay), /RETAINED_TICKET_CHANGED/); assert.equal(await f.stock(), 98);
  } finally { f.sql.close(); }
});

test('partial stock stamps are invalid and active payment blocks catalog activation', async () => {
  assert.throws(() => v3StockSource({ ...stamp, inventorySyncId: 'S' }), /STOCK_AUTHORITY_INVALID/);
  const f = fixture(); try { f.stage('N', 102); const transition = await f.transition(); setLargeMasterSyncV3CriticalOperation('PAYMENT', true);
    await assert.rejects(f.store.activateCatalogOnly('N', transition), /OPERATIONAL_WINDOW_HELD/);
    assert.equal((await f.store.getOperationalOwner())?.syncId, 'S');
  } finally { resetLargeMasterSyncV3OperationGateForTests(); f.sql.close(); }
});

test('initial unchanged owned generation derives receipt atomically without moving inventory',async()=>{
 const f=fixture();try { const anchor=JSON.stringify(await f.store.getInventoryAuthority());
  await f.store.activateCatalogOnly('S',await f.transition());
  assert.ok(await f.store.getCatalogReceipt({syncId:'S',syncVersion:47},'binding'));
  assert.equal(JSON.stringify(await f.store.getInventoryAuthority()),anchor);
  await assert.rejects(f.store.activateCatalogOnly('S',{...await f.transition(),binding:'foreign'}),/TRANSITION_CHANGED/);
 }finally{f.sql.close();}
});

test('native direct claim survives parked replacement, reuses identity and rejects forged/closed sources',async()=>{
 const f=fixture();try{
  const ticket={id:'direct',items:[oldLine]};f.insert('parkedTickets',ticket);
  f.stage('N',102);await f.store.activateCatalogOnly('N',await f.transition());
  const claim={...ticket,state:'PENDING',v3Binding:'binding',v3WarehouseId:'W',v3InventoryBaseline:baseline,restaurantOrderId:'direct'};
  const current={syncId:'N',syncVersion:102,binding:'binding'};
  const source={collection:'parkedTickets',id:'direct',expected:JSON.stringify(ticket)};
  const mutation:DurableDocumentMutation={collectionName:'v3RestoredTicketSources',document:claim,requireAbsent:true,v3CurrentCatalog:current,v3ExpectedRetainedDocument:source};
  await f.adapter.saveDocumentsAtomically([mutation]);
  f.sql.exec("DELETE FROM documents WHERE collection_name='parkedTickets';");
  assert.equal(f.read('v3RestoredTicketSources').length,1);assert.equal(await f.stock(),100);
  const changed={...claim,items:[{...oldLine,price:999}]};
  await assert.rejects(f.adapter.saveDocumentsAtomically([{...mutation,requireAbsent:false,expectedDocument:JSON.stringify(claim),document:changed,
    v3ExpectedRetainedDocument:{collection:'v3RestoredTicketSources',id:'direct',expected:JSON.stringify(claim)}}]),/RETAINED_LINE_CHANGED/);
  const documents=financial('direct-sale',1,102,'N');Object.assign(documents[0].document,{items:[oldLine],restaurantOrderId:'direct'});
  documents[0].v3ExpectedRetainedDocument={collection:'v3RestoredTicketSources',id:'direct',expected:JSON.stringify(claim)};
  documents.push({collectionName:'v3TicketSettlements',document:{id:'direct',transactionId:'direct-sale'},requireAbsent:true,v3ExpectedRetainedDocument:documents[0].v3ExpectedRetainedDocument});
  await f.adapter.saveDocumentsAtomically(documents);assert.equal(await f.stock(),99);
  assert.equal(await f.adapter.isV3TicketClosed('direct'),true);
  await assert.rejects(f.adapter.saveDocumentsAtomically([{...mutation,requireAbsent:false,expectedDocument:JSON.stringify(claim),
    v3ExpectedRetainedDocument:{collection:'v3RestoredTicketSources',id:'direct',expected:JSON.stringify(claim)}}]),/RETAINED_TICKET_CHANGED/);
 }finally{f.sql.close();}
});

test('completed pre-upgrade sale closes stale parked source without new settlement marker',async()=>{
 const f=fixture();try{
  const ticket={id:'old-completed',items:[oldLine]};f.insert('parkedTickets',ticket);
  f.insert('transactions',{id:'507-sale',type:'SALE',restaurantOrderId:ticket.id,items:[oldLine]});
  f.stage('N',102);await f.store.activateCatalogOnly('N',await f.transition());
  assert.equal(await f.adapter.isV3TicketClosed(ticket.id),true);
  const documents=financial('illegal-replay',1,102,'N');Object.assign(documents[0].document,{items:[oldLine],restaurantOrderId:ticket.id});
  documents[0].v3ExpectedRetainedDocument={collection:'parkedTickets',id:ticket.id,expected:JSON.stringify(ticket)};
  await assert.rejects(f.adapter.saveDocumentsAtomically(documents),/RETAINED_TICKET_CHANGED/);assert.equal(await f.stock(),100);
 }finally{f.sql.close();}
});

test('public direct claim recovery/repark/cancel keeps one native CAS identity',async()=>{
  const f=fixture();try{
   const ticket={id:'waiting',name:'Venta directa',directSaleOwnerId:'cashier-a',items:[oldLine]};f.insert('parkedTickets',ticket);f.stage('N',102);await f.store.activateCatalogOnly('N',await f.transition());
   const db={getDocument:async(collection:string,id:string)=>{const row=f.sql.prepare('SELECT data FROM documents WHERE collection_name=? AND doc_id=?').get(collection,id);return row?JSON.parse(String(row.data)):null;},
    get:async(collection:string)=>collection==='config'?{}:f.read(collection).map(value=>JSON.parse(value))};
   let afterValidation = () => {};
   const session={binding:'binding',ready:{runtime:{version:{syncId:'N',syncVersion:102}}},assertCurrent:async()=>{
     assert.equal((await f.store.getOperationalOwner())?.syncId,'N');},projectConfig:async(value:any)=>value,validate:async()=>afterValidation()};
   Object.assign(globalThis,{__directClaim:{db,adapter:f.adapter,session}});
   const mocks:Record<string,string>={'../../utils/db':'export const db=globalThis.__directClaim.db;',
     '../db':'export const dbAdapter=globalThis.__directClaim.adapter;',
     './LargeMasterSyncV3OperationalSession':`export const getLargeMasterSyncV3OperationalSession=async()=>globalThis.__directClaim.session;export const v3InventoryBaselineKey=()=>${JSON.stringify(baseline)};`};
   const bundled=await build({entryPoints:[new URL('../services/sync/LargeMasterSyncV3DirectTicketSource.ts',import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'node',plugins:[{name:'claim-io',setup(b){
     b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'fixture'}:undefined);b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:mocks[a.path],loader:'js'}));}}]});
   const helper=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64'));
   let authorized = false;
   const assertOwner = (candidate: typeof ticket) => {
     assert.equal(candidate.directSaleOwnerId, 'cashier-a');
     if (!authorized) throw Error('DENIED');
   };
   await assert.rejects(helper.claimV3DirectTicket('waiting', assertOwner), /DENIED/);
   assert.equal(f.read('v3RestoredTicketSources').length, 0);
   authorized = true;
   afterValidation = () => { authorized = false; };
   await assert.rejects(helper.claimV3DirectTicket('waiting', assertOwner), /DENIED/);
   assert.equal(f.read('v3RestoredTicketSources').length, 0);
   authorized = true;
   afterValidation = () => {};
   const first = await helper.claimV3DirectTicket('waiting', assertOwner);
   assert.equal((await helper.readV3DirectWaitingTickets([ticket])).length,1);
   f.sql.exec("DELETE FROM documents WHERE collection_name='parkedTickets';");
   assert.equal((await helper.readV3DirectWaitingTickets([])).length,1);
   f.insert('activeCartDraft', {
     id:'waiting', status:'ACTIVE', directSaleOwnerId:'cashier-a', retainedCheckpointId:first.retainedCheckpointId,
     total:8, selectedCustomer:{id:'client-1',name:'Cliente local'},items:[{...oldLine,quantity:2}],
   });
   const restarted = await helper.claimV3DirectTicket('waiting', assertOwner);
   assert.equal(restarted.ticket.items[0].quantity,2);
   assert.equal(restarted.ticket.customerId,'client-1');
   assert.notEqual(restarted.retainedCheckpointId,first.retainedCheckpointId);
   assert.equal(f.read('v3RestoredTicketSources').length,1);
   await helper.updateV3DirectTicket('waiting',{...ticket,directSaleOwnerId:'cashier-b'});
   const reparked=JSON.parse(f.read('v3RestoredTicketSources')[0]);
   assert.equal(reparked.state,'PARKED');
   assert.equal(reparked.directSaleOwnerId,'cashier-a');
   const reopened = await helper.claimV3DirectTicket('waiting', assertOwner);
   assert.equal(reopened.ticket.items[0].quantity,oldLine.quantity);
   await helper.updateV3DirectTicket('waiting');
   assert.equal((await helper.readV3DirectWaitingTickets([ticket])).length,0);
   await assert.rejects(helper.claimV3DirectTicket('waiting', assertOwner),/RETAINED_TICKET_CHANGED/);
   assert.equal(await f.stock(),100);
  }finally{f.sql.close();}
 });

test('native new tracked item with negative sales allowed still requires real stock-anchor coverage',async()=>{
 const f=fixture();try{f.stage('N',102);await f.store.activateCatalogOnly('N',await f.transition());
 const documents=financial('missing-covered-sale',1,102,'N');
 Object.assign(documents[0].document,{items:[{...oldLine,id:'NEW',allowNegativeStock:true,v3SaleAuthority:{...stamp,syncId:'N',syncVersion:102,inventorySyncId:'S',inventorySyncVersion:47}}]});
 documents[0].v3StockRequirements=[];
 await assert.rejects(f.adapter.saveDocumentsAtomically(documents),/INVENTORY_COVERAGE_REQUIRED/);
 assert.deepEqual(f.read('transactions'),[]);assert.equal(await f.stock(),100);
 }finally{f.sql.close();}
});

test('actual operational validation accepts saved old70/current85 and rejects loose or forged retained carts',async()=>{
  const f=fixture();try{
   f.stage('N',102);await f.store.activateCatalogOnly('N',await f.transition());
   const identity={tenantId:'tenant',terminalId:'terminal',deviceId:'device',syncToken:'token',erpSyncBaseUrl:'https://erp.test/api/sync'};
   const origin='https://download.test';const binding=JSON.stringify([identity.tenantId,identity.terminalId,identity.deviceId,identity.erpSyncBaseUrl,origin]);
   f.sql.prepare('UPDATE master_v3_operational_owner SET binding=?').run(binding);f.sql.prepare('UPDATE master_v3_catalog_owners SET binding=?').run(binding);
   const db={getDocument:async(collection:string,id:string)=>{const row=f.sql.prepare('SELECT data FROM documents WHERE collection_name=? AND doc_id=?').get(collection,id);return row?JSON.parse(String(row.data)):null;}};
   Object.assign(globalThis,{__realSession:{db,adapter:f.adapter,identity}});
   const mocks:Record<string,string>={'../../utils/db':'export const db=globalThis.__realSession.db;','../db':'export const dbAdapter=globalThis.__realSession.adapter;',
     './LargeMasterSyncV3BoundTransport':`export const readLargeMasterSyncV3BoundIdentity=()=>({...globalThis.__realSession.identity});export const validatedLargeMasterSyncV3ErpSyncBase=value=>value;export const createLargeMasterSyncV3BoundClient=()=>{throw Error('not downloaded in validation');};`,
     './LargeMasterSyncV3Platform':'export const assertLargeMasterSyncV3NativeAndroid=()=>{};',
     './LargeMasterSyncV3DownloadOrigin':`export const largeMasterSyncV3DownloadOrigin=()=>${JSON.stringify(origin)};`};
   const bundled=await build({entryPoints:[new URL('../services/sync/LargeMasterSyncV3OperationalSession.ts',import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'node',plugins:[{name:'session-io',setup(b){
    b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'fixture'}:undefined);b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:mocks[a.path],loader:'js'}));}}]});
   const helper=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64'));
   const {LargeMasterSyncV3Runtime}=await import('../services/sync/LargeMasterSyncV3Runtime');
   const runtime=LargeMasterSyncV3Runtime.retained(f.store,{syncId:'N',syncVersion:102,contractVersion:2});
   const session=new helper.LargeMasterSyncV3OperationalSession({runtime,inventorySyncId:'S',inventorySyncVersion:47,inventoryVersion:4,inventoryCursor:'C'},binding,f.store,origin,identity);
   const catalog=await session.catalog('T','W');const current=await catalog.get('P');
   const previous=LargeMasterSyncV3Runtime.retained(f.store,{syncId:'S',syncVersion:47,contractVersion:2});
   const {LargeMasterSyncV3OperationalCatalog}=await import('../services/sync/LargeMasterSyncV3OperationalCatalog');
   const oldCatalog=await LargeMasterSyncV3OperationalCatalog.open({runtime:previous,inventorySyncId:'S',inventorySyncVersion:47,inventoryVersion:4,inventoryCursor:'C'},'T','W');
   const saved={...(await oldCatalog.get('P'))!.product,cartId:'old',quantity:1,v3SaleAuthority:{...(await oldCatalog.get('P'))!.authority,binding,warehouseId:'W'}};
   const added={...current.product,cartId:'new',quantity:1,v3SaleAuthority:{...current.authority,binding,warehouseId:'W'}};
   const ticket={id:'table-source',tableId:'12',items:[saved]};f.insert('parkedTickets',ticket);
   const config=await session.projectConfig({terminals:[],tariffs:[],taxes:[]});
   const context=await session.validate(config,[saved,added],'T','W','SALE',undefined,{ticketId:ticket.id,tableId:'12'});
   assert.equal(context.id,ticket.id);assert.equal(saved.price,70);assert.equal(added.price,85);
   await assert.rejects(session.validate(config,[saved,added],'T','W'),/CART_MIXED_VERSION/);
   await assert.rejects(session.validate(config,[{...saved,price:999},added],'T','W','SALE',undefined,{ticketId:ticket.id}),/RETAINED_LINE_CHANGED/);
   // TableMap creates this durable empty account before the first product click.
   const empty={id:'new-table-account',tableId:'13',items:[],total:0};f.insert('parkedTickets',empty);
   const first=await session.validate(config,[added],'T','W','SALE',undefined,{ticketId:empty.id,tableId:'13'});
   assert.equal(first.expected,JSON.stringify(empty));
   await assert.rejects(session.validate(config,[saved,added],'T','W','SALE',undefined,{ticketId:empty.id,tableId:'13'}),/RETAINED_LINE_CHANGED/);
   await assert.rejects(session.validate(config,[added],'T','W','SALE',undefined,{ticketId:empty.id,tableId:'14'}),/RETAINED_SOURCE_REQUIRED/);
  }finally{f.sql.close();}
 });

test('historical refund requires actual original transaction CAS and preserves its old price/source',async()=>{
 const f=fixture();try{
  const original={id:'original',items:[oldLine],type:'SALE',status:'COMPLETED'};f.insert('transactions',original);
  f.stage('N',102);await f.store.activateCatalogOnly('N',await f.transition());
  const documents=financial('refund',1,102,'N');
  Object.assign(documents[0].document,{type:'REFUND',documentType:'REFUND',originalTransactionId:'original',items:[{...oldLine,quantity:-1}]});
  documents[0].v3StockRequirements=[];
  Object.assign(documents[1].document,{qtyOut:0,qtyIn:1});
  await assert.rejects(f.adapter.saveDocumentsAtomically(documents),/RETAINED_SOURCE_REQUIRED/);
  documents[0].v3ExpectedRetainedDocument={collection:'transactions',id:'original',expected:JSON.stringify(original)};
  await f.adapter.saveDocumentsAtomically(documents);assert.equal(await f.stock(),101);
  assert.equal(JSON.parse(f.read('transactions').find(value=>JSON.parse(value).id==='refund')!).items[0].price,70);
  assert.deepEqual(JSON.parse(f.read('transactions').find(value=>JSON.parse(value).id==='original')!),original);
 }finally{f.sql.close();}
});

for (const status of [undefined, 'PENDING', 'VOIDED', 'CANCELLED', 'REFUNDED', 'PARTIAL_REFUND'])
test(`historical refund native status ${status ?? 'missing'} preserves authority and atomic failure`, async () => {
 const f=fixture();try{
  const original={id:'original',items:[oldLine],type:'SALE',...(status ? {status} : {})};f.insert('transactions',original);
  f.stage('N',102);await f.store.activateCatalogOnly('N',await f.transition());
  const documents=financial('refund',1,102,'N');
  Object.assign(documents[0].document,{type:'REFUND',documentType:'REFUND',originalTransactionId:'original',items:[{...oldLine,quantity:-1}]});
  documents[0].v3StockRequirements=[];
  documents[0].v3ExpectedRetainedDocument={collection:'transactions',id:'original',expected:JSON.stringify(original)};
  Object.assign(documents[1].document,{qtyOut:0,qtyIn:1});
  const transactions=f.read('transactions');const ledger=f.read('inventoryLedger');
  if(status==='PARTIAL_REFUND'){
   await f.adapter.saveDocumentsAtomically(documents);assert.equal(await f.stock(),101);
   const saved=JSON.parse(f.read('transactions').find(row=>JSON.parse(row).id==='refund')!);
   assert.equal(saved.items[0].price,70);assert.equal(saved.items[0].v3SaleAuthority.syncId,'S');
  }else{
   await assert.rejects(f.adapter.saveDocumentsAtomically(documents),/ORIGINAL_NOT_REFUNDABLE/);
   assert.deepEqual(f.read('transactions'),transactions);assert.deepEqual(f.read('inventoryLedger'),ledger);assert.equal(await f.stock(),100);
  }
 }finally{f.sql.close();}
});

for(const field of ['token','terminal','company','warehouse','origin'])test(`live ${field} drift at last native activation await rolls back catalog and receipts`,async()=>{
 const f=fixture();try{
  f.stage('N',102);const transition=await f.transition();let identity='expected';
  f.onLastActivationWrite(()=>{identity='changed-'+field;});
  const beforeAnchor=JSON.stringify(await f.store.getInventoryAuthority());
  await assert.rejects(f.store.activateCatalogOnly('N',{...transition,assertIdentity:()=>{
   if(identity!=='expected')throw Error('SYNC_V3_BINDING_CHANGED');
  }}),/BINDING_CHANGED/);
  assert.equal((await f.store.getOperationalOwner())?.syncId,'S');
  assert.equal((await f.store.getActiveRuntimeVersion())?.syncId,'S');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS count FROM master_v3_catalog_owners').get()?.count,0);
  assert.equal(JSON.stringify(await f.store.getInventoryAuthority()),beforeAnchor);
 }finally{f.sql.close();}
});

test('all-current retained claim rejects closure racing native CAS with zero effects',async()=>{
 const f=fixture();try{
  f.stage('N',102);await f.store.activateCatalogOnly('N',await f.transition());
  const line={...oldLine,v3SaleAuthority:{...stamp,syncId:'N',syncVersion:102,inventorySyncId:'S',inventorySyncVersion:47}};
  const claim={id:'direct',items:[line],state:'PENDING',v3Binding:'binding',v3WarehouseId:'W',v3InventoryBaseline:baseline,restaurantOrderId:'direct'};
  f.insert('v3RestoredTicketSources',claim);assert.equal(await f.adapter.isV3TicketClosed('direct'),false);
  f.insert('transactions',{id:'pre-upgrade-closure',type:'SALE',restaurantOrderId:'direct'});
  const before=f.read('v3RestoredTicketSources');const next={...claim,state:'PARKED'};
  await assert.rejects(f.adapter.saveDocumentsAtomically([{collectionName:'v3RestoredTicketSources',document:next,
   expectedDocument:JSON.stringify(claim),v3CurrentCatalog:{syncId:'N',syncVersion:102,binding:'binding'},
   v3ExpectedRetainedDocument:{collection:'v3RestoredTicketSources',id:'direct',expected:JSON.stringify(claim)}}]),/RETAINED_TICKET_CHANGED/);
  assert.deepEqual(f.read('v3RestoredTicketSources'),before);assert.deepEqual(f.read('inventoryLedger'),[]);assert.equal(await f.stock(),100);
 }finally{f.sql.close();}
});

for(const drift of ['none','syncToken','tenantId','company','warehouse','origin'])test(`actual Session→Candidate→native live fence ${drift}`,async()=>{
 const f=fixture();try{
  f.stage('N',102);
  const identity={tenantId:'tenant',terminalId:'terminal',deviceId:'device',syncToken:'token',erpSyncBaseUrl:'https://erp.test/api/sync'};
  const origin='https://download.test';const binding=JSON.stringify([identity.tenantId,identity.terminalId,identity.deviceId,identity.erpSyncBaseUrl,origin]);
  f.sql.prepare('UPDATE master_v3_operational_owner SET binding=?').run(binding);
  const state:any={identity,origin,config:{terminals:[{id:'local',config:{currentDeviceId:'device',erpTerminalId:'terminal',erpBinding:{tenantId:'tenant',companyId:'company',storeId:'store'},inventoryScope:{defaultSalesWarehouseId:'W'}}}]}};
  const adapter=Object.create(f.adapter);adapter.masterSyncV3Store=f.store;adapter.connect=async()=>{};
  Object.assign(globalThis,{__sessionFence:{state,adapter,db:{get:async()=>state.config}}});
  let liveFenceReached=false;f.onLastActivationWrite(()=>{liveFenceReached=true;
   if(drift==='syncToken'||drift==='tenantId')state.identity={...state.identity,[drift]:'changed'};
   if(drift==='company')state.config.terminals[0].config.erpBinding.companyId='foreign';
   if(drift==='warehouse')state.config.terminals[0].config.inventoryScope.defaultSalesWarehouseId='foreign';
   if(drift==='origin')state.origin='https://foreign.test';
  });
  const mocks:Record<string,string>={
   '../../utils/db':'export const db=globalThis.__sessionFence.db;','../db':'export const dbAdapter=globalThis.__sessionFence.adapter;',
   './LargeMasterSyncV3Authority':'export const LARGE_MASTER_SYNC_V3_CANDIDATE_ENABLED=true;',
   './LargeMasterSyncV3CanaryFacade':'export const LARGE_MASTER_SYNC_V3_CANARY=false;export const validateLargeMasterSyncV3CanaryUrl=value=>value;',
   './OperationalTerminalConfig':'export const readOperationalTerminalBinding=()=>"credentials";export const readOperationalCatalogBindingProof=()=>null;export const TERMINAL_SESSION_RENEWED_EVENT="terminalSessionRenewed";',
   './LargeMasterSyncV3Platform':'export const assertLargeMasterSyncV3NativeAndroid=()=>{};',
   './LargeMasterSyncV3DownloadOrigin':'export const largeMasterSyncV3DownloadOrigin=()=>globalThis.__sessionFence.state.origin;',
   './LargeMasterSyncV3BoundTransport':`export const readLargeMasterSyncV3BoundIdentity=()=>({...globalThis.__sessionFence.state.identity});export const validatedLargeMasterSyncV3ErpSyncBase=value=>value;
    export const createLargeMasterSyncV3BoundClient=store=>({requestSync:async()=>({syncId:'N',syncVersion:102,schemaVersion:3,status:'READY',manifestUrl:'manifest'}),resumeSync:async id=>store.activate(id)});`,
  };
  const bundled=await build({entryPoints:[new URL('../services/sync/LargeMasterSyncV3OperationalSession.ts',import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'node',plugins:[{name:'fence-io',setup(b){
   b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'fixture'}:undefined);b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:mocks[a.path],loader:'js'}));}}]});
  const helper=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text+'\n//'+drift).toString('base64'));
  if(drift==='none'){const session=await helper.LargeMasterSyncV3OperationalSession.open(true);assert.equal(session.ready.runtime.version.syncId,'N');}
  else{await assert.rejects(helper.LargeMasterSyncV3OperationalSession.open(true),/BINDING_CHANGED/);
   assert.equal((await f.store.getOperationalOwner())?.syncId,'S');assert.equal((await f.store.getActiveRuntimeVersion())?.syncId,'S');
   assert.equal(f.sql.prepare('SELECT COUNT(*) AS count FROM master_v3_catalog_owners').get()?.count,0);
  }
  assert.equal(liveFenceReached,true,'intended last native await must be reached');
 }finally{f.sql.close();}
});

for(const fault of [false,true]) test(`explicit VAT10→service catalog on used baseline atomic audit, rollback=${fault}`,async()=>{
 const f=fixture();try{
  const changeTax=(version:number,type:string)=>f.sql.prepare('UPDATE master_v3_taxes SET rate=.1,record_json=? WHERE sync_version=?').run(
   JSON.stringify({id:'TX',name:'10%',type,rate:.1,active:true}),version);
  changeTax(47,'VAT');
  await f.adapter.saveDocumentsAtomically(financial('used',1));
  f.insert('parkedTickets',{id:'retained',items:[oldLine]});
  f.insert('outbox',{id:'pending',status:'PENDING',lease:'owner'});
  const beforeAnchor=JSON.stringify(await f.store.getInventoryAuthority()),beforeLedger=f.read('inventoryLedger'),beforeSales=f.read('transactions');
  f.stage('N',102);changeTax(102,'SERVICE_CHARGE');f.fail(fault);
  if(fault){
   await assert.rejects(f.store.activateCatalogOnly('N',await f.transition()),/disk fault/);
   assert.equal((await f.store.getActiveRuntimeVersion())?.syncId,'S');
   assert.equal(f.sql.prepare('SELECT COUNT(*) AS count FROM master_v3_tax_classification_audit').get()?.count,0);
   f.fail(false);
  }
  const transition=await f.transition();await f.store.activateCatalogOnly('N',transition);
  const audit=f.sql.prepare('SELECT * FROM master_v3_tax_classification_audit').all();
  assert.equal(audit.length,1);assert.equal(audit[0].binding,'binding');assert.equal(audit[0].previous_sync_id,'S');
  assert.deepEqual(JSON.parse(String(audit[0].before_fingerprint)),['TX','VAT',.1,true]);
  assert.deepEqual(JSON.parse(String(audit[0].after_fingerprint)),['TX','SERVICE_CHARGE',.1,true]);
  await f.store.activateCatalogOnly('N',transition);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS count FROM master_v3_tax_classification_audit').get()?.count,1);
  assert.equal(JSON.stringify(await f.store.getInventoryAuthority()),beforeAnchor);assert.equal(await f.stock(),99);
  assert.deepEqual(f.read('inventoryLedger'),beforeLedger);assert.deepEqual(f.read('transactions'),beforeSales);
  assert.equal(JSON.parse(f.read('outbox')[0]).lease,'owner');assert.equal(JSON.parse(f.read('parkedTickets')[0]).items[0].price,70);
  assert.equal(JSON.parse(String(f.sql.prepare('SELECT record_json FROM master_v3_taxes WHERE sync_version=47').get()?.record_json)).type,'VAT');
 }finally{f.sql.close();}
});

import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

test('two distinct authoritative image chunks replace rendered references while stock baseline, pending ledger/outbox and old receipts stay unchanged',async()=>{
 const f=fixture();try{
  const standalone=[1,2].map(edit=>{
   const article={id:'P',sku:'BEB-005',name:'Refresco',type:'PRODUCT',active:true,sellable:true,inventoriable:true,taxable:false,taxIds:[],
    category:'Bebidas',activeWarehouseIds:['W'],operationalFlags:{trackInventory:true,allowNegativeStock:true},product_type:'SIMPLE',production_area_id:null,restaurant_unsupported:false,
    images:[`https://images.example.test/beb-005-${edit}.png`],image_url:`https://images.example.test/beb-005-${edit}.png`,image_version:String(1000+edit)};
   const payloadText=JSON.stringify({schemaVersion:3,syncId:edit===1?'N':'N2',dataset:'articles',chunkIndex:0,records:[article]});
   return {article,chunk:{payloadText,checksum:createHash('sha256').update(payloadText).digest('hex'),rawBytes:Buffer.byteLength(payloadText),recordCount:1}};
  });
  // Optional explicit external evidence uses the actual ERP editor/DTO/chunk output; CI remains standalone.
  const edits=process.env.POS_545_ERP_FIXTURE?JSON.parse(readFileSync(process.env.POS_545_ERP_FIXTURE,'utf8')):standalone;
  assert.equal(edits.length,2);
  // The fixture's initial authoritative article already has these inventory/fiscal semantics;
  // only URL/version/presentation changes across the following immutable generations.
  const original={...edits[0].article,images:['https://images.example.test/original.png'],image_url:'https://images.example.test/original.png',image_version:'original'};
  f.sql.prepare('UPDATE master_v3_articles SET record_json=?,taxable=?,tax_ids_json=? WHERE sync_version=47').run(JSON.stringify(original),original.taxable?1:0,JSON.stringify(original.taxIds));
  await f.adapter.saveDocumentsAtomically(financial('pending-sale',1));f.insert('outbox',{id:'pending',status:'PENDING',lease:'owner'});
  const anchor=JSON.stringify(await f.store.getInventoryAuthority()),ledger=f.read('inventoryLedger'),sales=f.read('transactions'),outbox=f.read('outbox');
  const run=f.bridge.run;(f.bridge as any).run=async(query:string,values:any[]=[])=>({changes:await run(query,values)});
  const compiled=await build({stdin:{contents:"export {RestaurantCatalogImage} from './components/kiosk/RestaurantKioskMenu';",resolveDir:new URL('..',import.meta.url).pathname,loader:'tsx'},bundle:true,platform:'node',format:'cjs',packages:'external',loader:{'.css':'empty'},write:false,logLevel:'silent'});
  const loaded={exports:{} as any};new Function('require','module','exports',compiled.outputFiles[0].text)(createRequire(import.meta.url),loaded,loaded.exports);
  for(const [index,edit] of edits.entries()){
   const syncId=index===0?'N':'N2',version=102+index;f.stage(syncId,version,100,edit.article);
   f.sql.prepare("UPDATE sync_v3_sessions SET status='STAGING' WHERE sync_id=?").run(syncId);
   f.sql.prepare("INSERT INTO sync_v3_dataset_progress(sync_id,dataset,expected_count,expected_chunks,expected_checksum,applied_count,applied_chunks,status,updated_at)VALUES(?,'articles',1,1,?,0,0,'PENDING','now')").run(syncId,createHash('sha256').update(edit.chunk.checksum).digest('hex'));
   assert.equal(createHash('sha256').update(edit.chunk.payloadText).digest('hex'),edit.chunk.checksum);
   const envelope=JSON.parse(edit.chunk.payloadText);assert.equal(envelope.syncId,syncId);
   await f.store.applyChunk({envelope,checksum:edit.chunk.checksum,recordCount:1,rawBytes:edit.chunk.rawBytes,rawText:edit.chunk.payloadText});
   await f.store.markDatasetValidated(syncId,'articles');f.sql.prepare("UPDATE sync_v3_sessions SET status='VALIDATED' WHERE sync_id=?").run(syncId);
   await f.store.activateCatalogOnly(syncId,await f.transition());
   const runtime=LargeMasterSyncV3Runtime.retained(f.store,{syncId,syncVersion:version,contractVersion:2});
   const catalog=await LargeMasterSyncV3OperationalCatalog.open({runtime,inventorySyncId:'S',inventorySyncVersion:47,inventoryVersion:4,inventoryCursor:'C'},'T','W');
   const page=await catalog.page({query:'BEB-005',limit:30});assert.equal(page.items.length,1);
   for(const item of [(await catalog.get('P'))!,...(await catalog.search('Refresco')),...page.items]){
    assert.equal(item.product.images[0],edit.article.image_url);assert.equal(item.product.imageVersion,edit.article.image_version);assert.equal(item.product.price,100);
    const html=renderToStaticMarkup(React.createElement(loaded.exports.RestaurantCatalogImage,{product:item.product}));
    assert.ok(html.includes(`src="${edit.article.image_url}"`));assert.equal(item.authority.inventoryVersion,4);
   }
   assert.equal(JSON.stringify(await f.store.getInventoryAuthority()),anchor);assert.equal(await f.stock(),99);
   assert.deepEqual(f.read('inventoryLedger'),ledger);assert.deepEqual(f.read('transactions'),sales);assert.deepEqual(f.read('outbox'),outbox);
  }
 }finally{f.sql.close();}
});
