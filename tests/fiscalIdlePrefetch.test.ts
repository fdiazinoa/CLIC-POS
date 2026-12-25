import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { NativeFiscalWorkflowV2Store, FISCAL_WORKFLOW_V2_SCHEMA } from '../services/db/FiscalWorkflowV2Store';
import { fiscalWorkflowScopeKey } from '../services/fiscal/FiscalWorkflowV2Types';
import { captureFiscalStatusBoundContext } from '../services/fiscal/FiscalBoundContext';
import { createFiscalWorkflowV2Client } from '../services/fiscal/FiscalWorkflowV2Client';
import { clearFiscalWorkflowCapability } from '../services/fiscal/FiscalWorkflowV2Capability';
import { attachFiscalStatusLifecycle } from '../services/fiscal/FiscalStatusLifecycle';

const scope = {tenantId:'tenant',companyId:'company',storeId:'store',terminalId:'terminal',deviceId:'device'};
const authorityHash = 'a'.repeat(64);

async function fixture(t: test.TestContext, idlePrefetchEnabled = true, single = false) {
  clearFiscalWorkflowCapability();
  const db = new DatabaseSync(':memory:');
  db.exec(FISCAL_WORKFLOW_V2_SCHEMA);
  const start = Date.now(), clock = { now: start };
  t.mock.method(Date,'now',()=>clock.now);
  t.after(()=>{clearFiscalWorkflowCapability(); db.close();});
  const native = new NativeFiscalWorkflowV2Store(()=>({
    query: async(q:string,v:any[]=[])=>({values:db.prepare(q).all(...v)}),
    run: async(q:string,v:any[]=[])=>({changes:db.prepare(q).run(...v)}),
    execute: async(q:string)=>{db.exec(q);},
  }),work=>work());
  const credentials = {...scope,syncToken:'synthetic-sync',deviceToken:'synthetic-device',syncTokenExpiresAt:'2099-01-01',
    deviceTokenExpiresAt:'2020-01-01',authStatus:'AUTHENTICATED',deviceTokenSource:'ERP_REGISTER'};
  const identity = {...scope,erpSyncBaseUrl:'https://erp.example.invalid/api/sync',syncToken:credentials.syncToken};
  const pool = (single?[1]:[1,2]).map(n=>({schemaVersion:2,scope,authorityHash,operationKind:'SALE',state:'PERMIT',
    issuerRnc:'101010101',environment:0,nonce:'synthetic',createdAt:new Date(start).toISOString(),
    expiresAt:new Date(start+600000).toISOString(),permitId:'00000000-0000-4000-8000-00000000000'+n,
    transactionId:'10000000-0000-4000-8000-00000000000'+n}));
  let calls = 0;
  const client = createFiscalWorkflowV2Client({idlePrefetchEnabled,store:()=>native,
    readAuth:()=>captureFiscalStatusBoundContext(()=>identity,()=>credentials as any),
    fetchImpl:async(url)=>{
      if(String(url).endsWith('/capability'))return Response.json({schemaVersion:2,capability:'fiscalWorkflowV2',
        version:2,scope,authorityHash,sessionExpiresAt:'2099-01-01'});
      assert.match(String(url),/\/permits$/);
      calls++;
      return Response.json({schemaVersion:2,authorityHash,permits:pool});
    }});
  await client.discover();
  await client.prefetch();
  assert.equal(calls,1);
  return {client,native,db,clock,credentials,calls:()=>calls};
}

test('idle sync checks the real SQLite pool without extending the refill window',async t=>{
  const f=await fixture(t);
  f.clock.now+=30000;
  await f.client.prefetchOnIdleSync();
  assert.equal(f.calls(),1);
  f.clock.now+=30000;
  await f.client.prefetchOnIdleSync();
  assert.equal(f.calls(),2);
  f.clock.now--;
  await f.client.prefetchOnIdleSync();
  assert.equal(f.calls(),3);
  await f.client.prefetch();
  assert.equal(f.calls(),4);
});

