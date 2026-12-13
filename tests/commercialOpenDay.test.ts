import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './helpers/closePreparationSQLite';
import { nativeRecoveryOperations } from './fixtures/nativeRecoveryOperations';
import { buildNativeZReportContent } from '../services/recovery/NativeZReport';
import { restoreOpenDay, belongsToOpenDay } from '../services/recovery/CommercialOpenDay';
import { isRecoveredOperation } from '../services/recovery/PendingOperationsRecovery';
import { buildErpSalePayload, buildErpCreditNotePayload, buildErpCashMovementPayload } from '../services/sync/erpOutboundPayloads';

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000';
const [tenantId, companyId, storeId, terminalId] = [1, 2, 3, 4].map(uuid);
const scope = () => ({ tenantId, terminalId, localId: 'T1', key: 'testScope' });
const original = nativeRecoveryOperations('series');
const [sale, refund, next] = original.transactions;
const response = () => JSON.parse(JSON.stringify({
    status: 'ready', scope: scope(), count: 5, baselineId: 'Z1',
    transactions: [buildErpSalePayload(sale), buildErpCreditNotePayload(refund)],
    cashMovements: original.cashMovements.map(buildErpCashMovementPayload),
    collections: [{ ...original.collections[0], terminalId }],
}));
function report(day: any) {
    return buildNativeZReportContent({
        terminalTransactions: [...day.transactions, next],
        terminalCashMovements: day.cashMovements, terminalCollections: day.collections,
        config: original.config, terminalId: 'T1', notes: '', reportData: original.declaration,
        fallbackOpenedAt: sale.date,
    });
}

test('commercial rows + new sale produce the same Z, no replay or repeated download on restart', async () => {
    const f = fixture();
    const { db } = f.open();
    f.enabled(false);
    let calls = 0;
    const source = { scope, fetch: async () => { calls++; return response(); } };
    try {
        const [day] = await Promise.all([restoreOpenDay(db, source), restoreOpenDay(db, source)]);
        assert.ok(day);
        for (const row of [...day.transactions, ...day.cashMovements, ...day.collections]) {
            assert.ok(isRecoveredOperation(row));
            assert.ok(belongsToOpenDay(row, scope().key));
            assert.ok(!belongsToOpenDay(row, 'other'));
        }
        assert.ok(!isRecoveredOperation(next));
        assert.deepEqual(report(day), report({ transactions: [sale, refund], cashMovements: original.cashMovements,
            collections: [original.collections[0]] }));
        for (const table of ['inventoryLedger', 'recoveryOriginals', 'zReports', 'transactionHistory', 'customers'])
            assert.equal((await db.getCollection(table)).length, 0);
        const restarted = f.restart().db;
        assert.equal(await restoreOpenDay(restarted, source), null);
        assert.equal((await restarted.getCollection('transactions')).length, 2);
        assert.equal(calls, 1);
    } finally { f.close(); }
});

test('incomplete, unactivated, crossed and malformed responses cannot publish any document', async () => {
    const f = fixture();
    const { db } = f.open();
    try {
        const day = response();
        for (const invalid of [{ status: 'unavailable' }, { status: 'disabled' }, { count: 4 },
            { scope: { ...scope(), tenantId: 'other' } }, { transactions: [sale, sale] },
            { collections: [{ ...day.collections[0], zReportId: 'closed' }] },
            { cashMovements: [{ ...day.cashMovements[0], amount: null }, day.cashMovements[1]] }]) {
            await assert.rejects(restoreOpenDay(db, { scope, fetch: async () => ({ ...day, ...invalid }) }));
        }
        let key = 'testScope';
        await assert.rejects(restoreOpenDay(db, { scope: () => ({ ...scope(), key }),
            fetch: async () => { key = 'different'; return day; } }), /SCOPE/);
        for (const table of ['transactions', 'cashMovements', 'collections'])
            assert.deepEqual(await db.getCollection(table), []);
    } finally { f.close(); }
});

test('disk failure rolls back documents and marker, retry succeeds', async () => {
    const f = fixture();
    const { db } = f.open();
    try {
        f.failOnCollection('collections');
        const source = { scope, fetch: async () => response() };
        await assert.rejects(restoreOpenDay(db, source), /disk failed/);
        assert.deepEqual(await db.getCollection('transactions'), []);
        f.failOnCollection(null);
        assert.ok(await restoreOpenDay(db, source));
    } finally { f.close(); }
});

test('existing operation remains offline and untouched', async () => {
    const f = fixture();
    const { db } = f.open();
    f.enabled(false);
    try {
        await db.saveDocument('transactions', sale);
        assert.equal(await restoreOpenDay(db, { scope, fetch: async () => assert.fail('network') }), null);
    } finally { f.close(); }
});

