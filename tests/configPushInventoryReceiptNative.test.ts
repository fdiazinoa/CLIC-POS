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

const newer = { ...receipt, eventId: 'new-outbox-event', snapshotId: 'new-snapshot', versionHash: 'new-hash', inventoryVersion: 5 };
const newWrites = [{ collection: 'productStocks', value: [{ id: 'product-warehouse', quantity: 11 }] }];
const unresolved = { receipt, outcome: 'OUTBOX_FORBIDDEN' as const };

test('native supersession archives the exact unresolved receipt with newer inventory in one transaction', async () => {
    const { sql, makeAdapter, stock } = fixture();
    try {
        const store = makeAdapter();
        await store.commit(receipt, writes, assertBinding);
        await assert.rejects(store.commit({ ...newer, inventoryVersion: 4 }, newWrites, assertBinding, unresolved),
            /INVENTORY_ACK_PENDING/);
        await assert.rejects(store.commit(newer, newWrites, assertBinding, {
            ...unresolved, receipt: { ...receipt, versionHash: 'other-hash' },
        }), /INVENTORY_ACK_PENDING/);
        let checks = 0;
        await assert.rejects(store.commit(newer, newWrites, () => {
            if (++checks === 2) throw new Error('CONFIG_PUSH_V2_BINDING_CHANGED');
        }, unresolved), /CONFIG_PUSH_V2_BINDING_CHANGED/);
        assert.deepEqual(await store.read(receipt.binding), receipt);
        assert.equal(await store.isSuperseded(receipt.binding, receipt.eventId), false);
        assert.equal(JSON.parse(String(stock()[0].data)).quantity, 7);

        await assert.rejects(makeAdapter(true).commit(newer, newWrites, assertBinding, unresolved),
            /NATIVE_FINANCIAL_COMMIT_UNCERTAIN/);
        const reopened = makeAdapter();
        assert.deepEqual(await reopened.read(receipt.binding), newer);
        assert.equal(await reopened.isSuperseded(receipt.binding, receipt.eventId), true);
        assert.equal(await reopened.isSuperseded('different-binding', receipt.eventId), false);
        const archived = sql.prepare("SELECT value FROM storage_meta WHERE key LIKE 'config_push_inventory_ack_superseded:%'").all();
        assert.deepEqual(archived.map(row => JSON.parse(String(row.value))), [unresolved]);
        const durableStock = stock();
        assert.equal(JSON.parse(String(durableStock[0].data)).quantity, 11);
        await assert.rejects(reopened.commit(receipt, writes, assertBinding), /INVENTORY_RECEIPT_SUPERSEDED/);
        await assert.rejects(reopened.confirm(receipt, assertBinding), /INVENTORY_RECEIPT_CONFLICT/);
        await reopened.confirm(newer, assertBinding);
        assert.equal(await reopened.read(receipt.binding), null);
        assert.equal(await reopened.isSuperseded(receipt.binding, receipt.eventId), true);
        assert.deepEqual(stock(), durableStock);
    } finally {
        sql.close();
    }
});

