import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CapacitorSQLiteAdapter } from '../services/db/adapters/CapacitorSQLiteAdapter';

function fixture() {
    const sql = new DatabaseSync(':memory:');
    sql.exec(`
        CREATE TABLE storage_meta(key TEXT PRIMARY KEY, value TEXT, updatedAt TEXT);
        CREATE TABLE documents(collection_name TEXT, doc_id TEXT, data TEXT, sort_order INTEGER, updatedAt TEXT,
            PRIMARY KEY(collection_name, doc_id));
    `);
    const makeAdapter = (loseCommitResponse = false) => {
        const adapter = new CapacitorSQLiteAdapter();
        const bridge = {
            query: async (query: string, values: any[] = []) => ({ values: sql.prepare(query).all(...values) }),
            run: async (query: string, values: any[] = []) => sql.prepare(query).run(...values),
            beginTransaction: async () => sql.exec('BEGIN IMMEDIATE'),
            commitTransaction: async () => {
                sql.exec('COMMIT');
                if (loseCommitResponse) throw new Error('SQLite bridge response was lost');
            },
            rollbackTransaction: async () => sql.exec('ROLLBACK'),
            isTransactionActive: async () => ({ result: sql.isTransaction }),
        };
        Object.assign(adapter, { db: bridge, isReady: true });
        return adapter.configPushInventoryReceiptStore;
    };
    return {
        sql,
        makeAdapter,
        stock: () => sql.prepare("SELECT doc_id, data FROM documents WHERE collection_name='productStocks' ORDER BY doc_id").all(),
    };
}

const receipt = {
    binding: 'tenant-terminal-device-fingerprint',
    eventId: 'erp-outbox-event',
    snapshotId: 'erp-snapshot',
    versionHash: 'erp-snapshot-version',
    inventoryVersion: 4,
};
const writes = [{ collection: 'productStocks', value: [{ id: 'product-warehouse', quantity: 7 }] }];
const assertBinding = () => undefined;

test('inventory snapshot and receipt roll back together on a failed binding recheck', async () => {
    const { sql, makeAdapter, stock } = fixture();
    try {
        const store = makeAdapter();
        let checks = 0;
        await assert.rejects(store.commit(receipt, writes, () => {
            if (++checks === 2) throw new Error('CONFIG_PUSH_V2_BINDING_CHANGED');
        }), /CONFIG_PUSH_V2_BINDING_CHANGED/);
        assert.deepEqual(stock(), []);
        assert.equal(await store.read(receipt.binding), null);
    } finally {
        sql.close();
    }
});

test('new adapter sees committed inventory and exact pending receipt; duplicate apply and ACK preserve data', async () => {
    const { sql, makeAdapter, stock } = fixture();
    try {
        const first = makeAdapter();
        await first.commit(receipt, writes, assertBinding);
        const durableStock = stock();
        assert.equal(JSON.parse(String(durableStock[0].data)).quantity, 7);
        const reopened = makeAdapter();
        assert.deepEqual(await reopened.read(receipt.binding), receipt);
        assert.equal(await reopened.read('different-device-fingerprint'), null);
        await reopened.commit(receipt, [{ collection: 'productStocks', value: [{ id: 'product-warehouse', quantity: 9 }] }], assertBinding);
        assert.deepEqual(stock(), durableStock);
        await assert.rejects(reopened.commit({ ...receipt, eventId: 'new-event' }, writes, assertBinding), /INVENTORY_ACK_PENDING/);
        await assert.rejects(reopened.confirm({ ...receipt, eventId: 'other-event' }, assertBinding), /INVENTORY_RECEIPT_CONFLICT/);
        assert.deepEqual(await reopened.read(receipt.binding), receipt);
        await reopened.confirm(receipt, assertBinding);
        await reopened.confirm(receipt, assertBinding);
        assert.equal(await reopened.read(receipt.binding), null);
        assert.deepEqual(stock(), durableStock);
    } finally {
        sql.close();
    }
});

test('an ambiguous native commit exposes the durable receipt on reopening without rewriting stock', async () => {
    const { sql, makeAdapter, stock } = fixture();
    try {
        await assert.rejects(makeAdapter(true).commit(receipt, writes, assertBinding), /NATIVE_FINANCIAL_COMMIT_UNCERTAIN/);
        const durableStock = stock();
        const reopened = makeAdapter();
        assert.deepEqual(await reopened.read(receipt.binding), receipt);
        await reopened.commit(receipt, writes, assertBinding);
        assert.deepEqual(stock(), durableStock);
    } finally {
        sql.close();
    }
});