for(const [field,value] of [
  ['state',"'CONSUMED'"], ['state',"'RESERVED'"], ['scope_key',"'another'"],
  ['permit_json',"json_set(permit_json,'$.leaseId','lease')"],
  ['permit_json',"json_set(permit_json,'$.operationKind','RETURN')"],
  ['permit_json',"json_set(permit_json,'$.authorityHash','another')"],
  ['expires_at',"'2000-01-01T00:00:00.000Z'"],
])test('insufficient eligible permits with '+value,async t=>{
  const f=await fixture(t,true,true);
  const columns=['scope_key','permit_json','expires_at','state'];
  const projection=columns.map(col=>col===field?value:col).join(',');
  f.db.exec(`INSERT INTO pos_fiscal_permits_v2 (permit_id,transaction_id,scope_key,permit_json,expires_at,state)
    SELECT 'synthetic-other','other-id',${projection} FROM pos_fiscal_permits_v2`);
  assert.equal(await f.native.salePermitReserveUntil(fiscalWorkflowScopeKey(scope),authorityHash,new Date(f.clock.now+60000).toISOString()),null);
  const check=t.mock.method(f.native,'salePermitReserveUntil');
  await f.client.prefetchOnIdleSync();
  assert.equal(f.calls(),2);
  assert.equal(check.mock.callCount(),0);
});

test('disabled optimization never inspects the local reserve',async t=>{
  const f=await fixture(t,false);
  const check=t.mock.method(f.native,'salePermitReserveUntil');
  await f.client.prefetchOnIdleSync();
  assert.equal(f.calls(),2);
  assert.equal(check.mock.callCount(),0);
});

test('a failed SQLite read falls back to a real refill',async t=>{
  const f=await fixture(t);
  f.native.salePermitReserveUntil=async()=>{throw Error('synthetic busy');};
  await f.client.prefetchOnIdleSync();
  assert.equal(f.calls(),2);
});

test('an urgent refill does not share the optional SQLite check',async t=>{
  const f=await fixture(t);
  let resume!:(value:number)=>void;
  f.native.salePermitReserveUntil=()=>new Promise(resolve=>{resume=resolve;});
  const pending=f.client.prefetchOnIdleSync();
  const direct=f.client.prefetch();
  resume(f.clock.now+90000);
  await Promise.all([pending,direct]);
  assert.equal(f.calls(),2);
});

test('session rotation while inspecting SQLite rejects stale evidence',async t=>{
  const f=await fixture(t);
  f.native.salePermitReserveUntil=async()=>{f.credentials.deviceToken='rotated';return f.clock.now+90000;};
  await assert.rejects(f.client.prefetchOnIdleSync(),/SCOPE_CHANGED/);
  assert.equal(f.calls(),1);
});

for(const event of ['sale','online','dispose','none'])test('idle check overlapping '+event,async t=>{
  const f=await fixture(t);
  let sync!:(state:any)=>void,sale!:()=>void,online!:()=>void;
  let resume!:(until:number)=>void;
  const triggers:boolean[]=[];
  f.native.salePermitReserveUntil=()=>new Promise(resolve=>{resume=resolve;});
  const cleanup=attachFiscalStatusLifecycle({
    async runAutomatic(idle=false,stillIdle){
      triggers.push(idle);
      if(idle)await f.client.prefetchOnIdleSync(stillIdle);
    },
    dispose:()=>f.client.invalidate(),
  },{
    online:()=>true,hydrated:true,syncTime:null,
    subscribe:listener=>{sync=listener;return ()=>{};},
    addOnline:listener=>{online=listener;},removeOnline:()=>{},
    addTransactionsUpdated:listener=>{sale=listener;},removeTransactionsUpdated:()=>{},
  });
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  try{
    await settle();
    sync({lastSyncTime:'busy',isSyncing:false,hasError:false,pendingCount:1});
    await settle();
    sync({lastSyncTime:'idle',isSyncing:false,hasError:false,pendingCount:0});
    if(event==='sale')sale();
    if(event==='online')online();
    if(event==='dispose')cleanup();
    assert.deepEqual(triggers,[false,false,true]);
    resume(f.clock.now+90000);
    await settle();
    assert.equal(f.calls(),event==='sale'||event==='online'?2:1);
  }finally{if(event!=='dispose')cleanup();}
});