test('lifecycle preserves unresolved inventory until an authorized newer snapshot commits, then ignores old replay', async () => {
    const { ownBrowserFixtureTimers } = await import('./browserFixtureLifecycle');
    const timers = ownBrowserFixtureTimers();
    const storage = () => {
        const values = new Map<string, string>();
        return {
            getItem: (key: string) => values.get(key) ?? null,
            setItem: (key: string, value: string) => { values.set(key, value); },
            removeItem: (key: string) => { values.delete(key); },
            clear: () => values.clear(),
        };
    };
    const oldFetch = globalThis.fetch;
    const localStorage = storage();
    Object.assign(globalThis, {
        localStorage, sessionStorage: storage(),
        window: { localStorage, setTimeout, clearTimeout, dispatchEvent: () => true },
    });
    const terminalId = '9ffc6771-7845-4976-afd3-20cebc3cc6e8';
    const tenantId = 'qa-tenant';
    const deviceId = 'QA-DEVICE';
    const makeEvent = (id: string, inventory: number) => ({
        id,
        event_type: 'CONFIG_PUSH_V2',
        status: 'PROCESSING',
        payload: {
            contract_version: 2,
            snapshot_id: `snapshot-${id}`,
            version_hash: `hash-${id}`,
            versions: { inventory },
            scopes: ['inventory'],
            terminal_id: terminalId,
            tenant_id: tenantId,
        },
    });
    const first = makeEvent('first-event', 4);
    const next = makeEvent('next-event', 5);
    next.payload.scopes.push('catalog');
    Object.assign(next.payload.versions, { catalog: 4 });
    const { dbAdapter } = await import('../services/db');
    const { supabase } = await import('../utils/supabase');
    const { triggerErpSyncOutbox } = await import('../utils/erpSyncLifecycle');
    const outcomes = [
        { outcome: 'OUTBOX_FORBIDDEN', response: () => Response.json({ status: 'error', message: 'Forbidden' }, { status: 403 }) },
        { outcome: 'ERP_FAILED', response: () => Response.json({ status: 'success', outbox_id: first.id, applied_status: 'FAILED' }) },
    ];
    try {
        for (const { outcome, response } of outcomes) {
            localStorage.clear();
            Object.entries({
                CLIC_ERP_BASE_URL: 'http://127.0.0.1:49152',
                CLIC_POS_DEVICE_ID: deviceId,
                clic_tenant_id: tenantId,
                clic_erp_sync_tenant_id: tenantId,
                clic_erp_sync_terminal_id: terminalId,
                CONFIG_PUSH_V2_ENABLED: 'true',
                clic_pos_feature_config_push_inventory_ack_recovery: 'true',
                clic_pos_config_push_v2_state: JSON.stringify({ versionHash: null, domainVersions: { catalog: 6 }, inFlight: null }),
                clic_terminal_credentials_v1: JSON.stringify({ erpTerminalId: terminalId, terminalId, tenantId, deviceId, syncToken: 'qa-sync-token' }),
            }).forEach(([key, value]) => localStorage.setItem(key, value));
            const { sql, makeAdapter, stock } = fixture();
            const quantity = () => JSON.parse(String(stock()[0]?.data || '{}')).quantity;
            try {
                Object.assign(dbAdapter, { configPushInventoryReceiptStore: makeAdapter(), readPosSecurityState: async () => [] });
                let pulled = [first];
                let oldAck = () => Response.json({ status: 'error' }, { status: 503 });
                let nextAck = () => Response.json({ status: 'error' }, { status: 503 });
                let snapshotVersion: number | undefined;
                const acks: Array<{ id: string; status: string; quantity: number }> = [];
                const downloads: string[] = [];
                globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
                    const url = new URL(String(input));
                    assert.equal(url.hostname, '127.0.0.1');
                    if (url.pathname.endsWith('/outbox/pull')) return Response.json({ status: 'success', events: pulled });
                    if (url.pathname.includes('/config-snapshots/')) {
                        const event = pulled.find(event => url.pathname.endsWith(event.payload.snapshot_id));
                        assert.ok(event);
                        downloads.push(event.id);
                        return Response.json({
                            status: 'success', ...event.payload,
                            scopes: ['inventory'],
                            versions: { inventory: snapshotVersion ?? event.payload.versions.inventory },
                            domains: { inventory: { productStocks: [{ id: 'stock', quantity: event.id === first.id ? 7 : 11 }] } },
                        });
                    }
                    if (url.pathname.endsWith('/outbox/ack')) {
                        const body = JSON.parse(String(init?.body));
                        acks.push({ id: body.outbox_id, status: body.status, quantity: quantity() });
                        assert.equal(body.status, 'APPLIED');
                        return body.outbox_id === first.id ? oldAck() : nextAck();
                    }
                    throw new Error(`Unexpected fixture request ${url.pathname}`);
                }) as typeof fetch;

                assert.equal((await triggerErpSyncOutbox('startup'))?.applied, 0);
                assert.equal(quantity(), 7);
                pulled = [next];
                for (const unavailable of [
                    () => Response.json({ status: 'error' }, { status: 503 }),
                    () => Response.json({ status: 'error' }, { status: 401 }),
                    () => Response.json({ status: 'error' }, { status: 403 }),
                    () => new Response('{', { status: 200 }),
                    () => Response.json({ status: 'success', outbox_id: 'different-event', applied_status: 'FAILED' }),
                    () => Response.json({ status: 'success', outbox_id: first.id, applied_status: 'FAILED' }, { status: 201 }),
                ]) {
                    oldAck = unavailable;
                    assert.equal((await triggerErpSyncOutbox('connection_restored'))?.applied, 0);
                    assert.equal(quantity(), 7);
                }
                assert.deepEqual(downloads, [first.id]);

                oldAck = response;
                pulled = [makeEvent(next.id, 4)];
                assert.equal((await triggerErpSyncOutbox('connection_restored'))?.applied, 0);
                assert.deepEqual(downloads, [first.id]);
                pulled = [next];
                snapshotVersion = 4;
                assert.equal((await triggerErpSyncOutbox('connection_restored'))?.applied, 0);
                assert.equal(quantity(), 7);
                assert.ok(acks.every(ack => ack.id === first.id));

                snapshotVersion = undefined;
                localStorage.setItem('clic_pos_feature_config_push_inventory_ack_recovery', 'false');
                assert.equal((await triggerErpSyncOutbox('connection_restored'))?.applied, 0);
                assert.equal(quantity(), 7);
                assert.deepEqual(downloads, [first.id, next.id]);
                localStorage.setItem('clic_pos_feature_config_push_inventory_ack_recovery', 'true');
                assert.equal((await triggerErpSyncOutbox('connection_restored'))?.applied, 0);
                assert.equal(quantity(), 11);
                assert.equal(JSON.parse(localStorage.getItem('clic_pos_config_push_v2_state') || '{}').domainVersions.catalog, 6);
                assert.deepEqual(acks.at(-1), { id: next.id, status: 'APPLIED', quantity: 11 });
                const row = sql.prepare("SELECT value FROM storage_meta WHERE key LIKE 'config_push_inventory_ack_superseded:%'").get();
                assert.equal(JSON.parse(String(row?.value)).outcome, outcome);

                Object.assign(dbAdapter, { configPushInventoryReceiptStore: makeAdapter() });
                localStorage.setItem('clic_pos_feature_config_push_inventory_ack_recovery', 'false');
                const before = acks.length;
                pulled = [first];
                nextAck = () => Response.json({ status: 'success', outbox_id: next.id, applied_status: 'APPLIED' });
                assert.equal((await triggerErpSyncOutbox('startup'))?.applied, 1);
                assert.deepEqual(acks.slice(before), [{ id: next.id, status: 'APPLIED', quantity: 11 }]);
                assert.equal(quantity(), 11);
            } finally {
                sql.close();
            }
        }
    } finally {
        globalThis.fetch = oldFetch;
        await supabase.auth.stopAutoRefresh();
        timers.dispose();
    }
});
