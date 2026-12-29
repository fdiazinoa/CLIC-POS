import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CapacitorSQLiteAdapter } from '../services/db/adapters/CapacitorSQLiteAdapter';
import { buildSalePostedPayload, buildPaymentPostedPayload } from '../services/sync/SalePostedContract';

function fixture(paid = true) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE documents(collection_name TEXT, doc_id TEXT, data TEXT);
    CREATE TABLE sync_outbox_v2(event_id TEXT, aggregate_type TEXT, aggregate_id TEXT, event_type TEXT,
      schema_version INTEGER, status TEXT, payload_json TEXT, erp_applied_at TEXT, lease_owner TEXT,
      lease_expires_at TEXT, next_retry_at TEXT, updated_at TEXT, last_error TEXT);
  `);
  const adapter = new CapacitorSQLiteAdapter();
  Object.assign(adapter, { db: {
    query: async (q: string, args: any[]) => ({ values: sql.prepare(q).all(...args) }),
    run: async (q: string, args: any[]) => ({ changes: sql.prepare(q).run(...args) }),
    beginTransaction: async () => sql.exec('BEGIN'),
    commitTransaction: async () => sql.exec('COMMIT'),
    rollbackTransaction: async () => sql.exec('ROLLBACK'),
    isTransactionActive: async () => ({ result: sql.isTransaction }),
  }, isReady: true });
  const tx = { id: 'T', displayId: 'XYZ', terminalId: 'A', date: '2026-12-29T00:00:00Z',
    syncStatus: 'PENDING', status: 'COMPLETED', total: 12, netAmount: 12, taxAmount: 0,
    discountAmount: 0, items: [{ id: 'P', price: 12, quantity: 1 }],
    payments: paid ? [{ id: 'cash', amount: 12, method: 'CASH' }] : [] };
  for (const name of ['transactions', 'transactionHistory']) {
    sql.prepare("INSERT INTO documents VALUES(?,'T',?)").run(name, JSON.stringify(tx));
  }
  const add = sql.prepare("INSERT INTO sync_outbox_v2 VALUES(?,'TRANSACTION','T',?,1,'SENDING',?,NULL,NULL,NULL,NULL,NULL,NULL)");
  add.run('sale', 'SALE_POSTED', JSON.stringify(buildSalePostedPayload(tx)));
  if (paid) add.run('payment', 'PAYMENT_POSTED', JSON.stringify(buildPaymentPostedPayload(tx)));
  const read = (name = 'transactions') => JSON.parse(String(sql.prepare('SELECT data FROM documents WHERE collection_name=?').get(name)!.data));
  return { sql, read, ack: (id: string) => adapter.acknowledgeAppliedEvent(id, tx.date) };
}

test('last durable ACK projects APPLIED_ERP only once, never on history', async () => {
  for (const order of [['sale','payment'], ['payment','sale'], ['sale']]) {
    const { sql, read, ack } = fixture(order.length === 2);
    if (order.length === 2) {
      await ack(order[0]);
      assert.equal(read().syncStatus, 'PENDING');
    }
    const last = order.at(-1)!;
    await ack(last);
    assert.equal(read().syncStatus, 'APPLIED_ERP');
    assert.equal(read().durableAckEventId, last);
    await ack(order[0]);
    assert.equal(read().durableAckEventId, last);
    assert.equal(read('transactionHistory').syncStatus, 'PENDING');
    sql.close();
  }
});

test('partial, duplicate, malformed and foreign evidence cannot close a ticket', async () => {
  for (const change of [
    "DELETE FROM sync_outbox_v2 WHERE event_id='payment'",
    "INSERT INTO sync_outbox_v2 SELECT * FROM sync_outbox_v2 WHERE event_id='payment'",
    "UPDATE sync_outbox_v2 SET payload_json='{' WHERE event_id='payment'",
    "UPDATE sync_outbox_v2 SET aggregate_id='other' WHERE event_id='payment'",
    "UPDATE documents SET data=json_set(data,'$.terminalId','B')",
    "UPDATE sync_outbox_v2 SET status='REJECTED' WHERE event_id='payment'",
  ]) {
    const { sql, read, ack } = fixture();
    sql.exec(change);
    await ack('sale');
    await ack('payment');
    assert.equal(read().syncStatus, 'PENDING', change);
    sql.close();
  }
});

test('projection failure rolls back the last ACK and allows retry', async () => {
  const { sql, read, ack } = fixture();
  await ack('sale');
  sql.exec("CREATE TRIGGER stop BEFORE UPDATE ON documents BEGIN SELECT RAISE(ABORT, 'simulated'); END");
  await assert.rejects(ack('payment'), /simulated/);
  assert.equal(sql.prepare("SELECT status FROM sync_outbox_v2 WHERE event_id='payment'").get()!.status, 'SENDING');
  sql.exec('DROP TRIGGER stop');
  await ack('payment');
  assert.equal(read().syncStatus, 'APPLIED_ERP');
  sql.close();
});