test('online batch replay preserves consumed and reserved rows and detects conflicts across scopes',async t=>{
  const {db,native,client,calls}=await fixture(t);
  db.exec("UPDATE pos_fiscal_permits_v2 SET state=CASE WHEN rowid=1 THEN 'CONSUMED' ELSE 'RESERVED' END");
  await client.prefetchOnIdleSync();
  assert.equal(calls(),2);
  assert.deepEqual(db.prepare('SELECT state FROM pos_fiscal_permits_v2 ORDER BY rowid').all().map(r=>r.state),['CONSUMED','RESERVED']);
  const saved=JSON.parse(String(db.prepare('SELECT permit_json FROM pos_fiscal_permits_v2 WHERE rowid=1').get()!.permit_json));
  const other='other-scope', op=await native.refillOperation(other);
  await assert.rejects(native.savePermits(other,op,[{...saved,scope:{...scope,terminalId:'other'}}],true));
  assert.equal(await native.refillOperation(other),op);
  await native.savePermits(other,op,[{...saved,state:'CONSUMED'}],true);
  assert.equal(db.prepare('SELECT state FROM pos_fiscal_permits_v2 WHERE rowid=1').get()!.state,'CONSUMED');
});

test('batch lookup validates operation and rolls back in-batch conflicts before a safe retry',async t=>{
  const {db,native}=await fixture(t);
  const key=fiscalWorkflowScopeKey(scope),op=await native.refillOperation(key);
  const row=JSON.parse(String(db.prepare('SELECT permit_json FROM pos_fiscal_permits_v2 WHERE rowid=1').get()!.permit_json));
  const next={...row,permitId:'third',transactionId:'third-sale'};
  const size=()=>db.prepare('SELECT count(*) n FROM pos_fiscal_permits_v2').get()!.n;
  await assert.rejects(native.savePermits(key,'wrong',[next],true));
  await assert.rejects(native.savePermits(key,op,Array(17).fill(next),true));
  await assert.rejects(native.savePermits(key,op,[next,{...next,nonce:'conflict'}],true));
  assert.equal(size(),2);
  assert.equal(await native.refillOperation(key),op);
  await native.savePermits(key,op,[next,next],true);
  assert.equal(size(),3);
  assert.equal(db.prepare('SELECT count(*) n FROM pos_fiscal_refill_v2').get()!.n,0);
});

test('equal expiry and mixed pool use the SQLite reserve index without temporary sorting',async t=>{
  const {db,clock}=await fixture(t);
  const plans:string[]=[];
  const native=new NativeFiscalWorkflowV2Store(()=>({
    query:async(q:string,v:any[]=[])=>{
      for(const row of db.prepare('EXPLAIN QUERY PLAN '+q).all(...v))plans.push(String(row.detail));
      return {values:db.prepare(q).all(...v)};
    },
    run:async()=>{throw Error('unexpected write');},
    execute:async()=>{throw Error('unexpected transaction');},
  }),work=>work());
  const read=()=>native.salePermitReserveUntil(fiscalWorkflowScopeKey(scope),authorityHash,new Date(clock.now+60000).toISOString());
  assert.equal(await read(),clock.now+600000);
  db.exec(`INSERT INTO pos_fiscal_permits_v2 (permit_id,transaction_id,scope_key,permit_json,expires_at,state)
    SELECT 'lease','lease-sale',scope_key,json_set(permit_json,'$.leaseId','lease'),expires_at,state
    FROM pos_fiscal_permits_v2 WHERE rowid=1`);
  assert.equal(await read(),clock.now+600000);
  db.exec("UPDATE pos_fiscal_permits_v2 SET state='CONSUMED' WHERE rowid=1");
  assert.equal(await read(),null);
  assert.match(plans.join(' '),/pos_fiscal_permits_pool_v2/);
  assert.doesNotMatch(plans.join(' '),/TEMP B-TREE/);
});

test('invalid and expired sessions never use idle evidence or issue a request',async t=>{
  const f=await fixture(t);
  const check=t.mock.method(f.native,'salePermitReserveUntil');
  f.credentials.syncToken='mismatched';
  await f.client.prefetchOnIdleSync();
  f.credentials.syncToken='synthetic-sync';
  f.credentials.syncTokenExpiresAt=new Date(f.clock.now-1).toISOString();
  await f.client.prefetchOnIdleSync();
  assert.equal(f.calls(),1);
  assert.equal(check.mock.callCount(),0);
});

test('low balance cannot bypass session rotation during the local read',async t=>{
  const f=await fixture(t);
  f.native.salePermitReserveUntil=async()=>{f.credentials.deviceToken='rotated';return null;};
  await assert.rejects(f.client.prefetchOnIdleSync(),/SCOPE_CHANGED/);
  assert.equal(f.calls(),1);
});

test('insufficient validity after the local read triggers the full refill',async t=>{
  const f=await fixture(t);
  f.native.salePermitReserveUntil=async()=>f.clock.now+60000;
  await f.client.prefetchOnIdleSync();
  assert.equal(f.calls(),2);
});
