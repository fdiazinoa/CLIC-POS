import assert from 'node:assert/strict';
import test from 'node:test';

type StorageLike = Storage;

const createMemoryStorage = (): StorageLike => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, String(value)); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => { values.clear(); },
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    get length() { return values.size; },
  } as StorageLike;
};

const installBrowserShims = () => {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const windowStub: Record<string, any> = {
    localStorage,
    sessionStorage,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    location: { href: 'http://localhost/', origin: 'http://localhost' },
  };
  const globalAny = globalThis as any;
  globalAny.localStorage = localStorage;
  globalAny.sessionStorage = sessionStorage;
  globalAny.window = windowStub;
  globalAny.document = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  Object.defineProperty(globalAny, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  globalAny.CustomEvent = class CustomEvent<T = unknown> {
    type: string;
    detail?: T;
    constructor(type: string, init?: { detail?: T }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  globalAny.Event = class Event { type: string; constructor(type: string) { this.type = type; } };
  return { localStorage, sessionStorage, windowStub };
};

import { ownBrowserFixtureTimers } from './browserFixtureLifecycle';
const timers = ownBrowserFixtureTimers();
// No second display in this isolated browser fixture.
Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: undefined });
installBrowserShims();

// Load the runtime singletons only after the browser shims exist (module init
// reads localStorage/Capacitor in the web fallback path).
const { syncManager } = await import('../services/sync/SyncManager');
const { dbAdapter } = await import('../services/db');
import { DatabaseSync } from 'node:sqlite';
import { readInventoryNet } from '../utils/inventoryOpening';
const { CapacitorSQLiteAdapter } = await import('../services/db/adapters/CapacitorSQLiteAdapter');
const { db } = await import('../utils/db');
const { permissionService } = await import('../services/sync/PermissionService');
permissionService.isSlaveTerminal = () => false;
test.after(async () => {
  await (await import('../utils/supabase')).supabase.auth.stopAutoRefresh();
  timers.dispose();
});

function fixture() {
  const data: Record<string, any[]> = {
    products: [{ id: 'P', name: 'Test', cost: 5 }],
    warehouses: [{ id: 'W' }, { id: 'B' }],
    inventoryLedger: [], productStocks: [],
  };
  Object.assign(dbAdapter, {
    getCollection: async (name: string) => structuredClone(data[name] || []),
    saveCollection: async (name: string, rows: any[]) => { data[name] = structuredClone(rows); },
    getDocument: async (name: string, id: string) => structuredClone(data[name].find(row => row.id === id)),
    saveDocument: async (name: string, doc: any) => {
      data[name] = data[name].filter(row => row.id !== doc.id).concat(structuredClone(doc));
    },
  });
  return data;
}
const movement = (id: string, delta: number, warehouseId = 'W') => ({
  id, productId: 'P', warehouseId, qtyIn: Math.max(0, delta), qtyOut: Math.max(0, -delta),
  createdAt: '2026-12-29T00:00:00Z', unitCost: 5, balanceQty: 0,
});
const snapshot = (qty: number) => (syncManager as any).applyTerminalInventoryBlock([
  { product_id: 'P', warehouse_id: 'W', qty_on_hand: qty },
  { product_id: 'P', warehouse_id: 'B', qty_on_hand: 3 },
]);
for (const complete of [false, true]) {
  test('ERP snapshot + replay + ACK without double counting, complete history=' + complete, async () => {
    const data = fixture();
    if (complete) data.inventoryLedger.push(movement('1', 12));
    data.inventoryLedger.push(movement('other', 3, 'B'));
    await snapshot(12);
    await db.recalculateProductStock('P','W');
    assert.equal(data.products[0].stock, 15);
    data.inventoryLedger.push(movement('2', -1));
    for (const step of ['offline', 'retry', 'ack']) {
      if (step === 'ack') await snapshot(11);
      await db.recalculateProductStock('P','W');
      const stock = data.productStocks.find(s => s.warehouseId === 'W');
      assert.equal(stock.quantity, 11);
      assert.equal(stock.erpOpening.quantity, complete ? 0 : 12);
      assert.equal(data.inventoryLedger.find(row => row.id === '2').balanceQty, 11);
      assert.deepEqual(data.products[0].stockBalances, { W: 11, B: 3 });
      assert.equal(data.products[0].cost, 5);
    }
  });
}

test('local stock without ERP opening still replays from zero', async () => {
  const data = fixture();
  data.inventoryLedger.push(movement('1', 5), movement('2', -2));
  await db.recalculateProductStock('P','W');
  assert.equal(data.products[0].stock, 3);
});

test('SQLite pending sale including lost reply never counted twice, then confirmed', async () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE documents(collection_name TEXT, doc_id TEXT, data TEXT);
    CREATE TABLE sync_outbox_v2(event_type TEXT, status TEXT, payload_json TEXT);
    INSERT INTO sync_outbox_v2 VALUES('SALE_POSTED','RETRY_WAIT','{"inventoryMovementIds":["2","2"]}');
  `);
  sql.prepare("INSERT INTO documents VALUES('inventoryLedger','2',?)").run(JSON.stringify(movement('2', -1)));
  const adapter = new CapacitorSQLiteAdapter();
  Object.assign(adapter, { db: { query: async (q: string) => ({ values: sql.prepare(q).all() }) }, isReady: true });
  const prior = { id:'P_W', productId:'P', warehouseId:'W', quantity:11, updatedAt:'', erpOpening:{ quantity:12, cost:5 } };
  const pending = await readInventoryNet(adapter, true);
  assert.throws(() => pending('P','W',11,5), /AWAITING_SALE_ACK/);
  assert.throws(() => pending('P','W',8,5,prior), /AWAITING_SALE_ACK/);
  for (const remote of [12, 11]) assert.equal(pending('P','W',remote,5,prior).quantity, 11);
  sql.exec("UPDATE sync_outbox_v2 SET status='APPLIED_ERP'");
  const ack = await readInventoryNet(adapter, true);
  assert.equal(ack('P','W',11,5,prior).erpOpening.quantity, 12);
  assert.equal(ack('P','W',0,5,prior).quantity, 0);
  sql.close();
});

test('direct ERP pull crossing a sale ACK cannot overwrite stock and a fresh read still works', async () => {
  const { apiSyncAdapter } = await import('../services/sync/ApiSyncAdapter');
  const { commitInventoryAck } = await import('../utils/inventoryAckFence');
  const data = fixture();
  await snapshot(11);
  const original = apiSyncAdapter.pullOperationalStockBalances;
  const target = apiSyncAdapter.isErpActiveOperationalTarget;
  try {
    apiSyncAdapter.isErpActiveOperationalTarget = () => true;
    apiSyncAdapter.pullOperationalStockBalances = async () => {
      await commitInventoryAck(async () => {});
      return [{ product_id: 'P', warehouse_id: 'W', qty_on_hand: 12 }] as any;
    };
    await assert.rejects((syncManager as any).refreshOperationalInventorySnapshot(), /CROSSED_ACK/);
    assert.equal(data.products[0].stockBalances.W, 11);
    apiSyncAdapter.pullOperationalStockBalances = async () => [{ product_id: 'P', warehouse_id: 'W', qty_on_hand: 10 }] as any;
    await (syncManager as any).refreshOperationalInventorySnapshot();
    assert.equal(data.products[0].stockBalances.W, 10);
  } finally {
    apiSyncAdapter.pullOperationalStockBalances = original;
    apiSyncAdapter.isErpActiveOperationalTarget = target;
  }
});
