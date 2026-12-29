import type { InventoryLedgerEntry, ProductStock } from '../types';
import type { DatabaseAdapter } from '../services/db/DatabaseAdapter';

type Net = { total: number; pending: number; hasPending: boolean };
const key = (product: string, warehouse: string) => JSON.stringify([product, warehouse]);

// One native read. Movement IDs (not ticket numbers or ledger syncStatus) identify
// which local sales still lack a durable ERP acknowledgement, including lost ACKs.
export const inventoryNetSql = `
WITH pending AS (
  SELECT DISTINCT m.value AS movement
  FROM sync_outbox_v2 o, json_each(o.payload_json, '$.inventoryMovementIds') m
  WHERE o.event_type='SALE_POSTED' AND o.status <> 'APPLIED_ERP'
), ledger AS (
  SELECT json_extract(data,'$.productId') AS product, json_extract(data,'$.warehouseId') AS warehouse,
         json_extract(data,'$.qtyIn') - json_extract(data,'$.qtyOut') AS delta, p.movement
  FROM documents d LEFT JOIN pending p ON p.movement=d.doc_id
  WHERE d.collection_name='inventoryLedger'
)
SELECT product, warehouse, SUM(delta) AS net, SUM(CASE WHEN movement IS NULL THEN 0 ELSE delta END) AS unconfirmed, COUNT(movement) AS awaiting
FROM ledger GROUP BY product, warehouse`;

export async function readInventoryNet(adapter: DatabaseAdapter, native: boolean, readLedger = () => adapter.getCollection<InventoryLedgerEntry>('inventoryLedger')) {
  const index = new Map<string, Net>();
  if (native && adapter.executeSQL) {
    const result = await adapter.executeSQL(inventoryNetSql);
    const page = result[0];
    const names = ['product', 'warehouse', 'net', 'unconfirmed', 'awaiting'];
    const rows = result.length === 0 ? [] : Array.isArray(page) ? result :
      page.values.map((row: unknown[]) => names.map(name => row[page.columns.indexOf(name)]));
    for (const [product, warehouse, total, pending, count] of rows) {
      index.set(key(product, warehouse), { total, pending, hasPending: count > 0 });
    }
  } else {
    const ledger = await readLedger();
    for (const row of ledger || []) {
      const id = key(row.productId, row.warehouseId);
      const net = index.get(id) ?? { total: 0, pending: 0, hasPending: false };
      net.total += row.qtyIn - row.qtyOut;
      index.set(id, net);
    }
  }
  return (product: string, warehouse: string, remote: number, cost: number, stock?: ProductStock) => {
    const net = index.get(key(product, warehouse));
    const prior = stock?.productId === product && stock.warehouseId === warehouse ? stock.erpOpening : undefined;
    // An uncertain reply may already be reflected in the remote quantity. Keep
    // the last known opening until confirmation instead of subtracting twice.
    if (net?.hasPending && prior) {
      const local = prior.quantity + net.total;
      if (remote === local || remote === local - net.pending) {
        return { quantity: local, erpOpening: prior };
      }
    }
    if (net?.hasPending) throw new Error('ERP_STOCK_OPENING_AWAITING_SALE_ACK');
    const quantity = remote;
    const opening = quantity - (net?.total ?? 0);
    const erpOpening = prior?.quantity === opening ? prior : { quantity: opening, cost: Number(cost) || 0 };
    return { quantity, erpOpening };
  };
}
