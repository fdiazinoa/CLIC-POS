import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './helpers/closePreparationSQLite';
import { nativeRecoveryOperations } from './fixtures/nativeRecoveryOperations';
import { buildNativeZReportContent } from '../services/recovery/NativeZReport';
import { checkRecoveredClose, openDayErrorMessage, restoreOpenDay, belongsToOpenDay, openDayMemberForTerminal } from '../services/recovery/CommercialOpenDay';
import { isRecoveredOperation } from '../services/recovery/PendingOperationsRecovery';
import { buildErpSalePayload, buildErpCreditNotePayload, buildErpCashMovementPayload } from '../services/sync/erpOutboundPayloads';

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000';
const [tenantId, companyId, storeId, terminalId] = [1, 2, 3, 4].map(uuid);
const scope = () => ({ tenantId, terminalId, localId: 'T1', key: 'testScope' });
const original = nativeRecoveryOperations('series');
const [sale, refund, next] = original.transactions;
const response = () => JSON.parse(JSON.stringify({
    status: 'ready', pendingApplication: [], scope: scope(), count: 5, baselineId: 'Z1',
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
        await pg.exec(readFileSync(join(erp!, 'supabase/migrations/20261213233500_pos_open_day_status_enum.sql'), 'utf8'));
        await pg.exec(readFileSync(join(erp!, 'supabase/migrations/20261214001500_pos_open_day_pending_application.sql'), 'utf8'));
        const insert = (event: string, body: any, date: string) =>
            pg.query("insert into erp_sync_inbox(tenant_id,store_id,terminal_id,event_type,payload,status,created_at) values($1,$2,$3,$4,$5,'APPLIED',$6)",
                [tenantId, storeId, terminalId, event, { company_id: companyId, ...body }, date]);
        const fetch = () => readOpenDay({ rpc: async () => ({ data: (await pg.query(
            'select erp_pos_open_day_v1($1,$2,$3,$4,true) as day', [tenantId, companyId, storeId, terminalId])).rows[0].day }) },
            { p_tenant_id: tenantId, p_company_id: companyId, p_store_id: storeId, p_terminal_id: terminalId },{includePending:true});
        const closedAt = '2026-09-06T10:00:00Z';
        await insert('CASH_CLOSE_POSTED', { report: { id: 'Z1', openDayVersion: 1, closedAt,
            recoveryMemberIds: { transactions: [], cashMovements: [], collections: [] } } }, closedAt);
        const day = response();
        await insert('SALE_POSTED', { transaction: day.transactions[0] }, sale.date);
        await insert('SALES_CREDIT_NOTE_POSTED', { transaction: day.transactions[1] }, refund.date);
        for (const movement of day.cashMovements) await insert('CASH_MOVEMENT_POSTED', { movement }, movement.timestamp);
        await insert('POS_COLLECTION_POSTED', { collection: day.collections[0] }, day.collections[0].date);
        for (const tx of [sale,refund]) {
            await insert('PAYMENT_POSTED',{summary:{transaction_id:tx.id},
                payments:tx.payments.map((payment:any)=>({...payment,source_transaction_id:tx.id}))},tx.date);
        }
        await pg.exec("update erp_sync_inbox set status='FAILED' where event_type in ('SALE_POSTED','PAYMENT_POSTED')");
        const recovered = await restoreOpenDay(db, { scope, fetch });
        assert.ok(recovered);
        assert.equal(recovered.transactions.length,2);
        assert.equal(recovered.cashMovements.length,2);
        assert.equal(recovered.collections.length,1);
        await assert.rejects(checkRecoveredClose(db,recovered,{scope,fetch}),/PENDING_APPLICATION/);
        await pg.exec("update erp_sync_inbox set status='APPLIED' where event_type='SALE_POSTED'");
        await assert.rejects(checkRecoveredClose(db,recovered,{scope,fetch}),/PENDING_APPLICATION/);
        await pg.exec("update erp_sync_inbox set status='APPLIED' where event_type='PAYMENT_POSTED'");
        await checkRecoveredClose(db,recovered,{scope,fetch});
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

test('a rejected sale and payment restore once without replay and require ERP confirmation before Z',async()=>{
    const f = fixture();
    try {
        let {db} = f.open();
        f.enabled(false);
        const data = response();
        // After a reset the original V3 inventory generation no longer exists locally.
        const stamp = JSON.stringify(['old-binding','old-sync',1,2,3]);
        Object.assign(data.transactions[0], {v3InventoryBaseline:stamp,v3Binding:'old-binding',v3CommitFingerprint:'original'});
        data.pendingApplication = [{group:'transactions',id:data.transactions[0].id,status:'FAILED'}];
        const source = {scope,fetch:async()=>data};
        const restored = await restoreOpenDay(db,source);
        assert.ok(restored);
        const row = restored.transactions[0];
        assert.ok(isRecoveredOperation(row));
        assert.equal(row.syncStatus,'BLOCKED_FUNCTIONAL');
        const stored = await db.getDocument<any>('transactions',row.id);
        assert.equal(stored?.v3InventoryBaseline,stamp);
        assert.deepEqual(await db.getCollection('inventoryLedger'),[]);
        assert.equal((row as any)._forceSyncReplay,false);
        assert.equal(row.date,data.transactions[0].date);
        assert.deepEqual(row.payments,data.transactions[0].payments);
        db = f.restart().db;
        assert.equal(await restoreOpenDay(db,source),null);
        await assert.rejects(checkRecoveredClose(db,restored,source),/PENDING_APPLICATION/);
        await assert.rejects(checkRecoveredClose(db,restored,{scope,fetch:async()=>({...response(),pendingApplication:undefined})}),/INCOMPLETE/);
        const missing = response();
        missing.transactions.shift();
        missing.count--;
        await assert.rejects(checkRecoveredClose(db,restored,{scope,fetch:async()=>({...missing,pendingApplication:[]})}),/INCOMPLETE/);
        data.pendingApplication=[];
        await checkRecoveredClose(db,restored,source);
    } finally { f.close(); }
});

test('unknown or orphan ERP pending states cannot create a partial day',async()=>{
    const f=fixture();
    try {
        const {db}=f.open();
        for(const status of ['FAILED','FAKE']){
            const data=response();
            data.pendingApplication=[{group:'transactions',id:'absent',status}];
            await assert.rejects(restoreOpenDay(db,{scope,fetch:async()=>data}),/INCOMPLETE/);
            assert.deepEqual(await db.getCollection('transactions'),[]);
        }
        for(const [code,detail] of [['Operational fetch failed: 403','denegó'],['OPEN_DAY_DISABLED','desactivada'],['OPEN_DAY_NO_BASELINE','referencia'],['OPEN_DAY_INCOMPLETE','documentos'],['Failed to fetch','internet']])
            assert.ok(openDayErrorMessage(new Error(code)).includes(detail));
    } finally { f.close(); }
});

test('a recovered sale in processing cannot hide a later rejected payment under a Z',async()=>{
    const f=fixture();
    try {
        const {db}=f.open();
        const data=response();
        await assert.rejects(restoreOpenDay(db,{scope,fetch:async()=>({...data,pendingApplication:undefined})}),/INCOMPLETE/);
        data.pendingApplication=[{group:'transactions',id:data.transactions[0].id,status:'PROCESSING'}];
        const source={scope,fetch:async()=>data};
        const restored=await restoreOpenDay(db,source);
        assert.ok(restored);
        data.pendingApplication[0].status='DEAD_LETTER';
        await assert.rejects(checkRecoveredClose(db,restored,source),/PENDING_APPLICATION/);
        data.pendingApplication=[];
        await checkRecoveredClose(db,restored,source);
    } finally { f.close(); }
});

test('Z matches recovered rows by ERP UUID when the POS kept a different local code', async () => {
    const {selectPendingSessionTransactions} = await import('../services/sync/ClosedTransactionMembership');
    const f = fixture();
    try {
        const {db} = f.open();
        const day = await restoreOpenDay(db, {scope,fetch:async()=>response()});
        assert.ok(day);
        const member = openDayMemberForTerminal(scope(), terminalId);
        for (const row of [...day.transactions,...day.cashMovements,...day.collections]) {
            assert.equal(member(row),true);
            assert.equal(openDayMemberForTerminal(scope(),uuid(99))(row),false);
            assert.equal(openDayMemberForTerminal({...scope(),key:'other'},terminalId)(row),false);
        }
        const tx = {...day.transactions[0],source_terminal_id:undefined};
        const rows = [tx,{...tx,id:'local',_posRecovery:undefined}];
        assert.deepEqual(selectPendingSessionTransactions(rows,[terminalId],new Set(),member),[tx]);
        assert.deepEqual(selectPendingSessionTransactions(rows,[terminalId],new Set([tx.id]),member),[]);
    } finally { f.close(); }
});

function rejectedSale() {
    const data = response();
    const tx = data.transactions[0];
    Object.assign(tx, {v3InventoryBaseline:'["prior",1,2,3,4]',v3CommitFingerprint:'retained'});
    data.pendingApplication = [{group:'transactions',id:tx.id,status:'FAILED'}];
    const apply = () => {
        const correctedDate = new Date(Date.parse(tx.date) - 86400000).toISOString();
        tx._posDateResolution = {originalDate:tx.date,correctedDate,resolutionId:uuid(18)};
        tx.date = correctedDate;
        data.pendingApplication = [];
    };
    return {data,tx,apply,source:{scope,fetch:async()=>data}};
}

test('approved date reconciles once with retained V3 facts, survives reboot and never enters the outbox',async()=>{
    const f=fixture();
    try {
        const {db}=f.open();
        const {source,tx,apply}=rejectedSale();
        const day=await restoreOpenDay(db,source);
        assert.ok(day);
        const row=day.transactions[0];
        apply();
        const first=await checkRecoveredClose(db,day,source);
        const second=await checkRecoveredClose(db,day,source);
        assert.deepEqual(first,second);
        const restarted=f.restart().db;
        const saved=await restarted.getDocument<any>('transactions',row.id);
        assert.equal(saved.date,tx.date);
        assert.equal(saved._posDateResolution.originalDate,row.date);
        assert.equal(saved.syncStatus,'COMPLETED');
        assert.equal(saved._posRecovery.erpStatus,undefined);
        assert.equal(saved._forceSyncReplay,false);
        assert.equal(saved.v3CommitFingerprint,'retained');
        assert.ok(isRecoveredOperation(saved));
        assert.deepEqual(saved.payments,row.payments);
        assert.deepEqual(await restarted.getCollection('inventoryLedger'),[]);
        await checkRecoveredClose(restarted,first,{scope,fetch:async()=>assert.fail('unexpected fetch')});
    } finally { f.close(); }
});

test('missing approval, altered amount, wrong source, pending payment and wrong scope retain the original',async()=>{
    const f=fixture();
    try {
        const {db}=f.open();
        const {source,tx,apply,data}=rejectedSale();
        const day=await restoreOpenDay(db,source);
        assert.ok(day);
        apply();
        for (const change of [
            (r:any)=>delete r._posDateResolution,
            (r:any)=>r.total++,
            (r:any)=>r._posDateResolution.originalDate=r.date,
            (r:any)=>r._posDateResolution.resolutionId='',
            (r:any)=>r._posDateResolution.correctedDate='invalid',
        ]) {
            const edited=structuredClone(data);
            change(edited.transactions[0]);
            await assert.rejects(checkRecoveredClose(db,day,{scope,fetch:async()=>edited}));
        }
        await assert.rejects(checkRecoveredClose(db,day,{scope,fetch:async()=>({...data,
            pendingApplication:[{group:'transactions',id:tx.id,status:'PROCESSING'}]})}),/INCOMPLETE/);
        let key=scope().key;
        await assert.rejects(checkRecoveredClose(db,day,{scope:()=>({...scope(),key}),fetch:async()=>{
            key='another';
            return data;
        }}),/SCOPE/);
        assert.deepEqual(await db.getDocument('transactions',tx.id),day.transactions[0]);
    } finally { f.close(); }
});

test('concurrent local edits or storage failures never release a recovered Z',async()=>{
    const f=fixture();
    try {
        const {db}=f.open();
        const {source,tx,apply}=rejectedSale();
        delete tx.v3InventoryBaseline;
        const day=await restoreOpenDay(db,source);
        assert.ok(day);
        apply();
        f.fail(true);
        await assert.rejects(checkRecoveredClose(db,day,source),/disk failed/);
        f.fail(false);
        assert.deepEqual(await db.getDocument('transactions',tx.id),day.transactions[0]);
        const racing = new Proxy(db,{get(target,key){
            if (key==='saveDocumentsAtomically') return async (...args:Parameters<NonNullable<typeof db.saveDocumentsAtomically>>)=>{
                await db.saveDocument('transactions',{...day.transactions[0],zReportId:'already-closed'});
                return db.saveDocumentsAtomically!(...args);
            };
            return Reflect.get(target,key);
        }});
        await assert.rejects(checkRecoveredClose(racing,day,source),/CONFLICT/);
        assert.equal((await db.getDocument<any>('transactions',tx.id)).zReportId,'already-closed');
    } finally { f.close(); }
});

test('reconnect and ordinary sync recheck a pending document without an extra timer or replay',async()=>{
    const {attachOpenDayReview}=await import('../services/recovery/OpenDayReview');
    const f=fixture();
    try {
        const {db}=f.open();
        const {source,tx,apply}=rejectedSale();
        const day=await restoreOpenDay(db,source);
        assert.ok(day);
        let canRun=false;
        let count=0;
        const connection=new EventTarget();
        const listeners=new Set<(state:{lastSyncTime:string|null})=>void>();
        const tick=(lastSyncTime:string)=>listeners.forEach(fn=>fn({lastSyncTime}));
        const sync={
            getState:()=>({lastSyncTime:'before'}),
            subscribe(fn:(state:{lastSyncTime:string|null})=>void){
                listeners.add(fn);
                return ()=>{ listeners.delete(fn); };
            },
        };
        let done:Promise<unknown>=Promise.resolve();
        const stop=attachOpenDayReview(sync,connection,()=>canRun,async()=>{
            count++;
            done=checkRecoveredClose(db,day,source);
            await done;
        });
        tick('offline');
        canRun=true;
        tick('offline');
        assert.equal(count,0);
        connection.dispatchEvent(new Event('online'));
        await assert.rejects(done,/PENDING_APPLICATION/);
        apply();
        tick('next');
        tick('next');
        await done;
        assert.equal((await db.getDocument<any>('transactions',tx.id)).date,tx.date);
        stop();
        connection.dispatchEvent(new Event('online'));
        tick('more');
        assert.equal(count,2);
    } finally { f.close(); }
});

test('ERP open-day projection keeps original until payment applies, then client commits the approved date', {skip:!erp}, async()=>{
    const {readOpenDay}=await import(join(erp!, 'server/services/posOpenDay.js'));
    const f=fixture();
    const oldFlag=process.env.POS_DATE_RESOLUTION_READ_ENABLED;
    const oldOpen=process.env.POS_OPEN_DAY_ENABLED;
    try {
        process.env.POS_DATE_RESOLUTION_READ_ENABLED='true';
        process.env.POS_OPEN_DAY_ENABLED='true';
        const {db}=f.open();
        const {data,tx}=rejectedSale();
        tx.id=uuid(9);
        const originalDate=tx.date;
        const correctedDate=new Date(Date.parse(tx.date)-86400000).toISOString();
        data.transactions=[tx];
        data.cashMovements=[];
        data.collections=[];
        data.count=1;
        data.pendingApplication[0].id=tx.id;
        const event={transaction_id:tx.id,original_date:originalDate,corrected_date:correctedDate,id:uuid(18)};
        let records:typeof event[]=[];
        const mock={
            rpc:async()=>({data}),
            from(table:string){assert.equal(table,'erp_pos_date_resolutions');return this;},
            select(){return this;},
            eq(){return this;},
            in:async()=>({data:records}),
        };
        const source={scope,fetch:()=>readOpenDay(mock,{p_tenant_id:tenantId,p_company_id:companyId,
            p_store_id:storeId,p_terminal_id:terminalId},{includePending:true})};
        const day=await restoreOpenDay(db,source);
        assert.ok(day);
        tx.date=correctedDate;
        records=[event];
        const pending=await source.fetch();
        assert.equal(pending.transactions[0].date,originalDate);
        await assert.rejects(checkRecoveredClose(db,day,source),/PENDING_APPLICATION/);
        data.pendingApplication=[];
        const updated=await checkRecoveredClose(db,day,source);
        assert.equal(updated.transactions[0].date,correctedDate);
        assert.equal((await f.restart().db.getDocument<any>('transactions',tx.id))._posDateResolution.resolutionId,event.id);
    } finally {
        if (oldFlag===undefined) delete process.env.POS_DATE_RESOLUTION_READ_ENABLED;
        else process.env.POS_DATE_RESOLUTION_READ_ENABLED=oldFlag;
        if (oldOpen===undefined) delete process.env.POS_OPEN_DAY_ENABLED;
        else process.env.POS_OPEN_DAY_ENABLED=oldOpen;
        f.close();
    }
});