const erp = process.env.CLIC_ERP_REVIEW_PATH;
test('ERP migration and actual service → SQLite → mixed Z → zero pending documents', { skip: !erp }, async () => {
    const { PGlite } = createRequire(join(erp!, 'package.json'))('@electric-sql/pglite');
    const { readOpenDay } = await import(join(erp!, 'server/services/posOpenDay.js'));
    const pg = new PGlite();
    const f = fixture();
    const { db } = f.open();
    f.enabled(false);
    const previous = process.env.POS_OPEN_DAY_ENABLED;
    process.env.POS_OPEN_DAY_ENABLED = 'true';
    try {
        await pg.exec(`
          create role anon; create role authenticated; create role service_role;
          create table erp_stores(id uuid,tenant_id uuid,company_id uuid);
          create table erp_terminals(id uuid,store_id uuid);
          create table erp_sync_inbox(id uuid default gen_random_uuid(),tenant_id uuid,store_id uuid,terminal_id uuid,
              event_type text,payload jsonb,status text,created_at timestamptz);
          insert into erp_stores values('${storeId}','${tenantId}','${companyId}');
          insert into erp_terminals values('${terminalId}','${storeId}');
        `);
        await pg.exec(readFileSync(join(erp!, 'supabase/migrations/20261213120000_pos_open_day.sql'), 'utf8'));
        const insert = (event: string, body: any, date: string) =>
            pg.query("insert into erp_sync_inbox(tenant_id,store_id,terminal_id,event_type,payload,status,created_at) values($1,$2,$3,$4,$5,'APPLIED',$6)",
                [tenantId, storeId, terminalId, event, { company_id: companyId, ...body }, date]);
        const fetch = () => readOpenDay({ rpc: async () => ({ data: (await pg.query(
            'select erp_pos_open_day_v1($1,$2,$3,$4) as day', [tenantId, companyId, storeId, terminalId])).rows[0].day }) },
            { p_tenant_id: tenantId, p_company_id: companyId, p_store_id: storeId, p_terminal_id: terminalId });
        const closedAt = '2026-09-06T10:00:00Z';
        await insert('CASH_CLOSE_POSTED', { report: { id: 'Z1', openDayVersion: 1, closedAt,
            recoveryMemberIds: { transactions: [], cashMovements: [], collections: [] } } }, closedAt);
        const day = response();
        await insert('SALE_POSTED', { transaction: day.transactions[0] }, sale.date);
        await insert('SALES_CREDIT_NOTE_POSTED', { transaction: day.transactions[1] }, refund.date);
        for (const movement of day.cashMovements) await insert('CASH_MOVEMENT_POSTED', { movement }, movement.timestamp);
        await insert('POS_COLLECTION_POSTED', { collection: day.collections[0] }, day.collections[0].date);
        const recovered = await restoreOpenDay(db, { scope, fetch });
        assert.ok(recovered);
        const ids = (rows: {id: string}[]) => rows.map(row => row.id);
        await insert('SALE_POSTED', { transaction: next }, next.date);
        await insert('CASH_CLOSE_POSTED', { report: { ...report(recovered), id: 'Z2', closedAt: '2026-09-08T00:00:00Z',
            openDayVersion: 1, recoveryMemberIds: { transactions: ids([...recovered.transactions, next]),
                cashMovements: ids(recovered.cashMovements), collections: ids(recovered.collections) } } }, '2026-09-08T00:00:00Z');
        assert.equal((await fetch()).count, 0);
    } finally {
        if (previous === undefined) delete process.env.POS_OPEN_DAY_ENABLED;
        else process.env.POS_OPEN_DAY_ENABLED = previous;
        f.close();
        await pg.close();
    }
});

test('legacy catalog rows never suppress the ERP download', async () => {
    const f = fixture();
    const { db } = f.open();
    f.enabled(false);
    try {
        await db.saveDocument('collections', { id: 'group', name: 'Bebidas' });
        const day = await restoreOpenDay(db, { scope, fetch: async () => response() });
        assert.equal(day?.collections.length, 1);
    } finally { f.close(); }
});

test('a concurrent write leaves the attempt blocked through restart and retry', async () => {
    const f = fixture();
    const { db } = f.open();
    f.enabled(false);
    try {
        await assert.rejects(restoreOpenDay(db, { scope, fetch: async () => {
            await assert.rejects(restoreOpenDay(db, { scope: () => ({ ...scope(), key: 'other' }),
                fetch: async () => response() }), /SCOPE/);
            await db.saveDocument('transactions', next);
            return response();
        } }), /LOCAL_CONFLICT/);
        await assert.rejects(restoreOpenDay(f.restart().db, { scope, fetch: async () => response() }), /LOCAL_CONFLICT/);
    } finally { f.close(); }
});
