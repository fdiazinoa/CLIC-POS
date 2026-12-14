import {LegacyFiscalCheckoutAttempt} from '../services/fiscal/LegacyFiscalCheckoutAttempt';
import {describeFiscalCheckoutFailure} from '../utils/fiscalCheckoutErrorMessages';
import {FISCAL_RETURN_SCHEMA} from '../services/db/NativeFiscalReturnStore';
import {DISPATCH_POOL_INSTALL_SCHEMA,DISPATCH_STORE_POLICY_SCHEMA_V2} from '../services/db/CompanyDispatchPool';
import {describeV3Error} from '../utils/v3ErrorMessages';
import {COMPANY_DISPATCH_ESCROW_SCHEMA,DISPATCH_TRACKING_CLOCK_SCHEMA_V2} from '../services/db/CompanyDispatchEscrowStore';
import {LARGE_MASTER_SYNC_V3_SCHEMA_SQL} from '../services/db/LargeMasterSyncV3Schema';
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createContext,Script} from 'node:vm';
import ts from 'typescript';
import {CapacitorSQLiteAdapter} from '../services/db/adapters/CapacitorSQLiteAdapter';
import {consumeFiscalWorkflowBirth,FISCAL_WORKFLOW_V2_SCHEMA,NativeFiscalWorkflowV2Store} from '../services/db/FiscalWorkflowV2Store';
import { getFiscalCheckoutReserveIssue } from '../utils/fiscal/fiscalHelpers';
import {OFFLINE_FISCAL_ALLOCATION_WRITER_SCHEMA,allocationAvailability,allocationCommitPreconditions,readAllocationSelection} from '../services/db/OfflineFiscalAllocationStore';
import {NATIVE_FISCAL_RECEIPTS_SCHEMA} from '../services/db/NativeFiscalReservation';
import {DURABLE_OUTBOX_SCHEMA_SQL} from '../services/sync/DurableOutboxSchema';
import {offlineFiscalAuthorityFromConfig} from '../services/fiscal/OfflineFiscalLeaseContext';
import {allocationHash,validateOfflineFiscalAllocation,type OfflineFiscalAllocation} from '../services/fiscal/OfflineFiscalAllocation';
import {planFinancialNumbers} from '../services/db/FinancialNumberReservation';
import {tableFiscalSourceDigest} from '../services/fiscal/OfflineFiscalLease';
import {createFiscalWorkflowV2Client} from '../services/fiscal/FiscalWorkflowV2Client';
import {assertFiscalWorkflowCheckoutReplay,readFiscalWorkflowLocalScope} from '../services/fiscal/FiscalWorkflowCheckoutReplay';
import {recoverCommittedOrdinaryFiscalAttempt,retirePreparedOrdinaryFiscalAttempt} from '../services/fiscal/OrdinaryOfflineFiscalReconciliation';
import {allocationRetirementTable,OFFLINE_ALLOCATION_MARKER_RELATED_WRITER_SCHEMA,OFFLINE_ALLOCATION_RETIREMENT_WRITER_SCHEMA} from '../services/db/OfflineFiscalAllocationRetirementStore';
import {ABSOLUTE_FISCAL_RECOVERY_RELATED_WRITER_SCHEMA,ABSOLUTE_FISCAL_RECOVERY_WRITER_SCHEMA} from '../services/db/AbsoluteFiscalRecoveryStore';
import {TRACKING_ALLOCATION_SCHEMA} from '../services/db/TrackingAllocationStore';
import {TRACKING_OPERATION_SCHEMA} from '../services/db/TrackingCheckoutOperation';
import {absoluteFiscalConfirmationBytes,absoluteFiscalOfflineConfirmationBytes,absoluteFiscalOffline28260de7ConfirmationBytes} from '../services/fiscal/AbsoluteFiscalRecoveryConfirmation';
import {ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID,ABSOLUTE_FISCAL_OFFLINE_NCF} from '../services/fiscal/AbsoluteFiscalRecoveryIdentity';
import {fiscalWorkflowScopeKey,offlineFiscalAllocationRefillKey} from '../services/fiscal/FiscalWorkflowV2Types';
import {recoverableLocalTenders,sameLocalTenderSnapshot} from '../services/fiscal/LocalOfflinePaymentEvidence';
import {cartDigest} from '../services/fiscal/FiscalWorkflowRetirement';
import {assertRetirementRecoveryPromotion} from '../services/db/FiscalWorkflowRetirementStore';
import {encodeBase64,encodeOriginal,originalDigest} from '../services/recovery/OriginalCodec';
import {stableCheckoutAttemptId} from '../utils/checkoutAttemptIdentity';
import {normalizeTransactionForSync} from '../services/sync/sourceIdentity';
import {freezeNewV3PaymentTimestamps} from '../services/sync/NewV3PaymentTimestamps';
import {buildPaymentSettlementSummary,buildTransactionSettlementFields} from '../utils/paymentSettlement';
const uuid=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const scope={tenantId:'tenant',companyId:'company',storeId:'store',terminalId:uuid(1),deviceId:'device'};
const credentialsFor=(scope: {tenantId:string;companyId:string;storeId:string;terminalId:string;deviceId:string})=>({...scope,erpTenantId:scope.tenantId,erpTerminalId:scope.terminalId,deviceToken:'synthetic-device',syncToken:'expired',syncTokenExpiresAt:'2020-01-01',authStatus:'BOUND'});
const credentials=credentialsFor(scope);
async function fixture({buffer=true,expiry=null as string|null,download=true,blockEnd=3,fixtureScope=scope,issuer='101010101',environment=0 as 0|1|2,fiscalType='E32' as 'E31'|'E32'}={}){
 const scope=fixtureScope,credentials=credentialsFor(scope);
 const entries=new Map([['clic_terminal_credentials_v1',JSON.stringify(credentials)],['CLIC_POS_DEVICE_ID','device']]);
 Object.defineProperty(globalThis,'localStorage',{value:{getItem:(k:string)=>entries.get(k)||null,setItem:(k:string,v:string)=>entries.set(k,v),removeItem:(k:string)=>entries.delete(k)},configurable:true});
 const sql=new DatabaseSync(':memory:');sql.exec(FISCAL_RETURN_SCHEMA+FISCAL_WORKFLOW_V2_SCHEMA+DURABLE_OUTBOX_SCHEMA_SQL+COMPANY_DISPATCH_ESCROW_SCHEMA+TRACKING_ALLOCATION_SCHEMA+TRACKING_OPERATION_SCHEMA+DISPATCH_TRACKING_CLOCK_SCHEMA_V2+DISPATCH_POOL_INSTALL_SCHEMA+DISPATCH_STORE_POLICY_SCHEMA_V2+LARGE_MASTER_SYNC_V3_SCHEMA_SQL.match(/CREATE TABLE IF NOT EXISTS master_v3_operational_owner \([\s\S]*?\n\);/)![0]+`CREATE TABLE documents(collection_name TEXT,doc_id TEXT,data TEXT,sort_order INTEGER,updatedAt TEXT,PRIMARY KEY(collection_name,doc_id));CREATE TABLE sync_queue(id TEXT PRIMARY KEY,payload TEXT);`+NATIVE_FISCAL_RECEIPTS_SCHEMA+OFFLINE_FISCAL_ALLOCATION_WRITER_SCHEMA+ABSOLUTE_FISCAL_RECOVERY_WRITER_SCHEMA+ABSOLUTE_FISCAL_RECOVERY_RELATED_WRITER_SCHEMA+OFFLINE_ALLOCATION_RETIREMENT_WRITER_SCHEMA+OFFLINE_ALLOCATION_MARKER_RELATED_WRITER_SCHEMA);
 const range={id:uuid(2),type:fiscalType,prefix:fiscalType,startNumber:1,endNumber:blockEnd,isActive:true,expiryDate:expiry||''};
 const allocation={id:uuid(3),terminalId:scope.terminalId,fiscalRangeId:range.id,ncfType:fiscalType,prefix:fiscalType,reservedStart:1,reservedEnd:blockEnd,nextNumber:buffer?blockEnd+1:1,status:'ACTIVE',releasedAt:null};
 const config:any={id:'current',companyInfo:{rnc:issuer},terminals:[{id:scope.terminalId,config:{erpBinding:scope,erpTerminalId:scope.terminalId,currentDeviceId:'device',isPrimaryNode:true,governedByMaster:false,syncConfig:{mode:'MASTER'},fiscal:{providerId:'MSELLER',mode:'ECF',enabled:true,environment,credentialKey:issuer,fiscalRanges:[range],fiscalAllocations:[allocation]}}}]};
 const put=(collection:string,doc:any)=>sql.prepare('INSERT INTO documents(collection_name,doc_id,data)VALUES(?,?,?)').run(collection,doc.id,JSON.stringify(doc));
 put('config',config);put('fiscalRanges',range);put('fiscalAllocations',allocation);put('internalSequences',{id:'SERIES',documentType:'TICKET',prefix:'T-',padding:6,nextNumber:1,active:true});
 if(buffer)put('localFiscalBuffer',{id:uuid(4),type:fiscalType,prefix:fiscalType,currentNumber:1,startNumber:1,endNumber:blockEnd,expiryDate:expiry||'',terminalId:scope.terminalId,fiscalRangeId:range.id,allocationId:allocation.id});
 let fault='';const bridge={query:async(q:string,v:any[]=[])=>({values:sql.prepare(q).all(...v)}),run:async(q:string,v:any[]=[])=>{if(fault&&(q.includes(fault)||v.includes(fault)))throw Error('SYNTHETIC_DISK_FAILURE');return {changes:sql.prepare(q).run(...v)};},execute:async(q:string)=>sql.exec(q),beginTransaction:async()=>sql.exec('BEGIN IMMEDIATE'),commitTransaction:async()=>{sql.exec('COMMIT');if(fault==='COMMIT_ACK_LOST')throw Error('LOST_COMMIT_ACK');},rollbackTransaction:async()=>sql.exec('ROLLBACK'),isTransactionActive:async()=>({result:sql.isTransaction})};
 const adapter=new CapacitorSQLiteAdapter();Object.assign(adapter,{db:bridge,isReady:true});const store=adapter.fiscalWorkflowStore;
 const local=await offlineFiscalAuthorityFromConfig(config,credentials,'device'),now=Date.now();
 const unsigned:any={contractVersion:2,authorizationKind:'OFFLINE_FISCAL_ALLOCATION_V2',authorizationId:uuid(5),scope,issuerRnc:issuer,provider:'MSELLER',environment,issuedAt:new Date(now-1000).toISOString(),bindingFingerprint:'a'.repeat(64),allocations:[{allocationId:allocation.id,fiscalRangeId:range.id,ncfType:fiscalType,prefix:fiscalType,padding:10,start:1,end:blockEnd,rangeStart:1,rangeEnd:blockEnd,expiryDate:expiry}]};
 const grant:OfflineFiscalAllocation={...unsigned,authorityHash:await allocationHash(unsigned)};if(download)await store.saveAllocation!(grant,local,new Date(now).toISOString());
 const client=()=>createFiscalWorkflowV2Client({store:()=>store,readOfflineAuthority:()=>offlineFiscalAuthorityFromConfig(config,credentials,'device'),readAuth:()=>{throw Error('EXPIRED_TRANSPORT');},fetchImpl:async()=>{throw Error('NO_NETWORK_ALLOWED');}} as any);
 const count=(table:string)=>Number(sql.prepare('SELECT count(*) n FROM '+table).get()!.n);
 return {sql,bridge,adapter,store,local,grant,client,count,setFault:(value:string)=>{fault=value;},put,range,allocation,config};
}
const identity=(account:string)=>JSON.stringify({items:[{id:'item',cartId:'line',quantity:1,price:555}],customerId:null,fiscalType:'E32',account});
async function input(f:Pick<Awaited<ReturnType<typeof fixture>>,'sql'|'store'>,c:any){
 const series=JSON.parse(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='internalSequences'").get()!.data)),counterRow=f.sql.prepare("SELECT data FROM documents WHERE collection_name='globalSequenceCounter'").get(),counter=counterRow?JSON.parse(String(counterRow.data)):undefined,numbers=planFinancialNumbers({seriesId:'SERIES',documentType:'TICKET',global:true},series,counter);
 const tx:any={seriesId:'SERIES',displayId:numbers.result.displayId,globalSequence:numbers.result.globalSequence,seriesNumber:numbers.result.seriesNumber,...(c.fiscalSaleContext?{serviceTaxPolicySnapshot:{serviceType:'DINE_IN',source:'TERMINAL',legalTip:{enabled:true,percentage:10}},fiscalSaleContext:c.fiscalSaleContext,restaurantOrderId:c.fiscalSaleContext.accountId,restaurantTableId:c.fiscalSaleContext.tableId}:{}),id:c.transactionId,fiscalWorkflowCheckoutId:c.checkoutId,fiscalAllocationAuthorizationId:c.allocation.authorizationId,date:c.offlineSaleDate,terminalId:scope.terminalId,ncf:c.allocation.ncf,ncfType:'E32',fiscalIssuance:c.allocationIssuance,fiscalEnvironment:0,fiscalProvider:'MSELLER',fiscalMode:'ECF',documentType:'TICKET',total:c.fiscalSaleContext?710.4:654.9,netAmount:555,taxAmount:99.9,serviceChargeAmount:c.fiscalSaleContext?55.5:0,items:[{id:'item',cartId:'line',quantity:1,price:555}],payments:[{id:'payment-'+c.checkoutId,method:'CASH',amount:c.fiscalSaleContext?710.4:654.9}]};
 const birth:any={schemaVersion:3,authorizationKind:'OFFLINE_FISCAL_ALLOCATION_V2',authorizationId:c.allocation.authorizationId,authorityHash:c.allocation.authorityHash,transactionId:c.transactionId,checkoutId:c.checkoutId};
 return {documents:[{collectionName:'internalSequences',document:numbers.series,expectedDocument:JSON.stringify(series)},{collectionName:'globalSequenceCounter',document:numbers.counter,...(counter?{expectedDocument:JSON.stringify(counter)}:{requireAbsent:true})},{collectionName:'transactions',document:tx,requireAbsent:true},{collectionName:'transactionHistory',document:tx,requireAbsent:true},...(c.fiscalSaleContext?[{collectionName:'v3TicketSettlements',document:{id:c.fiscalSaleContext.accountId,transactionId:tx.id},requireAbsent:true,v3ExpectedRetainedDocument:{collection:'parkedTickets',id:c.fiscalSaleContext.accountId,expected:String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='parkedTickets' AND doc_id=?").get(c.fiscalSaleContext.accountId)!.data)}}]:[])],outboxEvent:{eventId:uuid(10+Number(c.allocation.sequence)),eventType:'SALE_POSTED',aggregateType:'TRANSACTION',aggregateId:tx.id,schemaVersion:1,createdAt:tx.date,payload:{transaction:tx,fiscalWorkflowBirth:birth}},fiscalWorkflowCommits:[{checkoutId:c.checkoutId,transactionId:tx.id,birth}],fiscalAllocationPreconditions:await f.store.allocationCommitPreconditions!(c)};
}
test('an authenticated refresh corrects a stale forward offset without rewriting an issued sale', async t => {
 const at=Date.now();
 let localNow=at;
 t.mock.method(Date,'now',()=>localNow);
 const f=await fixture({download:false});
 try{
  const staleOffset=13*60*60_000+30*60_000;
  await assert.rejects(f.store.saveAllocation(f.grant,f.local,new Date(at+86400000).toISOString()),/CLOCK_INVALID/);
  assert.equal(f.count('pos_offline_fiscal_allocations_v2'),0);
  // Upgrade a legacy immutable grant with a previously recalibrated reference.
  f.sql.prepare(`INSERT INTO pos_offline_fiscal_allocations_v2
   (authorization_id,scope_key,authority_json,binding_hash,server_offset_ms,max_local_ms)
   VALUES(?,?,?,?,?,?)`).run(f.grant.authorizationId,fiscalWorkflowScopeKey(scope),JSON.stringify(f.grant),f.local.bindingHash,staleOffset,at);
  await assert.rejects(f.client().reserveOfflineCheckout(identity('original'),'original'),/CLOCK_INVALID/);
  f.sql.prepare('INSERT INTO pos_offline_fiscal_clock_refresh_v2 VALUES(?,?,?)').run(f.grant.authorizationId,at,135);
  const client=f.client();
  const original=await client.reserveOfflineCheckout(identity('original'),'original');
  await client.recordPayment(original,'payment-'+original.checkoutId);
  await f.adapter.commitFinancialTransaction(await input(f,original) as any);
  await f.store.acknowledgeCheckout(original.checkoutId);
  const outbox=()=>f.sql.prepare('SELECT event_id,payload_json FROM sync_outbox_v2').all();
  const evidence=outbox();
  assert.equal(original.offlineSaleDate,new Date(at+135).toISOString());

  localNow+=10_000;
  await assert.rejects(f.store.saveAllocation(f.grant,f.local,new Date(localNow+86400000).toISOString()),/CLOCK_INVALID/);
  assert.equal(f.count('pos_offline_fiscal_clock_refresh_v2'),1);
  const serverNow=localNow-45;
  await f.store.saveAllocation(f.grant,f.local,new Date(serverNow).toISOString());
  assert.equal(f.sql.prepare('SELECT server_offset_ms FROM pos_offline_fiscal_allocations_v2').get()!.server_offset_ms,
   staleOffset);

  localNow-=1;
  await assert.rejects(client.reserveOfflineCheckout(identity('next'),'next'),/CLOCK_ROLLBACK/);
  localNow+=1;
  const next=await client.reserveOfflineCheckout(identity('next'),'next');
  assert.equal(next.offlineSaleDate,new Date(serverNow).toISOString());
  assert.equal(next.allocation!.sequence,original.allocation!.sequence+1);
  assert.deepEqual(outbox(),evidence);
 }finally{f.sql.close();}
});

function seedRetainedE32Receipt(f:Awaited<ReturnType<typeof fixture>>,number:number,overrides:Record<string,unknown>={}){
 const ncf='E32'+String(number).padStart(10,'0');
 f.sql.exec('INSERT INTO article_format_wire_write_scope VALUES(1)');
 try{
  f.put('nativeFiscalReservations',{id:JSON.stringify(['DOMINICAN_ECF_V1',f.grant.issuerRnc,ncf]),
   transactionId:uuid(146),issuerRnc:f.grant.issuerRnc,identityStatus:'PROVEN_ISSUER_RNC',ncf,number,prefix:'E32',tenantId:scope.tenantId,
   companyId:scope.companyId,terminalId:scope.terminalId,allocationId:f.allocation.id,fiscalRangeId:f.range.id,...overrides});
 }finally{f.sql.exec('DELETE FROM article_format_wire_write_scope');}
}

async function fixtureWithLaggingE32(){
 const f=await fixture({blockEnd:25000});
 f.sql.exec("UPDATE documents SET data=json_set(data,'$.nextNumber',146) WHERE collection_name='fiscalAllocations'");
 f.sql.exec("UPDATE documents SET data=json_set(data,'$.currentNumber',147) WHERE collection_name='localFiscalBuffer'");
 return f;
}

test('retained E32 cursor proves next NCF despite a lagging allocation snapshot without writes or reuse',async()=>{
 const f=await fixtureWithLaggingE32();
 try{
  seedRetainedE32Receipt(f,146);
  const readOnlyBridge={...f.bridge,run:async()=>{throw new Error('UNEXPECTED_AVAILABILITY_WRITE');}};
  for(let attempt=0;attempt<2;attempt++){
   const plan=await readAllocationSelection(readOnlyBridge,f.grant,'E32',Date.now());
   assert.equal(plan.selection.ncf,'E320000000147');
   assert.equal(plan.reservedAllocation.nextNumber,25001);
   assert.equal(plan.nextBuffer.currentNumber,148);
   assert.equal(plan.remaining,24854);
   assert.equal(JSON.parse(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='fiscalAllocations'").get()!.data)).nextNumber,146);
  }
  assert.deepEqual(await f.client().checkoutFiscalStatus('E32'),{remaining:24854,total:25000});
  const originalReceipt=f.sql.prepare("SELECT data FROM documents WHERE collection_name='nativeFiscalReservations'").get();
  const checkout=await f.client().reserveOfflineCheckout(identity('new-sale'),'new-sale');
  assert.equal(checkout.allocation!.ncf,'E320000000147');
  assert.deepEqual(checkout.paymentIds,[]);
  assert.equal(f.count('sync_outbox_v2'),0);
  assert.deepEqual(f.sql.prepare("SELECT data FROM documents WHERE collection_name='nativeFiscalReservations'").get(),originalReceipt);
 }finally{f.sql.close();}
});

test('retained E32 recovery rejects missing proof, foreign predecessor, changed buffer and cursor below issued floor',async()=>{
 const f=await fixtureWithLaggingE32();
 try{
  await assert.rejects(f.client().checkoutFiscalStatus('E32'),/POS_FORMAT_FISCAL_ALLOCATION_REQUIRED/);
  seedRetainedE32Receipt(f,146,{terminalId:uuid(999)});
  await assert.rejects(f.client().checkoutFiscalStatus('E32'),/POS_FORMAT_FISCAL_ALLOCATION_REQUIRED/);
  assert.equal(f.count('pos_fiscal_pending_numbers_v2'),0);
 }finally{f.sql.close();}

 const changed=await fixtureWithLaggingE32();
 try{
  seedRetainedE32Receipt(changed,146);
  changed.sql.exec("UPDATE documents SET data=json_set(data,'$.expiryDate','2030-12-31') WHERE collection_name='localFiscalBuffer'");
  await assert.rejects(changed.client().checkoutFiscalStatus('E32'),/POS_FORMAT_FISCAL_ALLOCATION_REQUIRED/);
  changed.sql.exec("UPDATE documents SET data=json_set(data,'$.expiryDate','') WHERE collection_name='localFiscalBuffer'");
  seedRetainedE32Receipt(changed,147);
  await assert.rejects(changed.client().checkoutFiscalStatus('E32'),/POS_FORMAT_FISCAL_ALLOCATION_REQUIRED/);
  assert.equal(changed.count('sync_outbox_v2'),0);
 }finally{changed.sql.close();}
});

test('retained E32 marker restores only in the atomic commit and a retry keeps the original and new receipts',async()=>{
 const f=await fixtureWithLaggingE32();
 try{
  seedRetainedE32Receipt(f,146);
  const readReceipt=(ncf:string)=>f.sql.prepare("SELECT data FROM documents WHERE collection_name='nativeFiscalReservations' AND json_extract(data,'$.ncf')=?").get(ncf);
  const marker=()=>JSON.parse(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='fiscalAllocations'").get()!.data)).nextNumber;
  const original=readReceipt('E320000000146');
  const checkout=await f.client().reserveOfflineCheckout(identity('new-sale'),'new-sale');
  await f.client().recordPayment(checkout,'payment-'+checkout.checkoutId);
  const commit=await input(f,checkout);
  f.setFault('UPDATE documents SET data=');
  await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),/SYNTHETIC_DISK_FAILURE/);
  f.setFault('');
  assert.equal(marker(),146);
  assert.equal(f.count('sync_outbox_v2'),0);
  assert.equal(readReceipt('E320000000147'),undefined);
  assert.deepEqual(readReceipt('E320000000146'),original);

  await f.adapter.commitFinancialTransaction(commit as any);
  assert.equal(marker(),25001);
  assert.equal(f.count('sync_outbox_v2'),1);
  assert.ok(readReceipt('E320000000147'));
  assert.deepEqual(readReceipt('E320000000146'),original);
  await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),/OFFLINE_FISCAL_COMMIT_AUTHORITY_CHANGED/);
  assert.equal(f.count('sync_outbox_v2'),1);
 }finally{f.sql.close();}
});

test('retained E32 availability still rejects a historical alias of the next NCF',async()=>{
 const f=await fixtureWithLaggingE32();
 try{
  seedRetainedE32Receipt(f,146);
  f.put('transactionHistory',{id:'historical-collision',ncf:'E3200000147'});
  await assert.rejects(f.client().checkoutFiscalStatus('E32'),/NATIVE_FISCAL_HISTORICAL_COLLISION/);
  await assert.rejects(f.client().reserveOfflineCheckout(identity('new-sale'),'new-sale'),/NATIVE_FISCAL_HISTORICAL_COLLISION/);
  assert.equal(f.count('pos_fiscal_pending_numbers_v2'),0);
 }finally{f.sql.close();}
});

test('retained E32 marker blocks an older active allocation owner before prepare or first payment',async()=>{
 for(const beforePrepare of [true,false]){
  const f=await fixtureWithLaggingE32();
  try{
   seedRetainedE32Receipt(f,146);
   const checkout=beforePrepare?null:await f.client().reserveOfflineCheckout(identity('new-sale'),'new-sale');
   const oldScope={...scope,deviceId:'retired-device'},olderGrantId=uuid(990);
   f.sql.prepare(`INSERT INTO pos_offline_fiscal_allocations_v2
    (authorization_id,scope_key,authority_json,binding_hash,server_offset_ms,max_local_ms,revoked)
    VALUES(?,?,?,?,0,0,1)`).run(olderGrantId,JSON.stringify(oldScope),JSON.stringify({...f.grant,authorizationId:olderGrantId,scope:oldScope}),f.local.bindingHash);
   f.sql.prepare(`INSERT INTO pos_fiscal_pending_numbers_v2
    (checkout_id,transaction_id,authorization_id,issuer_rnc,environment,buffer_id,allocation_id,ncf,sequence,state)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(uuid(991),uuid(992),olderGrantId,f.grant.issuerRnc,f.grant.environment,uuid(4),f.allocation.id,'E320000000148',148,'PREPARED');

   if(checkout){
    await assert.rejects(f.client().recordPayment(checkout,'test-payment'),/OFFLINE_FISCAL_NUMBER_OWNER_CONFLICT/);
    const retained=await f.store.readCheckout(checkout.checkoutId);
    assert.equal(retained!.phase,'PREPARED');
    assert.deepEqual(retained!.paymentIds,[]);
   }else{
    await assert.rejects(f.client().reserveOfflineCheckout(identity('new-sale'),'new-sale'),/OFFLINE_FISCAL_NUMBER_OWNER_CONFLICT/);
    assert.equal(f.count('pos_fiscal_pending_numbers_v2'),1);
   }
   assert.equal(f.count('sync_outbox_v2'),0);
  }finally{f.sql.close();}
 }
});

test('full reserve availability reads config once and still checks each fiscal range', async () => {
 const f = await fixture({ download: false });
 try {
  const range = { ...f.range, id: uuid(70), type: 'E34', prefix: 'E34' };
  const allocation = { ...f.allocation, id: uuid(71), fiscalRangeId: range.id, ncfType: 'E34', prefix: 'E34', nextNumber: 1 };
  f.put('fiscalRanges', range);
  f.put('fiscalAllocations', allocation);
  f.config.terminals[0].config.fiscal.fiscalRanges.push(range);
  f.config.terminals[0].config.fiscal.fiscalAllocations.push(allocation);
  f.sql.prepare("UPDATE documents SET data=? WHERE collection_name='config'").run(JSON.stringify(f.config));
  const { authorityHash: _hash, ...original } = f.grant;
  const unsigned = { ...original, allocations: [...original.allocations, {
   ...original.allocations[0], ncfType: 'E34', prefix: 'E34', allocationId: allocation.id, fiscalRangeId: range.id,
  }] };
  const local = await offlineFiscalAuthorityFromConfig(f.config, credentials, 'device');
  await f.store.saveAllocation!({ ...unsigned, authorityHash: await allocationHash(unsigned) }, local, new Date().toISOString());
  const configReads: unknown[][] = [];
  const bridge = {
   ...f.bridge,
   query: (sql: string, params: any[] = []) => {
    if (params[0] === 'config' && params[1] === 'current') configReads.push(params);
    return f.bridge.query(sql, params);
   },
  };
  const read = (type?: string) => allocationAvailability(bridge, local, type);
  assert.deepEqual((await read())?.remaining, { E32: 3, E34: 3 });
  assert.equal(configReads.length, 1);
  assert.deepEqual((await read('E34'))?.remaining, { E34: 3 });
  assert.equal(configReads.length, 2);
  f.sql.prepare("UPDATE documents SET data=json_set(data,'$.isActive',json('false')) WHERE collection_name='fiscalRanges' AND doc_id=?").run(range.id);
  await assert.rejects(read(), /OFFLINE_FISCAL_AUTHORITY_REVOKED/);
  assert.equal(f.count('pos_fiscal_pending_numbers_v2'), 0);
  assert.equal(f.count('sync_outbox_v2'), 0);
 } finally { f.sql.close(); }
});

test('allocation uses one query for the range and buffer and one for the exact commit preconditions', async () => {
 for (const buffer of [true, false]) {
  const f = await fixture({ buffer });
  try {
   const checkout = await f.client().reserveOfflineCheckout(identity('batched'), 'batched');
   const queries: string[] = [];
   const bridge = {
    ...f.bridge,
    query: (sql: string, params?: any[]) => { queries.push(sql); return f.bridge.query(sql, params); },
   };
   const snapshots = await allocationCommitPreconditions(bridge, checkout);
   const ids = [
    ['config', 'current'],
    ['fiscalAllocations', f.allocation.id],
    ['fiscalRanges', f.range.id],
    ['localFiscalBuffer', checkout.allocation.bufferId],
   ];
   const read = f.sql.prepare('SELECT data FROM documents WHERE collection_name=? AND doc_id=?');
   assert.deepEqual(snapshots.map(({ collection, id, expected }) => ({ collection, id, expected })),
    ids.map(([collection, id]) => ({ collection, id, expected: read.get(collection, id)?.data ?? null })));
   assert.equal(snapshots[3].expected === null, !buffer);
   assert.equal(queries.filter(sql => /fiscalAllocations|fiscalRanges|localFiscalBuffer/.test(sql)).length, 1);
   assert.equal(queries.filter(sql => /\(collection_name=\? AND doc_id=\?\) OR/.test(sql)).length, 1);
   assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM documents WHERE collection_name='nativeFiscalReservations'").get()?.count, 0);
   assert.equal(f.count('sync_outbox_v2'), 0);
  } finally { f.sql.close(); }
 }
});

for(const buffer of [true,false])test(`day1/day8/day30 with expired bearer uses exactly3 assignedNCF, fourth stops before payment; initialbuffer=${buffer}`,async()=>{
 const f=await fixture({buffer}),realNow=Date.now,base=realNow();try{
  for(const [index,day] of [1,8,30].entries()){Date.now=()=>base+day*86400000;const c=await f.client().reserveOfflineCheckout(identity('a'+index),'operation-'+index);assert.equal(c.permit,null);assert.equal(c.allocation!.sequence,index+1);
   assert.equal(f.count('pos_fiscal_permits_v2'),0);assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name='nativeFiscalReservations'").get()!.n,index);
   await f.client().recordPayment(c,'payment-'+c.checkoutId);await f.adapter.commitFinancialTransaction(await input(f,c) as any);await f.store.acknowledgeCheckout(c.checkoutId);
  }
  await assert.rejects(f.client().reserveOfflineCheckout(identity('fourth'),'op-fourth'),/RANGE_EXHAUSTED/);assert.equal(f.count('sync_outbox_v2'),3);assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name='nativeFiscalReservations'").get()!.n,3);
 }finally{Date.now=realNow;f.sql.close();}
});
test('PREPARED is only a durable pendingclaim; every native receipt/buffer writer is fenced, restart retains owner',async()=>{const f=await fixture();try{
 const c=await f.client().reserveOfflineCheckout(identity('a'),'op');assert.equal(f.count('sync_outbox_v2'),0);assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name='nativeFiscalReservations'").get()!.n,0);
 assert.throws(()=>f.sql.prepare("UPDATE documents SET data=json_set(data,'$.currentNumber',2) WHERE collection_name='localFiscalBuffer'").run(),/NUMBER_RESERVED/);
 assert.throws(()=>f.sql.prepare("DELETE FROM documents WHERE collection_name='localFiscalBuffer'").run(),/NUMBER_RESERVED/);
 f.sql.prepare('INSERT INTO article_format_wire_write_scope VALUES(1)').run();assert.throws(()=>f.put('nativeFiscalReservations',{id:'competing',issuerRnc:'101010101',ncf:c.allocation!.ncf}),/NUMBER_RESERVED/);assert.throws(()=>f.put('nativeFiscalReservations',{id:'alias',issuerRnc:'101010101',ncf:' e321 '}),/NUMBER_RESERVED/);f.sql.prepare('DELETE FROM article_format_wire_write_scope').run();
 const reopened=new NativeFiscalWorkflowV2Store(()=>f.bridge,work=>work());assert.equal((await reopened.readCheckout(c.checkoutId))!.transactionId,c.transactionId);
 const next=await f.client().reserveOfflineCheckout(identity('edited'),'edit-operation');assert.equal(next.allocation!.ncf,c.allocation!.ncf);assert.notEqual(next.transactionId,c.transactionId);assert.equal(f.sql.prepare("SELECT state FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?").get(c.checkoutId)!.state,'ABANDONED');
 }finally{f.sql.close();}});
for(const fault of ['nativeFiscalReservations',"UPDATE documents SET data=",'INSERT INTO sync_outbox_v2'])test(`atomic rollback after ${fault} preserves pendingidentity and all unissued numbers`,async()=>{const f=await fixture();try{
 const c=await f.client().reserveOfflineCheckout(identity('a'),'op');await f.client().recordPayment(c,'payment-'+c.checkoutId);const commit=await input(f,c);f.setFault(fault);await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),/SYNTHETIC/);f.setFault('');
 assert.equal(f.count('sync_outbox_v2'),0);assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name='nativeFiscalReservations'").get()!.n,0);assert.equal(f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2').get()!.state,'EFFECT_POSSIBLE');
 await f.adapter.commitFinancialTransaction(commit as any);assert.equal(f.count('sync_outbox_v2'),1);assert.equal((await f.store.readCheckout(c.checkoutId))!.phase,'COMMITTED');
 }finally{f.sql.close();}});
test('authority digest, identity, real expiry and clock rollback reject before any new payment',async()=>{const f=await fixture();try{
 await assert.rejects(validateOfflineFiscalAllocation({...f.grant,issuerRnc:'999999999'},f.local),/ALLOCATION_INVALID/);
 const realNow=Date.now;Date.now=()=>realNow()-10000;try{await assert.rejects(f.client().reserveOfflineCheckout(identity('a'),'op'),/CLOCK_ROLLBACK/);}finally{Date.now=realNow;}
 assert.equal(f.count('pos_fiscal_pending_numbers_v2'),0);
 }finally{f.sql.close();}});

test('COMMIT acknowledgement loss recovers original receipt and exact numbering after authority withdrawal without another cash effect',async()=>{const f=await fixture();try{
 const c=await f.client().reserveOfflineCheckout(identity('a'),'op');await f.client().recordPayment(c,'payment-'+c.checkoutId);const commit=await input(f,c);f.setFault('COMMIT_ACK_LOST');await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),/NATIVE_FINANCIAL_COMMIT_UNCERTAIN/);f.setFault('');
 f.sql.prepare('UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1').run();const reopened=new NativeFiscalWorkflowV2Store(()=>f.bridge,work=>work()),completed=await reopened.readCheckout(c.checkoutId);assert.equal(completed!.phase,'COMMITTED');assert.equal(completed!.allocation!.ncf,c.allocation!.ncf);assert.equal(f.count('sync_outbox_v2'),1);assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name='nativeFiscalReservations'").get()!.n,1);
 }finally{f.sql.close();}});
test('real fiscal expiry uses Dominican day; PREPARED cannot take first payment after expiry, prior paid intent can recover',async()=>{
 const day='2026-10-23',at=Date.parse('2026-10-24T03:59:00Z'),realNow=Date.now;Date.now=()=>at;const f=await fixture({expiry:day});try{
 const c=await f.client().reserveOfflineCheckout(identity('a'),'op');Date.now=()=>at+120000;await assert.rejects(f.client().recordPayment(c,'payment-'+c.checkoutId),/RANGE_EXPIRED/);
 Date.now=()=>at+1000;await f.client().recordPayment(c,'payment-'+c.checkoutId);Date.now=()=>at+120000;const resumed=await f.client().reserveOfflineCheckout(identity('a'),'op');assert.equal(resumed.transactionId,c.transactionId);await f.adapter.commitFinancialTransaction(await input(f,resumed) as any);assert.equal(f.count('sync_outbox_v2'),1);
 }finally{Date.now=realNow;f.sql.close();}
});

test('full retained mesa CASH+10% native transaction settles once, counters and birth remain together',async()=>{const f=await fixture();try{
 const account={id:'account',tableId:'mesa-6',items:[{id:'item',cartId:'line',quantity:1,price:555}],total:710.4};f.put('parkedTickets',account);
 const context={schemaVersion:1 as const,kind:'TABLE_ACCOUNT' as const,accountId:account.id,tableId:account.tableId,sourceSha256:await tableFiscalSourceDigest(JSON.stringify(account))};
 const c=await f.client().reserveOfflineCheckout(JSON.stringify({...JSON.parse(identity('account')),fiscalSaleContext:context}),'op',context);await f.client().recordPayment(c,'payment-'+c.checkoutId);const commit=await input(f,c);await f.adapter.commitFinancialTransaction(commit as any);
 const source=JSON.parse(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='transactionHistory'").get()!.data));assert.deepEqual([source.netAmount,source.taxAmount,source.serviceChargeAmount,source.total],[555,99.9,55.5,710.4]);assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name='v3TicketSettlements'").get()!.n,1);await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),{message:'OFFLINE_FISCAL_COMMIT_AUTHORITY_CHANGED'});assert.equal(f.count('sync_outbox_v2'),1);
 }finally{f.sql.close();}});
test('REPLACE/alias/buffer and authority withdrawal retain immutable pending owner; receipt lookup uses activeNCF index',async()=>{const f=await fixture();try{
 await f.client().reserveOfflineCheckout(identity('a'),'op');
 const replace=f.sql.prepare('INSERT OR REPLACE INTO documents(collection_name,doc_id,data)VALUES(?,?,?)');
 assert.throws(()=>replace.run('localFiscalBuffer',uuid(4),JSON.stringify({id:uuid(4),allocationId:'foreign',currentNumber:2})),/NUMBER_RESERVED/);
 assert.throws(()=>replace.run('fiscalAllocations',f.allocation.id,JSON.stringify({...f.allocation,nextNumber:999})),/NUMBER_RESERVED/);
 replace.run('config','current',JSON.stringify({...f.config,companyInfo:{rnc:'999999999'}}));assert.equal(f.sql.prepare('SELECT revoked FROM pos_offline_fiscal_allocations_v2').get()!.revoked,1);
 f.sql.prepare("DELETE FROM documents WHERE collection_name='fiscalAllocations'").run();
 f.sql.prepare("DELETE FROM documents WHERE collection_name='fiscalRanges'").run();
 f.sql.prepare("DELETE FROM documents WHERE collection_name='config'").run();assert.equal(f.count('pos_fiscal_authority_withdrawals_v2'),3);assert.equal(f.count('pos_fiscal_pending_numbers_v2'),1);
 const plan=f.sql.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM pos_fiscal_pending_numbers_v2 p JOIN pos_offline_fiscal_allocations_v2 a ON a.authorization_id=p.authorization_id WHERE p.state IN('PREPARED','EFFECT_POSSIBLE') AND p.ncf=? AND json_extract(a.authority_json,'$.issuerRnc')=?").all('E320000000001','101010101');assert.match(JSON.stringify(plan),/pos_fiscal_pending_active_ncf_v2/);
 }finally{f.sql.close();}});

test('compact preparation saves one immutable authority, completes issuance operation, and never requests V1 pages',async()=>{const f=await fixture({download:false});try{
 const paths:string[]=[],operations:string[]=[];const client=createFiscalWorkflowV2Client({store:()=>f.store,readOfflineAuthority:async()=>f.local,readAuth:()=>({base:'https://synthetic.invalid/api/sync',headers:{},descriptor:scope,assertCurrent:()=>{}}),fetchImpl:async(url:any,init:any)=>{paths.push(String(url));operations.push(JSON.parse(init.body).operationId);return {ok:true,json:async()=>({schemaVersion:2,capability:'OFFLINE_FISCAL_ALLOCATION_V2',authorization:f.grant,serverTime:new Date().toISOString()})};}} as any);
 await client.prepareOfflineAuthority();await client.prepareOfflineAuthority();assert.equal(paths.length,2);assert.ok(paths.every(path=>path.endsWith('/offline-allocation/authority')));assert.notEqual(operations[0],operations[1]);assert.equal(f.count('pos_fiscal_permits_v2'),0);assert.equal(f.count('pos_offline_fiscal_allocations_v2'),1);assert.equal((await client.offlineReadiness()).reason,'READY_ALLOCATION');
 }finally{f.sql.close();}});
test('old ERP or V2 OFF keeps the real V1 fallback and reports disabled preparation instead of inventing an expiry',async()=>{const f=await fixture({download:false});try{
 const paths:string[]=[];const client=createFiscalWorkflowV2Client({store:()=>f.store,readOfflineAuthority:async()=>f.local,readAuth:()=>({base:'https://synthetic.invalid/api/sync',headers:{},descriptor:scope,assertCurrent:()=>{}}),fetchImpl:async(url:any)=>{paths.push(String(url));return {ok:false,json:async()=>({code:String(url).includes('offline-allocation')?'FISCAL_ALLOCATION_DISABLED':'FISCAL_OFFLINE_DISABLED'})};}} as any);
 await assert.rejects(client.prepareOfflineAuthority(),/FISCAL_OFFLINE_DISABLED/);assert.equal(paths.length,2);assert.equal((await client.offlineReadiness()).reason,'PREPARATION_DISABLED');assert.equal((await client.offlineReadiness()).code,'FISCAL_OFFLINE_DISABLED');assert.equal(f.count('pos_fiscal_permits_v2'),0);assert.equal(f.count('pos_offline_fiscal_allocations_v2'),0);
 }finally{f.sql.close();}});

test('diagnostics explain why a V2 allocation with a possible payment cannot be released as a permit', async () => {
 const f = await fixture();
 try {
  const checkout = await f.client().reserveOfflineCheckout(identity('release-diagnostics'), uuid(90));
  await f.client().recordPayment(checkout, 'original-payment');
  assert.equal(checkout.permit, null);
  const pendingNumber = f.sql.prepare('SELECT * FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?');
  const originalClaim = pendingNumber.get(checkout.checkoutId);
  assert.equal(originalClaim!.state, 'EFFECT_POSSIBLE');

  const client = createFiscalWorkflowV2Client({
   store: () => f.store,
   readOfflineAuthority: async () => f.local,
   readAuth: () => ({ base: 'https://synthetic.invalid/api/sync', headers: {}, descriptor: scope, assertCurrent() {} }),
   fetchImpl: async () => { throw Error('NO_NETWORK_ALLOWED'); },
  } as any);
  assert.equal((await client.diagnostics()).attemptAuthority, 'V2_ALLOCATION');
  const outcome = await client.releasePendingAttempt('Fixture supervisor');
  assert.equal(outcome.released, false);
  assert.match(outcome.note, /FISCAL_ATTEMPT_RELEASE_NOT_SAFE: MISSING_PERMIT$/);
  assert.deepEqual(await f.store.currentCheckout(checkout.scopeKey), checkout);
  assert.deepEqual(pendingNumber.get(checkout.checkoutId), originalClaim);
  assert.equal(f.count('pos_fiscal_attempt_releases_v1'), 0);
  assert.equal(f.count('sync_outbox_v2'), 0);
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM documents WHERE collection_name IN ('transactions','transactionHistory','nativeFiscalReservations')").get()!.n, 0);
 } finally { f.sql.close(); }
});

test('PREPARED allocation can retire locally with a durable audit, never consuming the e-NCF', async () => {
 const f=await fixture();try {
  const client=f.client(),first=await client.reserveOfflineCheckout(identity('prepared'),uuid(300));
  assert.equal((await client.cancelUnreconcilableAttempt()).cancelled,true);
  const audit=f.sql.prepare('SELECT reason, actor FROM pos_offline_allocation_retirements_v1').get();
  assert.equal(audit?.reason,'PREPARED_WITHOUT_EFFECTS');
  assert.equal(audit?.actor,null);
  const next=await client.reserveOfflineCheckout(identity('new cart'),uuid(300));
  assert.notEqual(next.checkoutId,first.checkoutId);
  assert.notEqual(next.operationId,first.operationId);
  assert.equal(next.allocation?.ncf,first.allocation?.ncf);
  assert.equal(f.count('sync_outbox_v2'),0);
 }finally{f.sql.close();}
});

test('interrupted direct checkout closes its exact PREPARED allocation and leaves its e-NCF for the next attempt', async t => {
 const f = await fixture(), client = f.client(), cartIdentity = identity('interrupted');
 t.after(() => f.sql.close());
 const checkout = await client.reserveOfflineCheckout(cartIdentity, uuid(301));
 const attempt = { checkout, scope, cartIdentity };
 const retire = (candidate: typeof checkout) => client.retirePendingAllocation(candidate);
 assert.equal(await retirePreparedOrdinaryFiscalAttempt({ ...attempt, cartIdentity: identity('different') }, client.localCheckoutForReceipt, retire), false);
 assert.equal(await retirePreparedOrdinaryFiscalAttempt(attempt, client.localCheckoutForReceipt, retire), true);
 assert.equal(await f.store.currentCheckout(checkout.scopeKey), null);
 assert.equal(f.count('pos_offline_allocation_retirements_v1'), 1);
 const next = await client.reserveOfflineCheckout(cartIdentity, uuid(302));
 assert.notEqual(next.checkoutId, checkout.checkoutId);
 assert.equal(next.allocation?.ncf, checkout.allocation?.ncf);
 assert.equal(f.count('sync_outbox_v2'), 0);
});

test('a payment marker arriving after the PREPARED read defeats automatic retirement', async t => {
 const f = await fixture(), client = f.client(), cartIdentity = identity('late marker');
 t.after(() => f.sql.close());
 const checkout = await client.reserveOfflineCheckout(cartIdentity, uuid(303));
 const attempt = { checkout: structuredClone(checkout), scope, cartIdentity };
 await assert.rejects(retirePreparedOrdinaryFiscalAttempt(attempt, async (readScope, checkoutId) => {
  const prepared = await client.localCheckoutForReceipt(readScope, checkoutId);
  await client.recordPayment(checkout, 'payment-' + checkout.checkoutId);
  return prepared;
 }, candidate => client.retirePendingAllocation(candidate)), /OFFLINE_FISCAL_ABANDON_NOT_SAFE/);
 const durable = await f.store.currentCheckout(checkout.scopeKey);
 assert.equal(durable?.phase, 'EFFECT_POSSIBLE');
 assert.equal(await retirePreparedOrdinaryFiscalAttempt(attempt, client.localCheckoutForReceipt, candidate => client.retirePendingAllocation(candidate)), false);
 assert.equal(f.count('pos_offline_allocation_retirements_v1'), 0);
});

test('automatic recovery after a lost reply is scoped to validated local tenders', () => {
 const source = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
 const start = source.indexOf('         const interruptedOrdinaryCheckout =');
 const end = source.indexOf('         try {', start);
 assert.ok(start > 0 && end > start);
 const evaluate = new Function('payments', 'fiscalCheckoutRef', 'allocationType', 'canReconcileOrdinaryOfflineFiscalSale', 'confirmLocalPayment',
  source.slice(start, end) + 'return interruptedOrdinaryCheckout;');
 const fiscalCheckoutRef = { current: { checkoutId: 'exact-checkout' } };
 const cash = { method: 'CASH' };
 for (const payments of [[], [{ method: 'CREDIT' }], [cash, { method: 'CREDIT' }],
  [{ method: 'CARD' }], [{ ...cash, gatewayProvider: 'fixture' }], [{ ...cash, paymentIntentId: 'fixture' }]]) {
  assert.equal(evaluate(payments, fiscalCheckoutRef, 'E32', () => true), null);
 }
 assert.equal(evaluate([cash, cash], fiscalCheckoutRef, 'E32', () => true), fiscalCheckoutRef.current);
 const manual = { method: 'CARD' };
 assert.equal(evaluate([manual], fiscalCheckoutRef, 'E32', () => true, async () => true), fiscalCheckoutRef.current);
 const confirmed = { current: {...fiscalCheckoutRef.current, localConfirmedPayments: [manual]} };
 assert.equal(evaluate([manual], confirmed, 'E32', () => true), confirmed.current);
});

test('a lost write response recovers the original direct receipt and leaves a single outbox event', async t => {
 const f = await fixture(), client = f.client(), cartIdentity = identity('lost response');
 t.after(() => f.sql.close());
 const checkout = await client.reserveOfflineCheckout(cartIdentity, uuid(304));
 const paymentId = 'payment-' + checkout.checkoutId;
 await client.recordPayment(checkout, paymentId);
 const attempt = { checkout, scope, cartIdentity };
 const readReceipt = async (id: string) => f.adapter.getDocument('transactionHistory', id) as Promise<import('../types').Transaction | null>;
 assert.equal(await recoverCommittedOrdinaryFiscalAttempt(attempt, [paymentId], client.localCheckoutForReceipt, readReceipt), null);
 const commit = await input(f, checkout);
 f.setFault('COMMIT_ACK_LOST');
 await assert.rejects(f.adapter.commitFinancialTransaction(commit as any), /NATIVE_FINANCIAL_COMMIT_UNCERTAIN/);
 f.setFault('');
 assert.equal(await recoverCommittedOrdinaryFiscalAttempt({ ...attempt, checkout: { ...checkout, operationId: uuid(305) } },
  [paymentId], client.localCheckoutForReceipt, readReceipt), null);
 await assert.rejects(recoverCommittedOrdinaryFiscalAttempt(attempt, ['another-payment'], client.localCheckoutForReceipt, readReceipt), /RECONCILIATION/);
 const recovered = await recoverCommittedOrdinaryFiscalAttempt(attempt, [paymentId], client.localCheckoutForReceipt, readReceipt);
 assert.equal(recovered?.transaction.id, checkout.transactionId);
 assert.equal(recovered?.transaction.ncf, checkout.allocation?.ncf);
 assert.deepEqual(recovered?.transaction.payments.map(payment => payment.id), [paymentId]);
 assert.ok(recovered);
 await client.acknowledge(recovered.checkout);
 assert.equal((await f.store.currentCheckout(checkout.scopeKey))?.phase, 'ACKNOWLEDGED');
 assert.equal(f.count('sync_outbox_v2'), 1);
 assert.equal((await client.reserveOfflineCheckout(identity('next sale'), uuid(306))).allocation?.sequence, checkout.allocation!.sequence + 1);
});

test('local cash and manual card survive a cut on either side of the same SQLite sale commit',async t=>{
 const f=await fixture(),client=f.client(),cart=identity('local tenders');
 t.after(()=>f.sql.close());
 const checkout=await client.reserveOfflineCheckout(cart,uuid(410));
 const timestamp=new Date().toISOString();
 const payments=[
  {id:uuid(411)+':payment:0',method:'CASH' as const,methodId:'CASH',amount:400,timestamp,currencyCode:'DOP',exchangeRate:1},
  {id:uuid(411)+':payment:1',method:'CARD' as const,methodId:'CARD',amount:254.9,timestamp,currencyCode:'DOP',exchangeRate:1},
 ];
 const ncf=checkout.allocation!.ncf;
 assert.equal(await client.localCheckoutForReceipt(scope,checkout.checkoutId).then(attempt=>attempt?.phase),'PREPARED');
 await assert.rejects(client.recordLocalPayments(checkout,payments),/PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
 await client.prepareLocalPaymentConfirmation(checkout,payments);
 await assert.rejects(client.retirePendingAllocation(checkout),/ABANDON_NOT_SAFE/);
 await assert.rejects(f.client().reserveOfflineCheckout(identity('different cart'),uuid(415)),/CHECKOUT_RECONCILIATION_REQUIRED/);
 const staged=await f.client().localCheckoutForReceipt(scope,checkout.checkoutId);
 assert.ok(staged);
 assert.ok(sameLocalTenderSnapshot(payments,recoverableLocalTenders(staged,checkout.scopeKey,cart)!));
 f.setFault('UPDATE pos_fiscal_checkouts_v2 SET phase');
 await assert.rejects(client.recordLocalPayments(checkout,payments),/SYNTHETIC_DISK_FAILURE/);
 f.setFault('');
 const prepared=await f.store.readCheckout(checkout.checkoutId);
 assert.deepEqual(prepared?.paymentIds,[]);
 assert.equal(prepared?.localConfirmedPayments,undefined);
 assert.ok(sameLocalTenderSnapshot(payments,prepared?.localTenderDraft||[]));
 assert.equal(f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?').get(checkout.checkoutId)?.state,'PREPARED');

 await client.recordLocalPayments(checkout,payments);
 assert.equal(checkout.phase,'EFFECT_POSSIBLE');
 assert.equal(checkout.allocation?.ncf,ncf);
 assert.deepEqual(checkout.paymentIds,payments.map(payment=>payment.id));
 assert.equal(new Set([checkout.offlineSaleDate,checkout.offlineEffectAt]).size,1);
 await assert.rejects(client.retirePendingAllocation(checkout),/ABANDON_NOT_SAFE/);
 await assert.rejects(client.recordPayment(checkout,payments[0].id),/PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
 const durable=await f.client().localCheckoutForReceipt(scope,checkout.checkoutId);
 assert.ok(durable);
 const restored=recoverableLocalTenders(durable,checkout.scopeKey,cart);
 assert.ok(restored&&sameLocalTenderSnapshot(payments,restored));
 const altered=[{...restored[0],amount:399},{...restored[1],amount:255.9}];
 await assert.rejects(f.client().recordLocalPayments(durable,altered),/PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
 await f.client().recordLocalPayments(durable,restored);
 const commitFor=async(tenders:typeof restored)=>{
  const request=await input(f,durable);
  request.outboxEvent.payload.transaction.payments=tenders;
  return request;
 };
 await assert.rejects(f.adapter.commitFinancialTransaction(await commitFor(altered) as any),/PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
 f.setFault('transactionHistory');
 await assert.rejects(f.adapter.commitFinancialTransaction(await commitFor(restored) as any),/SYNTHETIC_DISK_FAILURE/);
 f.setFault('');
 assert.equal(await f.adapter.getDocument('transactions',checkout.transactionId),null);
 assert.equal(f.count('sync_outbox_v2'),0);
 assert.equal((await f.store.readCheckout(checkout.checkoutId))?.allocation?.ncf,ncf);

 f.setFault('COMMIT_ACK_LOST');
 await assert.rejects(f.adapter.commitFinancialTransaction(await commitFor(restored) as any),/NATIVE_FINANCIAL_COMMIT_UNCERTAIN/);
 f.setFault('');
 const result=await recoverCommittedOrdinaryFiscalAttempt({checkout,scope,cartIdentity:cart},checkout.paymentIds,
  f.client().localCheckoutForReceipt,async id=>f.adapter.getDocument('transactionHistory',id) as Promise<import('../types').Transaction|null>);
 assert.ok(result);
 assert.equal(result.transaction.id,checkout.transactionId);
 assert.equal(result.transaction.ncf,ncf);
 assert.ok(sameLocalTenderSnapshot(restored,result.transaction.payments));
 assert.equal(f.count('sync_outbox_v2'),1);
 assert.equal(f.sql.prepare("SELECT count(*) AS n FROM documents WHERE collection_name='transactions'").get()?.n,1);
 await f.client().acknowledge(result.checkout);
 const next=await f.client().reserveOfflineCheckout(identity('next local sale'),uuid(412));
 assert.equal(next.allocation?.sequence,checkout.allocation!.sequence+1);
});

test('local tender confirmation rejects an integrated or externally marked tender without changing the number or checkout',async t=>{
 const f=await fixture(),client=f.client(),cart=identity('denied tender');
 t.after(()=>f.sql.close());
 const checkout=await client.reserveOfflineCheckout(cart,uuid(416));
 const timestamp=new Date().toISOString();
 const local={id:uuid(417)+':payment:0',method:'CARD' as const,amount:654.9,timestamp,methodId:'integrated-card'};
 f.config.paymentMethods=[{id:local.methodId,name:'Card',type:'CARD',integration:'AZUL',integrationMode:'INTEGRATED',isEnabled:true}];
 f.sql.prepare("UPDATE documents SET data=? WHERE collection_name='config' AND doc_id='current'").run(JSON.stringify(f.config));
 await assert.rejects(client.prepareLocalPaymentConfirmation(checkout,[local]),/PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
 await assert.rejects(client.prepareLocalPaymentConfirmation(checkout,[{...local,gatewayProvider:'AZUL'}]),/PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
 const durable=await f.store.readCheckout(checkout.checkoutId);
 assert.equal(durable?.phase,'PREPARED');
 assert.equal(durable?.allocation?.ncf,checkout.allocation?.ncf);
 assert.deepEqual(durable?.paymentIds,[]);
});

test('local PREPARED retirement also abandons native dispatch and tracking preparations atomically', async () => {
 const f=await fixture(), cart=identity('pending-linked'), checkout=await f.client().reserveOfflineCheckout(cart,uuid(490));
 f.sql.prepare("INSERT INTO pos_dispatch_pool_v1(pool_id,state,binding_id,generation,policy_revision)VALUES('pool','WAREHOUSE_DISPATCH','bind',1,1)").run();
 f.sql.prepare("INSERT INTO pos_dispatch_precharge_v1(checkout_id,pool_id,transaction_id,demand_digest,source_json,phase)VALUES(?,'pool',?,'hash','{}','PREPARED')").run(checkout.checkoutId,checkout.transactionId);
 f.sql.prepare("INSERT INTO pos_tracking_operations_v1(checkout_id,transaction_id,scope_key,cart_identity)VALUES(?,?,?,?)").run(checkout.checkoutId,checkout.transactionId,checkout.scopeKey,cart);
 f.setFault('DELETE FROM pos_fiscal_checkout_current_v2');
 await assert.rejects(f.store.retireOfflineAllocation!(checkout),/SYNTHETIC_DISK_FAILURE/);
 assert.equal(f.sql.prepare('SELECT phase FROM pos_dispatch_precharge_v1').get()!.phase,'PREPARED');
 assert.equal(f.sql.prepare('SELECT state FROM pos_tracking_operations_v1').get()!.state,'ACTIVE');
 f.setFault('');
 await f.store.retireOfflineAllocation!(checkout);
 assert.equal(f.sql.prepare('SELECT phase FROM pos_dispatch_precharge_v1').get()!.phase,'ABANDONED');
 assert.equal(f.sql.prepare('SELECT state FROM pos_tracking_operations_v1').get()!.state,'RETIRED');
 assert.equal((await f.client().reserveOfflineCheckout(cart,uuid(491))).allocation?.ncf,checkout.allocation?.ncf);
});

test('local PREPARED retirement holds if a linked dispatch can already have an effect', async () => {
 const f=await fixture(),checkout=await f.client().reserveOfflineCheckout(identity('pending-dispatch-effect'),uuid(492));
 f.sql.prepare("INSERT INTO pos_dispatch_pool_v1(pool_id,state,binding_id,generation,policy_revision)VALUES('pool','WAREHOUSE_DISPATCH','bind',1,1)").run();
 f.sql.prepare("INSERT INTO pos_dispatch_precharge_v1(checkout_id,pool_id,transaction_id,demand_digest,source_json,phase,effect_digest)VALUES(?,'pool',?,'hash','{}','EFFECT_POSSIBLE','proof')").run(checkout.checkoutId,checkout.transactionId);
 await assert.rejects(f.store.retireOfflineAllocation!(checkout),/OFFLINE_FISCAL_ABANDON_NOT_SAFE/);
 assert.equal((await f.store.currentCheckout(checkout.scopeKey))?.checkoutId,checkout.checkoutId);
 assert.equal(f.count(allocationRetirementTable),0);
});

test('cash classification survives restart, and a supervised no-cash retirement rolls back on failed disk writes', async () => {
 const f=await fixture();try {
  const client=f.client(),checkout=await client.reserveOfflineCheckout(identity('manual cash'),uuid(305));
  const payment={id:`${uuid(306)}:payment:0`,method:'CASH' as const,amount:654.9,currencyCode:'DOP',exchangeRate:1,timestamp:new Date().toISOString()};
  await client.recordPayment(checkout,payment.id,{manualCashDop:true,payment});
  const reopened=new NativeFiscalWorkflowV2Store(()=>f.bridge,work=>work());
  const retained=(await reopened.currentCheckout(checkout.scopeKey))!;
  assert.deepEqual(retained.manualCashPayment,payment);
  await assert.rejects(client.recordPayment(checkout,payment.id,{manualCashDop:true,payment:{...payment,amount:1}}),/MANUAL_CASH_CHANGED/);
  await assert.rejects(client.recordPayment(checkout,payment.id),/MANUAL_CASH_CHANGED/);
  await assert.rejects(reopened.retireOfflineAllocation(retained),/ABANDON_NOT_SAFE/);
  f.setFault('DELETE FROM pos_fiscal_checkout_current_v2');
  await assert.rejects(reopened.retireOfflineAllocation(retained,'Fixture supervisor'),/SYNTHETIC/);
  f.setFault('');
  assert.equal(f.count('pos_offline_allocation_retirements_v1'),0);
  assert.deepEqual(await reopened.currentCheckout(checkout.scopeKey),retained);
  await client.retirePendingAllocation(retained,'Fixture supervisor');
  const audit=f.sql.prepare('SELECT ncf, actor, reason FROM pos_offline_allocation_retirements_v1').get();
  assert.equal(audit?.ncf,checkout.allocation?.ncf);
  assert.equal(audit?.actor,'Fixture supervisor');
  assert.equal(audit?.reason,'SUPERVISOR_CONFIRMED_UNPAID');
  assert.equal(await reopened.currentCheckout(checkout.scopeKey),null);
  assert.equal(f.count('sync_outbox_v2'),0);
  assert.throws(()=>f.sql.prepare("UPDATE pos_offline_allocation_retirements_v1 SET actor='other'").run(),/OFFLINE_FISCAL_ABANDONED/);
  await assert.rejects(reopened.markPaymentPossible(checkout.checkoutId,payment.id),/OFFLINE_FISCAL_ABANDONED/);
  await assert.rejects(consumeFiscalWorkflowBirth(f.bridge,{checkoutId:checkout.checkoutId,transactionId:checkout.transactionId,birth:null},{} as any),/OFFLINE_FISCAL_ABANDONED/);
  assert.throws(()=>f.sql.prepare(`INSERT INTO payment_intents_v2(intent_id,idempotency_key,payment_id,provider,amount,currency_code,status,created_at,updated_at)
   VALUES('late','late',?,'AZUL',100,'DOP','CREATED','now','now')`).run(`${uuid(306)}:payment:1`),/OFFLINE_FISCAL_ABANDONED/);
  assert.throws(()=>f.sql.prepare(`INSERT INTO sync_outbox_v2(event_id,event_type,aggregate_type,aggregate_id,schema_version,payload_json,created_at,updated_at)
   VALUES('late','SALE_POSTED','TRANSACTION',?,1,'{}','now','now')`).run(checkout.transactionId),/OFFLINE_FISCAL_ABANDONED/);
  const next=await client.reserveOfflineCheckout(identity('new cart'),uuid(307));
  assert.equal(next.allocation?.ncf,checkout.allocation?.ncf);
 }finally{f.sql.close();}
});

test('a legacy effect cannot gain cash classification later or be retired without evidence',async()=>{
 const f=await fixture();try{
  const client=f.client(),checkout=await client.reserveOfflineCheckout(identity('ambiguous'),uuid(310));
  const payment={id:`${uuid(311)}:payment:0`,method:'CASH' as const,amount:654.9,currencyCode:'DOP',exchangeRate:1,timestamp:new Date().toISOString()};
  await client.recordPayment(checkout,payment.id);
  await client.recordPayment(checkout,payment.id,{manualCashDop:true,payment});
  assert.equal(checkout.manualCashPayment,undefined);
  await assert.rejects(client.retirePendingAllocation(checkout,'Fixture supervisor'),/ABANDON_NOT_SAFE/);
  assert.equal(f.count('pos_offline_allocation_retirements_v1'),0);
 }finally{f.sql.close();}
});

const markerAuditTable='pos_offline_allocation_marker_attestations_v1';
const markerApproval={userId:uuid(333),pin:'0735',confirmedNoPayment:true as const};
const markerOperator={id:markerApproval.userId,name:'Operator fixture',pin:markerApproval.pin,roleId:uuid(334),syncSource:'ERP_SNAPSHOT',isActive:true};
const markerRole={id:uuid(334),name:'Supervisor fixture',permissions:['POS_CHECKOUT','SETTINGS_ACCESS'],syncSource:'ERP_SNAPSHOT',isActive:true};
const markerId=uuid(335)+':payment:0';

async function markerFixture(t:TestContext) {
 const f=await fixture();
 t.after(()=>f.sql.close());
 f.put('users',markerOperator);f.put('roles',markerRole);
 const client=f.client(),checkout=await client.reserveOfflineCheckout(identity('marker-only'),uuid(336));
 await client.recordPayment(checkout,markerId);
 return {...f,client,checkout};
}

test('local confirmation is unavailable for a cart outside the staged release policy',async t=>{
 const f=await fixture(),client=f.client();
 t.after(()=>f.sql.close());
 const cart=JSON.parse(identity('inventory presentation'));
 cart.items[0].inventoryPresentation={id:'synthetic-presentation'};
 const checkout=await client.reserveOfflineCheckout(JSON.stringify(cart),uuid(422));
 const cash={id:uuid(423)+':payment:0',method:'CASH' as const,methodId:'CASH',amount:654.9,timestamp:new Date().toISOString()};
 await assert.rejects(client.prepareLocalPaymentConfirmation(checkout,[cash]),/PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
 assert.equal((await f.store.readCheckout(checkout.checkoutId))?.localTenderDraft,undefined);
 assert.equal((await f.store.readCheckout(checkout.checkoutId))?.phase,'PREPARED');
});

test('a staged local payment survives dismissal until native supervisor attests no receipt',async t=>{
 const f=await fixture(),client=f.client(),cart=identity('staged-confirmation');
 t.after(()=>f.sql.close());
 f.put('users',markerOperator);f.put('roles',markerRole);
 const checkout=await client.reserveOfflineCheckout(cart,uuid(419));
 const payments=[{id:uuid(420)+':payment:1',method:'QR' as const,methodId:'QR',amount:654.9,timestamp:new Date().toISOString()}];
 await client.prepareLocalPaymentConfirmation(checkout,payments);
 await assert.rejects(client.retirePendingAllocation(checkout),/ABANDON_NOT_SAFE/);
 await assert.rejects(client.declineLocalPaymentConfirmation(checkout,{...markerApproval,pin:'0000'}),/ABANDON_NOT_SAFE/);
 assert.equal((await f.store.currentCheckout(checkout.scopeKey))?.checkoutId,checkout.checkoutId);
 await client.declineLocalPaymentConfirmation(checkout,markerApproval);
 assert.equal(await f.store.currentCheckout(checkout.scopeKey),null);
 assert.equal(f.sql.prepare(`SELECT reason FROM ${allocationRetirementTable} WHERE checkout_id=?`).get(checkout.checkoutId)?.reason,'SUPERVISOR_CONFIRMED_UNPAID');
 const next=await client.reserveOfflineCheckout(cart,uuid(421));
 assert.equal(next.allocation?.ncf,checkout.allocation?.ncf);
 await assert.rejects(client.prepareLocalPaymentConfirmation(next,payments),/OFFLINE_FISCAL_ABANDONED/);
});

test('staged decline accepts an unchanged historical fiscal binding after native proof',async t=>{
 const f=await fixture({download:false}),client=f.client(),cart=identity('historical binding staged confirmation');
 t.after(()=>f.sql.close());
 f.put('users',markerOperator);f.put('roles',markerRole);
 const binding='b'.repeat(64);
 assert.notEqual(binding,f.local.bindingHash);
 f.sql.prepare(`INSERT INTO pos_offline_fiscal_allocations_v2
  (authorization_id,scope_key,authority_json,binding_hash,server_offset_ms,max_local_ms,revoked)
  VALUES(?,?,?,?,0,0,0)`).run(f.grant.authorizationId,fiscalWorkflowScopeKey(scope),JSON.stringify(f.grant),binding);
 const checkout=await client.reserveOfflineCheckout(cart,uuid(425));
 const payment={id:uuid(426)+':payment:0',method:'CASH' as const,methodId:'CASH',amount:654.9,timestamp:new Date().toISOString()};
 await client.prepareLocalPaymentConfirmation(checkout,[payment]);
 await client.declineLocalPaymentConfirmation(checkout,markerApproval);
 assert.equal(await f.store.currentCheckout(checkout.scopeKey),null);
 assert.equal((await client.reserveOfflineCheckout(cart,uuid(427))).allocation?.ncf,checkout.allocation?.ncf);
});

test('marker-only Finalizar timeout is closed locally with exact authorized operator and same free number',async t=>{
 const f=await markerFixture(t);
 const pending=await input(f,f.checkout);
 pending.documents.find(row=>row.collectionName==='transactions')!.document.payments[0].id=markerId;
 f.setFault('INSERT INTO sync_outbox_v2');
 await assert.rejects(f.adapter.commitFinancialTransaction(pending as any),/SYNTHETIC_DISK_FAILURE/);
 f.setFault('');
 assert.equal(f.count('sync_outbox_v2'),0);
 assert.equal(stableCheckoutAttemptId(f.checkout.cartIdentity,()=>uuid(335)),uuid(335));
 const eventList:Array<{type:string;detail?:unknown}>=[];
 const originalWindow=Object.getOwnPropertyDescriptor(globalThis,'window');
 Object.defineProperty(globalThis,'window',{value:{dispatchEvent:(event:CustomEvent)=>eventList.push({type:event.type,detail:event.detail})},configurable:true});
 t.after(()=>{if(originalWindow)Object.defineProperty(globalThis,'window',originalWindow);else delete (globalThis as any).window;});
 const claim=()=>f.sql.prepare("SELECT state FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?").get(f.checkout.checkoutId)?.state;
 assert.equal(claim(),'EFFECT_POSSIBLE');
 const before=f.sql.prepare("SELECT doc_id,data FROM documents WHERE collection_name IN ('internalSequences','fiscalAllocations','fiscalRanges','localFiscalBuffer') ORDER BY doc_id").all();
 f.setFault('DELETE FROM pos_fiscal_checkout_current_v2');
 await assert.rejects(f.client.retirePendingAllocation(f.checkout,markerApproval),/SYNTHETIC_DISK_FAILURE/);
 assert.equal(claim(),'EFFECT_POSSIBLE');
 assert.equal(f.count(markerAuditTable),0);
 assert.equal(eventList.length,0);
 f.setFault('');
 await f.client.retirePendingAllocation(f.checkout,markerApproval);
 assert.equal(claim(),'ABANDONED');
 assert.equal(await f.store.currentCheckout(f.checkout.scopeKey),null);
 assert.deepEqual(eventList.map(event=>event.type),['offlineFiscalAttemptRetired','offlineFiscalReserveUpdated']);
 assert.deepEqual(eventList[0].detail,{scopeKey:f.checkout.scopeKey,checkoutId:f.checkout.checkoutId,operationId:f.checkout.operationId,cartIdentity:f.checkout.cartIdentity,paymentId:markerId});
 assert.deepEqual(f.sql.prepare("SELECT doc_id,data FROM documents WHERE collection_name IN ('internalSequences','fiscalAllocations','fiscalRanges','localFiscalBuffer') ORDER BY doc_id").all(),before);
 assert.equal(stableCheckoutAttemptId(f.checkout.cartIdentity,()=>uuid(337)),uuid(337));
 const audit=f.sql.prepare(`SELECT * FROM ${markerAuditTable}`).get()!;
 assert.equal(audit.payment_id,markerId);
 assert.equal(audit.supervisor_id,markerOperator.id);
 assert.equal(audit.snapshot_sha256,await cartDigest(JSON.stringify(f.checkout)));
 assert.ok(!Object.hasOwn(audit,'pin'));
 assert.throws(()=>f.sql.exec(`UPDATE ${markerAuditTable} SET supervisor_id='changed'`),/OFFLINE_FISCAL_ABANDONED/);
 await assert.rejects(f.client.retirePendingAllocation(f.checkout,markerApproval),/ABANDON_NOT_SAFE/);
 await assert.rejects(consumeFiscalWorkflowBirth(f.bridge,{checkoutId:f.checkout.checkoutId,transactionId:f.checkout.transactionId,birth:null},{} as any),/OFFLINE_FISCAL_ABANDONED/);
 const next=await f.client.reserveOfflineCheckout(f.checkout.cartIdentity,uuid(338));
 assert.equal(next.allocation?.ncf,f.checkout.allocation?.ncf);
 assert.notEqual(next.checkoutId,f.checkout.checkoutId);
 await assert.rejects(f.client.recordPayment(next,markerId),/OFFLINE_FISCAL_ABANDONED/);
 assert.deepEqual((await f.store.readCheckout(next.checkoutId))?.paymentIds,[]);
 await f.client.recordPayment(next,uuid(337)+':payment:0');
 assert.equal(f.count('sync_outbox_v2'),0);
 assert.equal(f.count('pos_offline_allocation_retirements_v1'),1);
});

test('plain E31 marker-only sale follows the same local proof as E32',async t=>{
 const f=await fixture({fiscalType:'E31'});
 t.after(()=>f.sql.close());
 f.put('users',markerOperator);f.put('roles',markerRole);
 const client=f.client(),cart=JSON.stringify({...JSON.parse(identity('e31')),fiscalType:'E31'});
 const checkout=await client.reserveOfflineCheckout(cart,uuid(341));
 await client.recordPayment(checkout,markerId);
 await client.retirePendingAllocation(checkout,markerApproval);
 assert.equal(f.count(markerAuditTable),1);
 const next=await client.reserveOfflineCheckout(cart,uuid(342));
 assert.equal(next.allocation?.ncf,checkout.allocation?.ncf);
 assert.notEqual(next.checkoutId,checkout.checkoutId);
});

test('restart reconciles stale same-cart marker namespace after native commit before the UI receives it',async t=>{
 const f=await markerFixture(t);
 assert.equal(stableCheckoutAttemptId(f.checkout.cartIdentity,()=>uuid(335)),uuid(335));
 assert.equal(stableCheckoutAttemptId('other-cart',()=>uuid(339)),uuid(339));
 await f.store.retireOfflineAllocation(f.checkout,markerApproval);
 const restarted=new NativeFiscalWorkflowV2Store(()=>f.bridge,run=>run());
 const client=createFiscalWorkflowV2Client({store:()=>restarted,fetchImpl:async()=>{assert.fail('no network')}} as any);
 const stale=stableCheckoutAttemptId(f.checkout.cartIdentity,()=>uuid(340));
 assert.equal(stale,uuid(335));
 const repaired=await client.reconcileRetiredOfflinePaymentNamespace(f.checkout.cartIdentity,stale);
 assert.notEqual(repaired,stale);
 assert.equal(await client.reconcileRetiredOfflinePaymentNamespace(f.checkout.cartIdentity,repaired),repaired);
 assert.equal(stableCheckoutAttemptId(f.checkout.cartIdentity,()=>uuid(340)),repaired);
 assert.equal(stableCheckoutAttemptId('other-cart',()=>uuid(340)),uuid(339));
});

test('restart validates a different cached namespace before replacing a retired in-memory namespace',async t=>{
 const f=await markerFixture(t);
 const cart=f.checkout.cartIdentity;
 const first=uuid(335),second=uuid(344);
 await f.store.retireOfflineAllocation(f.checkout,markerApproval);
 assert.equal(stableCheckoutAttemptId(cart,()=>second),second);
 assert.equal(await f.client.reconcileRetiredOfflinePaymentNamespace(cart,first),second);
 assert.equal(stableCheckoutAttemptId(cart,()=>uuid(345)),second);

 const next=await f.client.reserveOfflineCheckout(cart,uuid(346));
 await f.client.recordPayment(next,`${second}:payment:0`);
 await f.store.retireOfflineAllocation(next,markerApproval);
 const repaired=await f.client.reconcileRetiredOfflinePaymentNamespace(cart,first);
 assert.notEqual(repaired,first);
 assert.notEqual(repaired,second);
 assert.equal(await f.store.isRetiredOfflineMarkerPayment(`${repaired}:payment:0`),false);
 assert.equal(stableCheckoutAttemptId(cart,()=>uuid(345)),repaired);
});

test('marker-only confirmation requires an active local ERP supervisor and exact fiscal authorization',async t=>{
 const f=await markerFixture(t);
 const retire=(approval:any)=>f.client.retirePendingAllocation(f.checkout,approval);
 const update=(collection:string,id:string,value:object)=>f.sql.prepare('UPDATE documents SET data=? WHERE collection_name=? AND doc_id=?').run(JSON.stringify(value),collection,id);
 await assert.rejects(retire('Unverified actor text'),/ABANDON_NOT_SAFE/);
 await assert.rejects(retire({...markerApproval,pin:'0000'}),/ABANDON_NOT_SAFE/);
 await assert.rejects(retire({...markerApproval,confirmedNoPayment:false}),/ABANDON_NOT_SAFE/);
 update('users',markerOperator.id,{...markerOperator,syncSource:'LOCAL_SEED'});
 await assert.rejects(retire(markerApproval),/ABANDON_NOT_SAFE/);
 update('users',markerOperator.id,markerOperator);
 update('roles',markerRole.id,{...markerRole,isActive:false});
 await assert.rejects(retire(markerApproval),/ABANDON_NOT_SAFE/);
 update('roles',markerRole.id,{...markerRole,permissions:['POS_CHECKOUT']});
 await assert.rejects(retire(markerApproval),/ABANDON_NOT_SAFE/);
 update('roles',markerRole.id,{...markerRole,syncSource:'LOCAL_SEED'});
 await assert.rejects(retire(markerApproval),/ABANDON_NOT_SAFE/);
 update('roles',markerRole.id,markerRole);
 await assert.rejects(f.client.retirePendingAllocation({...f.checkout,scopeKey:'wrong-device'},markerApproval),/ABANDON_NOT_SAFE/);
 f.sql.prepare('UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE authorization_id=?').run(f.grant.authorizationId);
 await assert.rejects(retire(markerApproval),/ABANDON_NOT_SAFE/);
 assert.equal(f.count(markerAuditTable),0);
 assert.deepEqual(await f.store.currentCheckout(f.checkout.scopeKey),f.checkout);
});

test('generic marker retirement holds known or uncertain provider intents and late namespace replay',async t=>{
 const f=await markerFixture(t);
 const late=uuid(335)+':payment:1';
 const payment=f.sql.prepare(`INSERT INTO payment_intents_v2(intent_id,idempotency_key,payment_id,provider,amount,currency_code,status,created_at,updated_at)
  VALUES('provider','provider',?,'AZUL',100,'DOP',?,'now','now')`);
 for(const status of ['AUTHORIZED','UNKNOWN','AUTHORIZING','DECLINED']){
  payment.run(late,status);
  await assert.rejects(f.client.retirePendingAllocation(f.checkout,markerApproval),/ABANDON_NOT_SAFE/);
  assert.equal(f.sql.prepare("SELECT status FROM payment_intents_v2 WHERE intent_id='provider'").get()?.status,status);
  f.sql.exec("DELETE FROM payment_intents_v2 WHERE intent_id='provider'");
 }
 f.put('fiscalDispatchClaims',{id:uuid(701),proof:{ncf:f.checkout.allocation!.ncf}});
 await assert.rejects(f.client.retirePendingAllocation(f.checkout,markerApproval),/NOT_SAFE|RETIREMENT/);
 f.sql.exec("DELETE FROM documents WHERE collection_name='fiscalDispatchClaims'");
 f.sql.prepare("INSERT INTO sync_queue VALUES('pending',?)").run(JSON.stringify({paymentId:late}));
 await assert.rejects(f.client.retirePendingAllocation(f.checkout,markerApproval),/NOT_SAFE|RETIREMENT/);
 f.sql.exec("DELETE FROM sync_queue WHERE id='pending'");
 await f.client.retirePendingAllocation(f.checkout,markerApproval);
 assert.throws(()=>payment.run(late,'CREATED'),/OFFLINE_FISCAL_ABANDONED/);
 assert.throws(()=>f.put('cashMovements',{id:late}),/OFFLINE_FISCAL_ABANDONED/);
 assert.throws(()=>f.sql.prepare("INSERT INTO sync_queue VALUES('late',?)").run(JSON.stringify({paymentId:late})),/OFFLINE_FISCAL_ABANDONED/);
 const restored={id:uuid(702)};
 const recovery=async (id:string)=>{
  const original=encodeOriginal({id:restored.id,paymentId:id}),document=encodeOriginal(restored);
  const body=new TextEncoder().encode(encodeOriginal({version:1,collection:'transactions',document,original}));
  return [{collectionName:'transactions',document:restored,recoveryOriginal:{kind:'TRANSACTION',encoding:'pos.original.typed-json.v1',
   version:1,originalId:restored.id,byteLength:body.length,bodySha256:await originalDigest(body),bodyBase64:encodeBase64(body)}}] as any;
 };
 await assert.rejects(assertRetirementRecoveryPromotion(f.bridge,await recovery(late)),/RETIREMENT_FENCED/);
 await assert.rejects(assertRetirementRecoveryPromotion(f.bridge,await recovery(f.checkout.operationId)),/RETIREMENT_FENCED/);
 await assertRetirementRecoveryPromotion(f.bridge,await recovery(uuid(703)+':payment:1'));
});

test('a provider intent under the same payment namespace blocks local retirement even when unbound',async()=>{
 const f=await fixture();try{
  const client=f.client(),checkout=await client.reserveOfflineCheckout(identity('linked cash'),uuid(315));
  const payment={id:`${uuid(316)}:payment:0`,method:'CASH' as const,amount:654.9,currencyCode:'DOP',exchangeRate:1,timestamp:new Date().toISOString()};
  await client.recordPayment(checkout,payment.id,{manualCashDop:true,payment});
  f.sql.prepare(`INSERT INTO payment_intents_v2(intent_id,idempotency_key,payment_id,provider,amount,currency_code,status,created_at,updated_at)
   VALUES('provider','provider',?,'AZUL',100,'DOP','UNKNOWN','now','now')`).run(`${uuid(316)}:payment:1`);
  await assert.rejects(client.retirePendingAllocation(checkout,'Fixture supervisor'),/ABANDON_NOT_SAFE/);
  assert.equal(f.count('pos_offline_allocation_retirements_v1'),0);
  assert.deepEqual(await f.store.currentCheckout(checkout.scopeKey),checkout);
 }finally{f.sql.close();}
});

test('confirmed cash must close with its original terms after restart, leaving exactly one original receipt and outbox event',async()=>{
 const f=await fixture();try{
  const client=f.client(),checkout=await client.reserveOfflineCheckout(identity('paid'),uuid(320));
  const entered={id:`${uuid(321)}:payment:0`,method:'CASH' as const,methodId:'cash',amount:700,currencyCode:'DOP',exchangeRate:1,timestamp:new Date()};
  const payment=buildPaymentSettlementSummary([entered],654.9,'DOP').payments[0];
  await client.recordPayment(checkout,payment.id,{manualCashDop:true,payment});
  const reopened=new NativeFiscalWorkflowV2Store(()=>f.bridge,work=>work());
  const retained=(await reopened.currentCheckout(checkout.scopeKey))!;
  const commit=await input(f,retained);
  const document=commit.outboxEvent.payload.transaction;
  Object.assign(document,buildTransactionSettlementFields([payment],document.total,'DOP'));
  const [canonical]=freezeNewV3PaymentTimestamps(normalizeTransactionForSync(document),document.payments).payments;
  assert.equal(Object.hasOwn(canonical,'gatewayProvider'),true);
  document.payments=[{...canonical,methodId:'changed'}];
  await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),/PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
  assert.equal(f.count('sync_outbox_v2'),0);
  document.payments=[canonical];
  await f.adapter.commitFinancialTransaction(commit as any);
  await assert.rejects(client.retirePendingAllocation(retained,'Fixture supervisor'),/ABANDON_NOT_SAFE/);
  assert.equal((await reopened.readCheckout(checkout.checkoutId))?.allocation?.ncf,checkout.allocation?.ncf);
  const receipts=f.sql.prepare("SELECT data FROM documents WHERE collection_name='transactions' AND doc_id=?").all(checkout.transactionId);
  assert.equal(receipts.length,1);
  const [committed]=JSON.parse(String(receipts[0].data)).payments;
  assert.deepEqual([committed.id,committed.amount,committed.amountApplied,committed.changeAmount,committed.timestamp],[payment.id,700,654.9,45.1,entered.timestamp.toISOString()]);
  assert.equal(f.count('sync_outbox_v2'),1);
 }finally{f.sql.close();}
});

test('reserve preparation rotates an explicitly retired operation once and preserves a live grant after a snapshot race', async () => {
 const f=await fixture();try {
  const requests:string[]=[];
  let mode='retired';
  const client=createFiscalWorkflowV2Client({store:()=>f.store,readOfflineAuthority:async()=>f.local,readAuth:()=>({base:'https://synthetic.invalid/api/sync',headers:{},descriptor:scope,assertCurrent:()=>{}}),fetchImpl:async(url:any,init:any)=>{
   assert.ok(String(url).endsWith('/offline-allocation/authority'));
   requests.push(JSON.parse(init.body).operationId);
   if(mode==='retired'&&requests.length===1)return {ok:false,json:async()=>({code:'FISCAL_ALLOCATION_OPERATION_RETIRED'})};
   if((mode==='race'&&requests.length===3)||mode==='repeatedRace')return {ok:false,json:async()=>({code:'FISCAL_ALLOCATION_AUTHORITY_CHANGED'})};
   return {ok:true,json:async()=>({schemaVersion:2,capability:'OFFLINE_FISCAL_ALLOCATION_V2',authorization:f.grant,serverTime:new Date().toISOString()})};
  }} as any);
  await client.prepareOfflineAuthority();
  assert.equal(requests.length,2);
  assert.notEqual(requests[0],requests[1]);
  mode='race';
  await client.prepareOfflineAuthority();
  assert.equal(requests.length,4);
  assert.equal(requests[2],requests[3]);
  assert.equal((await client.offlineReadiness()).reason,'READY_ALLOCATION');
  assert.equal(f.sql.prepare('SELECT revoked FROM pos_offline_fiscal_allocations_v2').get()?.revoked,0);
  mode='repeatedRace';
  await assert.rejects(client.prefetchOfflineAllocation(),/FISCAL_ALLOCATION_AUTHORITY_CHANGED/);
  assert.equal(requests.length,6);
  assert.equal(requests[4],requests[5]);
  assert.equal((await client.offlineReadiness()).reason,'AUTHORITY_REVOKED');
  assert.equal(f.sql.prepare('SELECT revoked FROM pos_offline_fiscal_allocations_v2').get()?.revoked,1);
 }finally{f.sql.close();}
});

const absoluteScope={tenantId:'b2e01916-309a-414f-b9f0-636352d25318',companyId:'39ac760d-bd18-4611-8251-84eaec00dea1',storeId:'7f3a2d1a-4d10-4f9c-afed-9b4d55f417c2',terminalId:'31d2162e-1767-4f74-8e72-7c73a3341e96',deviceId:'device'};
const absoluteCheckoutId='496e3827-0000-4000-8000-000000000001';
const checkout28260de7='28260de7-0000-4000-8000-000000000001';
const absoluteMarker=`${uuid(98)}:payment:0`;

async function absoluteFixture(t: TestContext, checkoutId=absoluteCheckoutId) {
 const offlineIncident=checkoutId===ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID;
 const f=await fixture({fixtureScope:absoluteScope,issuer:'131397662',environment:2,blockEnd:offlineIncident?553:3});
 t.after(()=>f.sql.close());
 if(offlineIncident)f.sql.exec("UPDATE documents SET data=json_set(data,'$.currentNumber',551) WHERE collection_name='localFiscalBuffer'");
 let next=0;
 const randomness=t.mock.method(globalThis.crypto,'randomUUID',()=>next++===0?checkoutId:uuid(96));
 let checkout;
 try { checkout=await f.client().reserveOfflineCheckout(identity('absolute'),uuid(97)); }
 finally { randomness.mock.restore(); }
 await f.client().recordPayment(checkout,absoluteMarker);
 const candidate=await f.store.readAbsoluteRecoveryCandidate(absoluteScope);
 assert.equal(candidate?.checkoutId,checkoutId);
 if(offlineIncident)assert.equal(candidate?.ncf,ABSOLUTE_FISCAL_OFFLINE_NCF);
 assert.equal(checkout.paymentIds[0],absoluteMarker);
 assert.notEqual(checkout.operationId,uuid(98));
 const keys=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
 const fixtureStore=new NativeFiscalWorkflowV2Store(()=>f.bridge,action=>action(),await crypto.subtle.exportKey('jwk',keys.publicKey));
 const sign=async (checkedAtMs:number, target=candidate!)=>{
  const signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},keys.privateKey,absoluteFiscalConfirmationBytes(target,checkedAtMs));
  return `${checkedAtMs}.${Buffer.from(signature).toString('hex')}`;
 };
 const signOffline=async (checkedAtMs:number, target=candidate!)=>{
  const signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},keys.privateKey,absoluteFiscalOfflineConfirmationBytes(target,checkedAtMs));
  return `offline.${checkedAtMs}.${Buffer.from(signature).toString('hex')}`;
 };
 const sign28260de7=async (checkedAtMs:number, target=candidate!)=>{
  const signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},keys.privateKey,absoluteFiscalOffline28260de7ConfirmationBytes(target,checkedAtMs));
  return `offline28260de7.${checkedAtMs}.${Buffer.from(signature).toString('hex')}`;
 };
 const confirmation=await (checkoutId===checkout28260de7?sign28260de7:offlineIncident?signOffline:sign)(Date.now());
 let networkCalls=0;
 const verifiedClient=createFiscalWorkflowV2Client({store:()=>fixtureStore,readAuth:()=>({descriptor:absoluteScope,assertCurrent(){}}),
  fetchImpl:async()=>{networkCalls++;throw Error('UNEXPECTED_FISCAL_NETWORK_REQUEST');}} as any);
 return { ...f, checkout, candidate:candidate!, sign, signOffline, sign28260de7, fixtureStore, confirmation, networkCalls:()=>networkCalls,
  release:()=>verifiedClient.releaseAbsoluteRecovery(candidate!,candidate!.ncf,confirmation,'Fixture supervisor') };
}

test('audited Absolute release leaves the exact identity fenced and E32 available, without writing a sale or advancing numbering',async t=>{
 const f=await absoluteFixture(t);
 const cursor=f.sql.prepare("SELECT data FROM documents WHERE collection_name='localFiscalBuffer'");
 const original=cursor.get();
 assert.equal(stableCheckoutAttemptId(f.checkout.cartIdentity,()=>uuid(98)),uuid(98));
 assert.equal(stableCheckoutAttemptId('other-cart',()=>uuid(98)),uuid(98));
 assert.throws(()=>f.sql.prepare("UPDATE pos_fiscal_pending_numbers_v2 SET state='ABANDONED' WHERE checkout_id=?").run(absoluteCheckoutId), /OWNER_IMMUTABLE/);
 await f.release();
 assert.equal(stableCheckoutAttemptId(f.checkout.cartIdentity,()=>uuid(109)),uuid(109));
 assert.equal(stableCheckoutAttemptId('other-cart',()=>uuid(109)),uuid(98));
 const proof=f.sql.prepare('SELECT * FROM pos_absolute_fiscal_recovery_v2').get()!;
 assert.equal(proof.checkout_id,absoluteCheckoutId);
 assert.equal(proof.remote_reference,await cartDigest(f.confirmation));
 assert.equal(proof.authority_hash,f.grant.authorityHash);
 assert.equal(proof.checkout_json,JSON.stringify(f.checkout));
 assert.equal((await f.store.currentCheckout(f.checkout.scopeKey)),null);
 assert.equal(f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?').get(absoluteCheckoutId)!.state,'ABANDONED');
 assert.deepEqual(cursor.get(),original);
 assert.equal(f.count('sync_outbox_v2'),0);
 assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name IN ('transactions','transactionHistory','nativeFiscalReservations')").get()!.n,0);
 await assert.rejects(f.release,/CHECKOUT_MISMATCH/);
 await assert.rejects(f.store.markPaymentPossible(absoluteCheckoutId,absoluteMarker),/OFFLINE_FISCAL_ABANDONED/);
 await assert.rejects(consumeFiscalWorkflowBirth(f.bridge,{checkoutId:absoluteCheckoutId,transactionId:f.checkout.transactionId,birth:null},{} as any),/OFFLINE_FISCAL_ABANDONED/);
 assert.throws(()=>f.sql.prepare("UPDATE pos_absolute_fiscal_recovery_v2 SET actor='other'").run(),/RECOVERY_IMMUTABLE/);
 assert.throws(()=>f.sql.prepare('INSERT INTO pos_fiscal_checkout_current_v2 VALUES(?,?)').run(f.checkout.scopeKey,absoluteCheckoutId),/RECOVERY_FENCED/);
 assert.throws(()=>f.sql.prepare(`INSERT INTO payment_intents_v2(intent_id,idempotency_key,payment_id,provider,amount,currency_code,status,created_at,updated_at)
  VALUES('late','late',?,'AZUL',100,'DOP','CREATED','now','now')`).run(absoluteMarker),/RECOVERY_FENCED/);
 assert.throws(()=>f.sql.prepare(`INSERT INTO sync_outbox_v2(event_id,event_type,aggregate_type,aggregate_id,schema_version,payload_json,created_at,updated_at)
  VALUES('late','SALE_POSTED','TRANSACTION',?,1,'{}','now','now')`).run(f.checkout.transactionId),/RECOVERY_FENCED/);
 const availability=await f.store.allocationAvailability(f.local,'E32');
 assert.equal(availability?.remaining.E32,3);
 const next=await f.client().reserveOfflineCheckout(identity('new-sale'),f.checkout.operationId);
 assert.notEqual(next.operationId,f.checkout.operationId);
 assert.notEqual(next.checkoutId,absoluteCheckoutId);
});

test('Absolute follow-up retires the scoped unpaid attempt with revoked authority and preserves both immutable ledgers',async t=>{
 const f=await absoluteFixture(t);
 await f.release();
 const prior=f.sql.prepare('SELECT * FROM pos_absolute_fiscal_recovery_v2').get();
 const fiscalDocuments=()=>f.sql.prepare("SELECT doc_id,data FROM documents WHERE collection_name IN ('localFiscalBuffer','fiscalAllocations','fiscalRanges') ORDER BY doc_id").all();
 const checkoutId='73896d01-0000-4000-8000-000000000001';
 const marker=`${uuid(199)}:payment:0`;
 let index=0;
 const randomness=t.mock.method(globalThis.crypto,'randomUUID',()=>index++===0?checkoutId:uuid(196));
 let checkout;
 try { checkout=await f.client().reserveOfflineCheckout(identity('absolute-followup'),uuid(197)); }
 finally { randomness.mock.restore(); }
 assert.equal(checkout.checkoutId,checkoutId);
 await f.client().recordPayment(checkout,marker);
 const candidate=await f.store.readAbsoluteRecoveryCandidate(absoluteScope);
 assert.ok(candidate);
 assert.equal(candidate.checkoutId,checkoutId);
 assert.equal(candidate.ncf,f.candidate.ncf);
 const before=fiscalDocuments();
 const authorization=f.sql.prepare('SELECT revoked FROM pos_offline_fiscal_allocations_v2 WHERE authorization_id=?');
 f.sql.prepare('UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE authorization_id=?').run(f.grant.authorizationId);
 const claims=f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?');
 assert.throws(()=>f.sql.prepare("UPDATE pos_fiscal_pending_numbers_v2 SET state='ABANDONED' WHERE checkout_id=?").run(checkoutId), /OWNER_IMMUTABLE/);
 const release=(confirmation:string)=>f.fixtureStore.releaseAbsoluteRecovery(absoluteScope,candidate,candidate.ncf,confirmation,'Fixture supervisor');
 await assert.rejects(release(f.confirmation),/REMOTE_CONFIRMATION_INVALID/);
 f.put('transactions',{id:uuid(198),ncf:candidate.ncf});
 await assert.rejects(release(await f.sign(Date.now(),candidate)),/LOCAL_RECEIPT_EXISTS/);
 f.sql.prepare("DELETE FROM documents WHERE collection_name='transactions' AND doc_id=?").run(uuid(198));
 assert.equal(claims.get(checkoutId)!.state,'EFFECT_POSSIBLE');
 await release(await f.sign(Date.now(),candidate));
 assert.equal(claims.get(checkoutId)!.state,'ABANDONED');
 assert.equal(await f.store.currentCheckout(checkout.scopeKey),null);
 assert.deepEqual(f.sql.prepare('SELECT * FROM pos_absolute_fiscal_recovery_v2').get(),prior);
 assert.deepEqual(f.sql.prepare('SELECT checkout_id FROM pos_absolute_fiscal_recovery_audit_v3 ORDER BY checkout_id').all().map(row=>row.checkout_id),[absoluteCheckoutId,checkoutId]);
 assert.equal(authorization.get(f.grant.authorizationId)!.revoked,1);
 assert.deepEqual(fiscalDocuments(),before);
 assert.equal(f.count('sync_outbox_v2'),0);
 assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name IN ('transactions','transactionHistory','nativeFiscalReservations')").get()!.n,0);
 assert.throws(()=>f.sql.prepare("UPDATE pos_absolute_fiscal_recovery_73896d01_v3 SET actor='other'").run(),/RECOVERY_IMMUTABLE/);
 assert.throws(()=>f.sql.prepare('INSERT INTO pos_fiscal_checkout_current_v2 VALUES(?,?)').run(checkout.scopeKey,checkoutId),/RECOVERY_FENCED/);
 await assert.rejects(f.store.markPaymentPossible(checkoutId,marker),/OFFLINE_FISCAL_ABANDONED/);
 assert.throws(()=>f.sql.prepare(`INSERT INTO sync_outbox_v2(event_id,event_type,aggregate_type,aggregate_id,schema_version,payload_json,created_at,updated_at)
  VALUES('late','SALE_POSTED','TRANSACTION',?,1,'{}','now','now')`).run(checkout.transactionId),/RECOVERY_FENCED/);
 await assert.rejects(f.store.saveAllocation!(f.grant,f.local,new Date().toISOString()),/AUTHORITY_CHANGED/);
 const {authorityHash:_oldHash,...original}=f.grant;
 const reissued={...original,authorizationId:uuid(195)};
 await f.store.saveAllocation!({...reissued,authorityHash:await allocationHash(reissued)},f.local,new Date().toISOString());
 assert.equal(authorization.get(f.grant.authorizationId)!.revoked,1);
 assert.equal((await f.store.allocationAvailability(f.local,'E32'))?.remaining.E32,3);
 const next=await f.client().reserveOfflineCheckout(identity('confirmed-next'),uuid(194));
 assert.equal(next.allocation?.ncf,candidate.ncf);
 assert.notEqual(next.checkoutId,checkoutId);
});

test('exact Absolute offline attestation requires the signed ERP-only purpose and local evidence absence',async t=>{
 const f=await absoluteFixture(t,ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID);
 const release=(confirmation:string)=>f.fixtureStore.releaseAbsoluteRecovery(absoluteScope,f.candidate,f.candidate.ncf,confirmation,'Fixture supervisor');
 await assert.rejects(release(await f.sign(Date.now())),/OFFLINE_ATTESTATION_INVALID/);
 await assert.rejects(release('offline.'+await f.sign(Date.now())),/OFFLINE_ATTESTATION_INVALID/);
 await assert.rejects(release(await f.signOffline(Date.now(),{...f.candidate,ncf:'E320000000552'})),/OFFLINE_ATTESTATION_INVALID/);
 await assert.rejects(release(await f.signOffline(Date.now()-660_000)),/OFFLINE_ATTESTATION_INVALID/);
 await assert.rejects(release(await f.signOffline(Date.now()+120_000)),/OFFLINE_ATTESTATION_INVALID/);

 const outbox=f.sql.prepare(`INSERT INTO sync_outbox_v2(event_id,event_type,aggregate_type,aggregate_id,schema_version,payload_json,created_at,updated_at)
  VALUES('held','SALE_POSTED','TRANSACTION',?,1,?,'now','now')`);
 outbox.run(uuid(808),JSON.stringify({transaction:{id:uuid(808),ncf:'e3200551 '}}));
 await assert.rejects(f.release,/RETIREMENT/);
 f.sql.prepare("DELETE FROM sync_outbox_v2 WHERE event_id='held'").run();
 f.sql.prepare("INSERT INTO sync_queue VALUES('legacy',?)").run(JSON.stringify({ncf:f.candidate.ncf}));
 await assert.rejects(f.release,/RETIREMENT/);
 f.sql.prepare("DELETE FROM sync_queue WHERE id='legacy'").run();
 f.put('transactionHistory',{id:uuid(807),ncf:'E32551'});
 await assert.rejects(f.release,/LOCAL_RECEIPT_EXISTS/);
 f.sql.prepare("DELETE FROM documents WHERE collection_name='transactionHistory' AND doc_id=?").run(uuid(807));
 f.sql.prepare(`INSERT INTO payment_intents_v2(intent_id,idempotency_key,payment_id,provider,amount,currency_code,status,created_at,updated_at)
  VALUES('held','held',?,'AZUL',100,'DOP','UNKNOWN','now','now')`).run(absoluteMarker.replace(/:0$/,':1'));
 await assert.rejects(f.release,/PAYMENT_INTENT_EXISTS/);
 f.sql.prepare("DELETE FROM payment_intents_v2 WHERE intent_id='held'").run();
 f.sql.prepare(`INSERT INTO pos_fiscal_permits_v2(permit_id,transaction_id,scope_key,permit_json,expires_at,state)
  VALUES('held',?,?, '{}','now','AVAILABLE')`).run(f.checkout.transactionId,f.checkout.scopeKey);
 await assert.rejects(f.release,/ONLINE_PERMIT_EXISTS/);
 assert.equal(f.count('pos_absolute_fiscal_recovery_73896d01_v3'),0);
 assert.equal(f.count('pos_absolute_fiscal_offline_attestation_73896d01_v1'),0);
 assert.deepEqual(await f.store.currentCheckout(f.checkout.scopeKey),f.checkout);
 assert.equal(f.networkCalls(),0);
});

test('exact Absolute offline attestation is immutable and precedes release and scoped refill reset in one native writer',async t=>{
 const f=await absoluteFixture(t,ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID);
 const claim=f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?');
 const ledgers=['pos_absolute_fiscal_recovery_v2','pos_absolute_fiscal_recovery_73896d01_v3','pos_absolute_fiscal_offline_attestation_73896d01_v1'];
 const reserveDocs=()=>f.sql.prepare("SELECT * FROM documents WHERE collection_name IN ('localFiscalBuffer','fiscalAllocations','fiscalRanges') ORDER BY doc_id").all();
 const prior=reserveDocs();
 const matchingKey=offlineFiscalAllocationRefillKey(f.local);
 const foreignBindingKey=offlineFiscalAllocationRefillKey({...f.local,bindingHash:'b'.repeat(64)});
 const foreignTerminalKey=offlineFiscalAllocationRefillKey({...f.local,scope:{...f.local.scope,terminalId:uuid(800)}});
 const otherKeys=[foreignBindingKey,foreignTerminalKey,f.checkout.scopeKey+'|offline-lease-v1'];
 const refill=f.sql.prepare('SELECT operation_id FROM pos_fiscal_refill_v2 WHERE scope_key=?');
 const oldOperation=await f.store.refillOperation(matchingKey);
 const otherOperations:string[]=[];
 for(const key of otherKeys)otherOperations.push(await f.store.refillOperation(key));
 const revoked=f.sql.prepare('SELECT revoked FROM pos_offline_fiscal_allocations_v2 WHERE authorization_id=?');
 f.sql.prepare('UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE authorization_id=?').run(f.grant.authorizationId);
 f.setFault('INSERT INTO pos_absolute_fiscal_offline_attestation_73896d01_v1');
 await assert.rejects(f.release,/SYNTHETIC_DISK_FAILURE/);
 assert.deepEqual(ledgers.map(f.count),[0,0,0]);
 assert.equal(claim.get(f.candidate.checkoutId)!.state,'EFFECT_POSSIBLE');
 f.setFault('DELETE FROM pos_fiscal_refill_v2');
 await assert.rejects(f.release,/SYNTHETIC_DISK_FAILURE/);
 assert.deepEqual(ledgers.map(f.count),[0,0,0]);
 assert.equal(claim.get(f.candidate.checkoutId)!.state,'EFFECT_POSSIBLE');
 assert.equal(refill.get(matchingKey)!.operation_id,oldOperation);
 assert.deepEqual(await f.store.currentCheckout(f.checkout.scopeKey),f.checkout);

 f.setFault('');
 await f.release();
 assert.deepEqual(ledgers.map(f.count),[0,1,1]);
 assert.equal(claim.get(f.candidate.checkoutId)!.state,'ABANDONED');
 assert.equal(await f.store.currentCheckout(f.checkout.scopeKey),null);
 assert.equal(refill.get(matchingKey),undefined);
 assert.deepEqual(otherKeys.map(key=>refill.get(key)!.operation_id),otherOperations);
 assert.notEqual(await f.store.refillOperation(matchingKey),oldOperation);
 assert.equal(revoked.get(f.grant.authorizationId)!.revoked,1);
 assert.deepEqual(reserveDocs(),prior);
 assert.equal(f.count('sync_outbox_v2'),0);
 assert.equal(f.networkCalls(),0);
 const proof=f.sql.prepare('SELECT * FROM pos_absolute_fiscal_offline_attestation_73896d01_v1').get()!;
 assert.equal(proof.confirmation,f.confirmation);
 assert.equal(proof.confirmation_sha256,await cartDigest(f.confirmation));
 assert.equal(proof.reason,'SUPERVISOR_CONFIRMED_UNPAID_ERP_ABSENT_NO_LOCAL_EFFECTS');
 assert.throws(()=>f.sql.exec("UPDATE pos_absolute_fiscal_offline_attestation_73896d01_v1 SET confirmation=''"),/RECOVERY_IMMUTABLE/);
 assert.throws(()=>f.sql.exec('DELETE FROM pos_absolute_fiscal_offline_attestation_73896d01_v1'),/RECOVERY_IMMUTABLE/);
 assert.throws(()=>f.sql.exec('INSERT OR REPLACE INTO pos_absolute_fiscal_offline_attestation_73896d01_v1 SELECT * FROM pos_absolute_fiscal_offline_attestation_73896d01_v1'),/RECOVERY_IMMUTABLE/);
 await assert.rejects(f.release,/CHECKOUT_MISMATCH/);
 await assert.rejects(f.store.markPaymentPossible(f.candidate.checkoutId,absoluteMarker),/OFFLINE_FISCAL_ABANDONED/);
 await assert.rejects(consumeFiscalWorkflowBirth(f.bridge,{checkoutId:f.candidate.checkoutId,transactionId:f.checkout.transactionId,birth:null},{} as any),/OFFLINE_FISCAL_ABANDONED/);
 assert.throws(()=>f.sql.prepare("INSERT INTO sync_queue VALUES('late',?)").run(JSON.stringify({operationId:f.checkout.operationId})),/RECOVERY_FENCED/);
 assert.throws(()=>f.sql.prepare(`INSERT INTO payment_intents_v2(intent_id,idempotency_key,payment_id,provider,amount,currency_code,status,created_at,updated_at)
  VALUES('late','late',?,'AZUL',100,'DOP','CREATED','now','now')`).run(absoluteMarker.replace(/:0$/,':1')),/RECOVERY_FENCED/);
 const {authorityHash:_oldHash,...original}=f.grant;
 const reissued={...original,authorizationId:uuid(805)};
 await f.store.saveAllocation!({...reissued,authorityHash:await allocationHash(reissued)},f.local,new Date().toISOString());
 const next=await f.client().reserveOfflineCheckout(identity('confirmed-next'),uuid(806));
 assert.equal(next.allocation?.ncf,f.candidate.ncf);
 assert.notEqual(next.checkoutId,f.candidate.checkoutId);
});

const ledger28260de7='pos_absolute_fiscal_recovery_28260de7_v4';
const attestation28260de7='pos_absolute_fiscal_offline_attestation_28260de7_v1';

test('actual native schema opens fresh and existing databases with all 28260de7 writer fences installed',async()=>{
 const sql=new DatabaseSync(':memory:');
 const bridge={
  execute:async(q:string)=>sql.exec(q),
  query:async(q:string,v:any[]=[])=>({values:sql.prepare(q).all(...v)}),
  run:async(q:string,v:any[]=[])=>({changes:sql.prepare(q).run(...v)}),
  beginTransaction:async()=>sql.exec('BEGIN IMMEDIATE'),
  commitTransaction:async()=>sql.exec('COMMIT'),
  rollbackTransaction:async()=>sql.exec('ROLLBACK'),
  isTransactionActive:async()=>({result:sql.isTransaction}),
 };
 const adapter=new CapacitorSQLiteAdapter();
 Object.assign(adapter,{db:bridge,isReady:true});
 try {
  await (adapter as any).initSchema();
  const writers=sql.prepare("SELECT name,tbl_name FROM sqlite_master WHERE type='trigger' AND name LIKE 'pos_absolute_offline_%28260de7' ORDER BY name");
  const installed=writers.all();
  for(const table of ['pos_tracking_checkout_v1','pos_tracking_operations_v1','pos_dispatch_precharge_v1','pos_dispatch_native_capture_v1']){
   assert.ok(installed.some(writer=>writer.tbl_name===table),table);
  }
  const genericWriter=sql.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='pos_alloc_marker_pos_tracking_operations_v1_insert_v1'");
  assert.ok(genericWriter.get());
  assert.equal(sql.prepare(`SELECT COUNT(*) n FROM ${markerAuditTable}`).get()?.n,0);
  sql.exec("INSERT INTO documents(collection_name,doc_id,data,updatedAt) VALUES('products','retained','{}','before')");
  await (adapter as any).initSchema();
  assert.deepEqual(writers.all(),installed);
  assert.equal(sql.prepare("SELECT updatedAt FROM documents WHERE collection_name='products' AND doc_id='retained'").get()?.updatedAt,'before');
 } finally { sql.close(); }
});

test('28260de7 requires the exact device-bound attestation and holds any prior fiscal, payment or queue effect',async t=>{
 const f=await absoluteFixture(t,checkout28260de7);
 const release=(confirmation:string)=>f.fixtureStore.releaseAbsoluteRecovery(absoluteScope,f.candidate,f.candidate.ncf,confirmation,'Fixture supervisor');
 assert.equal(f.candidate.deviceId,absoluteScope.deviceId);
 await assert.rejects(release(await f.signOffline(Date.now())),/OFFLINE_ATTESTATION_INVALID/);
 await assert.rejects(release(await f.sign(Date.now())),/OFFLINE_ATTESTATION_INVALID/);
 for(const identity of [{deviceId:'other-device'},{checkoutId:'28260de7-0000-4000-8000-000000000005'},{transactionId:uuid(222)},{ncf:'E320000000002'},{snapshotHash:'b'.repeat(64)}]){
  await assert.rejects(release(await f.sign28260de7(Date.now(),{...f.candidate,...identity})),/OFFLINE_ATTESTATION_INVALID/);
 }
 await assert.rejects(release(await f.sign28260de7(Date.now()-11*60_000)),/OFFLINE_ATTESTATION_INVALID/);
 const sibling=absoluteMarker.replace(/:0$/,':1');
 const insertIntent=f.sql.prepare(`INSERT INTO payment_intents_v2(intent_id,idempotency_key,payment_id,provider,amount,currency_code,status,created_at,updated_at)
  VALUES('held','held',?,'AZUL',100,'DOP','UNKNOWN','now','now')`);
 insertIntent.run(sibling);
 await assert.rejects(f.release,/PAYMENT_INTENT_EXISTS/);
 f.sql.exec("DELETE FROM payment_intents_v2 WHERE intent_id='held'");
 f.put('fiscalDispatchClaims',{id:uuid(222),appliedReceiptExpectation:{ncf:f.candidate.ncf}});
 await assert.rejects(f.release,/RETIREMENT/);
 f.sql.exec("DELETE FROM documents WHERE collection_name='fiscalDispatchClaims'");
 f.put('cashMovements',{id:sibling});
 await assert.rejects(f.release,/RETIREMENT/);
 f.sql.exec("DELETE FROM documents WHERE collection_name='cashMovements'");
 const outbox=f.sql.prepare(`INSERT INTO sync_outbox_v2(event_id,event_type,aggregate_type,aggregate_id,schema_version,payload_json,created_at,updated_at)
  VALUES('held','SALE_POSTED','TRANSACTION',?,1,?,'now','now')`);
 outbox.run(sibling,'{}');
 await assert.rejects(f.release,/RETIREMENT/);
 f.sql.exec("DELETE FROM sync_outbox_v2 WHERE event_id='held'");
 f.sql.prepare("INSERT INTO sync_queue VALUES('held',?)").run(JSON.stringify({paymentId:sibling}));
 await assert.rejects(f.release,/RETIREMENT/);
 f.sql.exec("DELETE FROM sync_queue WHERE id='held'");
 f.sql.prepare("INSERT INTO pos_tracking_operations_v1(checkout_id,transaction_id,scope_key,cart_identity,payment_ids_json) VALUES(?,?,?, 'other',?)")
  .run(uuid(210),uuid(211),'tracking scope',JSON.stringify([sibling]));
 await assert.rejects(f.release,/RELATED_CHECKOUT_EXISTS/);
 assert.equal(f.count(ledger28260de7),0);
});

test('28260de7 requires an active historical grant for the same attempt',async t=>{
 const f=await absoluteFixture(t,checkout28260de7);
 f.sql.prepare("UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1 WHERE authorization_id=?").run(f.grant.authorizationId);
 await assert.rejects(f.release,/LOCAL_GRANT_UNAVAILABLE/);
 assert.equal(f.count(ledger28260de7),0);
 assert.equal(f.count(attestation28260de7),0);
 assert.deepEqual(await f.store.currentCheckout(f.checkout.scopeKey),f.checkout);
 assert.equal(f.networkCalls(),0);
});

test('28260de7 appends immutable device-bound evidence before releasing and fences old identities without renewing or consuming a number',async t=>{
 const f=await absoluteFixture(t,checkout28260de7);
 const sequenceState=()=>f.sql.prepare("SELECT * FROM documents WHERE collection_name IN ('fiscalRanges','fiscalAllocations','localFiscalBuffer','internalSequences') ORDER BY doc_id").all();
 const before=sequenceState();
 const refill=offlineFiscalAllocationRefillKey(f.local);
 const refillOperation=await f.store.refillOperation(refill);
 const claim=f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?');
 assert.throws(()=>f.sql.prepare("UPDATE pos_fiscal_pending_numbers_v2 SET state='ABANDONED' WHERE checkout_id=?").run(checkout28260de7),/OWNER_IMMUTABLE/);
 f.setFault('DELETE FROM pos_fiscal_checkout_current_v2');
 await assert.rejects(f.release,/SYNTHETIC_DISK_FAILURE/);
 assert.equal(f.count(ledger28260de7),0);
 assert.equal(f.count(attestation28260de7),0);
 assert.equal(claim.get(checkout28260de7)!.state,'EFFECT_POSSIBLE');
 assert.deepEqual(await f.store.currentCheckout(f.checkout.scopeKey),f.checkout);
 f.setFault('');
 await f.release();
 assert.equal(claim.get(checkout28260de7)!.state,'ABANDONED');
 assert.equal(await f.store.currentCheckout(f.checkout.scopeKey),null);
 assert.deepEqual(sequenceState(),before);
 assert.equal(await f.store.refillOperation(refill),refillOperation);
 assert.equal(f.count('sync_outbox_v2'),0);
 assert.equal(f.count('pos_absolute_fiscal_recovery_audit_v3'),0);
 assert.equal(f.count('pos_absolute_fiscal_recovery_audit_v4'),1);
 const proof=f.sql.prepare(`SELECT * FROM ${attestation28260de7}`).get()!;
 assert.equal(proof.confirmation,f.confirmation);
 assert.equal(proof.confirmation_sha256,await cartDigest(f.confirmation));
 assert.equal(proof.device_id,absoluteScope.deviceId);
 assert.throws(()=>f.sql.exec(`DELETE FROM ${attestation28260de7}`),/RECOVERY_IMMUTABLE/);
 assert.throws(()=>f.sql.exec(`UPDATE ${ledger28260de7} SET actor='other'`),/RECOVERY_IMMUTABLE/);
 await assert.rejects(f.release,/CHECKOUT_MISMATCH/);
 await assert.rejects(f.store.markPaymentPossible(checkout28260de7,absoluteMarker),/OFFLINE_FISCAL_ABANDONED/);
 const sibling=absoluteMarker.replace(/:0$/,':1');
 assert.throws(()=>f.sql.prepare("INSERT INTO sync_queue VALUES('late',?)").run(JSON.stringify({paymentId:sibling})),/RECOVERY_FENCED/);
 assert.throws(()=>f.put('fiscalDispatchClaims',{id:f.checkout.transactionId}),/RECOVERY_FENCED/);
 assert.throws(()=>f.sql.prepare("INSERT INTO pos_tracking_operations_v1(checkout_id,transaction_id,scope_key,cart_identity,payment_ids_json) VALUES(?,?,?,'other',?)")
  .run(uuid(210),uuid(211),'tracking scope',JSON.stringify([sibling])),/RECOVERY_FENCED/);
 assert.throws(()=>f.sql.prepare(`INSERT INTO sync_outbox_v2(event_id,event_type,aggregate_type,aggregate_id,schema_version,payload_json,created_at,updated_at)
  VALUES('late','SALES_CREDIT_NOTE_POSTED','TRANSACTION',?,1,'{}','now','now')`).run(f.checkout.transactionId),/RECOVERY_FENCED/);
 const next=await f.client().reserveOfflineCheckout(identity('next-sale'),uuid(224));
 assert.notEqual(next.checkoutId,checkout28260de7);
 assert.equal(next.allocation?.ncf,f.candidate.ncf);
 assert.equal(f.networkCalls(),0);
});

test('audited Absolute release refuses a stale snapshot, incorrect e-NCF or an existing unbound provider intent',async t=>{
 const f=await absoluteFixture(t);
 const tryRelease=async (confirmation:string)=>f.fixtureStore.releaseAbsoluteRecovery(absoluteScope,f.candidate,f.candidate.ncf,confirmation,'Fixture supervisor');
 await assert.rejects(f.fixtureStore.releaseAbsoluteRecovery(absoluteScope,f.candidate,'E320000000002',f.confirmation,'Fixture supervisor'),/CONFIRMATION_MISMATCH/);
 await assert.rejects(f.fixtureStore.releaseAbsoluteRecovery(absoluteScope,{...f.candidate,snapshotHash:'c'.repeat(64)},f.candidate.ncf,f.confirmation,'Fixture supervisor'),/CHECKOUT_MISMATCH/);
 await assert.rejects(tryRelease('b'.repeat(64)),/REMOTE_CONFIRMATION_INVALID/);
 await assert.rejects(tryRelease(`${Date.now()}.${'0'.repeat(128)}`),/REMOTE_CONFIRMATION_INVALID/);
 await assert.rejects(tryRelease(await f.sign(Date.now(),{...f.candidate,transactionId:uuid(100)})),/REMOTE_CONFIRMATION_INVALID/);
 await assert.rejects(tryRelease(await f.sign(Date.now()-660_000)),/REMOTE_CONFIRMATION_INVALID/);
 await assert.rejects(tryRelease(await f.sign(Date.now()+120_000)),/REMOTE_CONFIRMATION_INVALID/);
 await assert.rejects(f.store.releaseAbsoluteRecovery(absoluteScope,f.candidate,f.candidate.ncf,f.confirmation,'Fixture supervisor'),/REMOTE_CONFIRMATION_INVALID/);
 f.sql.prepare(`INSERT INTO payment_intents_v2(intent_id,idempotency_key,payment_id,provider,amount,currency_code,status,created_at,updated_at)
  VALUES('held','held',?,'AZUL',100,'DOP','UNKNOWN','now','now')`).run(absoluteMarker);
 await assert.rejects(f.release,/PAYMENT_INTENT_EXISTS/);
 assert.equal(f.count('pos_absolute_fiscal_recovery_v2'),0);
 assert.deepEqual(await f.store.currentCheckout(f.checkout.scopeKey),f.checkout);
});

test('audited Absolute release rejects a historical fiscal alias and rolls back when writer fails after proof insertion',async t=>{
 const f=await absoluteFixture(t);
 f.put('transactionHistory',{id:uuid(99),ncf:'E321'});
 await assert.rejects(f.release,/LOCAL_RECEIPT_EXISTS/);
 f.sql.prepare("DELETE FROM documents WHERE collection_name='transactionHistory' AND doc_id=?").run(uuid(99));
 f.setFault("UPDATE pos_fiscal_pending_numbers_v2 SET state='ABANDONED'");
 await assert.rejects(f.release,/SYNTHETIC_DISK_FAILURE/);
 assert.equal(f.count('pos_absolute_fiscal_recovery_v2'),0);
 assert.deepEqual(await f.store.currentCheckout(f.checkout.scopeKey),f.checkout);
 assert.equal(f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2 WHERE checkout_id=?').get(absoluteCheckoutId)!.state,'EFFECT_POSSIBLE');
});

test('additive authority expansion preserves original PREPARED and possible-payment identities after restart',async()=>{
 for(const effects of [false,true]){const f=await fixture();try{
 const c=await f.client().reserveOfflineCheckout(identity('expansion'),'op');if(effects)await f.client().recordPayment(c,'payment-'+c.checkoutId);
 const original=JSON.stringify(c),member={...f.grant.allocations[0],allocationId:uuid(30),fiscalRangeId:uuid(31),start:10,end:20,rangeStart:10,rangeEnd:20};
 const {authorityHash:_oldHash,...originalGrant}=f.grant;const unsigned={...originalGrant,authorizationId:uuid(32),allocations:[...f.grant.allocations,member]};const expanded={...unsigned,authorityHash:await allocationHash(unsigned)};
 await f.store.saveAllocation!(expanded,f.local,new Date().toISOString());assert.equal(f.sql.prepare('SELECT revoked FROM pos_offline_fiscal_allocations_v2 WHERE authorization_id=?').get(f.grant.authorizationId)!.revoked,0);
 const restarted=new NativeFiscalWorkflowV2Store(()=>f.bridge,work=>work());assert.equal(JSON.stringify(await restarted.readCheckout(c.checkoutId)),original);
 await restarted.markPaymentPossible(c.checkoutId,'payment-'+c.checkoutId);Object.assign(c,await restarted.readCheckout(c.checkoutId));await f.adapter.commitFinancialTransaction(await input(f,c) as any);assert.equal(f.count('sync_outbox_v2'),1);
 }finally{f.sql.close();}}
});

test('real adapter config replacement, setup CAS and multi-collection refresh preserve fiscal owners',async()=>{
 for(const effects of [false,true]){const f=await fixture();try{
 const c=await f.client().reserveOfflineCheckout(identity('refresh'),'op');if(effects)await f.client().recordPayment(c,'payment-'+c.checkoutId);
 await f.adapter.saveCollection('config',{...f.config,themeColor:'blue'} as any);
 const current:any=await f.adapter.getCollection('config');let casChecks=0;await f.adapter.compareAndSwapV3SetupConfig(current,{...current,taxRate:0,taxes:[],tariffs:[]},()=>{casChecks++;});assert.equal(casChecks,1);
 const projected:any=await f.adapter.getCollection('config');await f.adapter.saveDocumentsAtomically([{collectionName:'config',document:{...projected,themeColor:'green'}},{collectionName:'fiscalAllocations',document:f.allocation},{collectionName:'fiscalRanges',document:f.range},{collectionName:'products',document:{id:'catalog-refresh',name:'updated'}}],false,['config','fiscalAllocations','fiscalRanges','products']);
 assert.equal(f.sql.prepare('SELECT revoked FROM pos_offline_fiscal_allocations_v2').get()!.revoked,0);assert.equal(f.count('pos_fiscal_authority_withdrawals_v2'),0);
 await f.store.markPaymentPossible(c.checkoutId,'payment-'+c.checkoutId);Object.assign(c,await f.store.readCheckout(c.checkoutId));await f.adapter.commitFinancialTransaction(await input(f,c) as any);assert.equal(f.count('sync_outbox_v2'),1);
 }finally{f.sql.close();}}
});

test('authoritative omission and ownership replacement fence new effects and retain possible-payment proof',async()=>{
 for(const collection of ['config','fiscalAllocations','fiscalRanges'])for(const effects of [false,true])for(const snapshot of [false,true]){const f=await fixture();try{
 const c=await f.client().reserveOfflineCheckout(identity('withdrawal'),'op');if(effects)await f.client().recordPayment(c,'original-payment');
 if(snapshot)await f.adapter.saveDocumentsAtomically([{collectionName:'products',document:{id:'refresh'}}],false,[collection,'products']);else await f.adapter.saveCollection(collection,[]);
 assert.equal(f.sql.prepare('SELECT revoked FROM pos_offline_fiscal_allocations_v2').get()!.revoked,1);assert.equal(f.sql.prepare('SELECT count(*) n FROM documents WHERE collection_name=?').get(collection)!.n,0);assert.equal(f.count('pos_fiscal_authority_withdrawals_v2'),1);
 const restarted=new NativeFiscalWorkflowV2Store(()=>f.bridge,work=>work());const original=await restarted.readCheckout(c.checkoutId);assert.equal(original!.phase,effects?'EFFECT_POSSIBLE':'PREPARED');assert.deepEqual(original!.paymentIds,effects?['original-payment']:[]);await assert.rejects(restarted.markPaymentPossible(c.checkoutId,'new-effect'));
 assert.equal(f.count('pos_fiscal_pending_numbers_v2'),1);assert.equal(f.count('sync_outbox_v2'),0);assert.throws(()=>f.sql.prepare('DELETE FROM pos_fiscal_authority_withdrawals_v2').run(),/IMMUTABLE/);
 // A later projection cannot resurrect the retired authority or move its claimed number.
 const doc=collection==='config'?f.config:collection==='fiscalAllocations'?f.allocation:f.range;await f.adapter.saveCollection(collection,collection==='config'?doc as any:[doc]);await assert.rejects(restarted.markPaymentPossible(c.checkoutId,'new-effect'),/REVOKED/);
 if(collection==='fiscalAllocations')await assert.rejects(f.adapter.saveCollection(collection,[{...f.allocation,nextNumber:999}]),/NUMBER_RESERVED/);
 }finally{f.sql.close();}}
 for(const collection of ['config','fiscalAllocations','fiscalRanges']){const f=await fixture();try{
 const c=await f.client().reserveOfflineCheckout(identity('ownership'),'op');const doc=collection==='config'?{...f.config,companyInfo:{rnc:'999999999'}}:collection==='fiscalAllocations'?{...f.allocation,terminalId:'other-terminal',nextNumber:999}:{...f.range,isActive:false};
 await f.adapter.saveDocumentsAtomically([{collectionName:collection,document:doc}],false,[collection]);assert.equal(f.sql.prepare('SELECT revoked FROM pos_offline_fiscal_allocations_v2').get()!.revoked,1);await assert.rejects(f.store.markPaymentPossible(c.checkoutId,'new-effect'));assert.equal(f.count('pos_fiscal_pending_numbers_v2'),1);
 }finally{f.sql.close();}}
});

test('A to A+B expansion then actual A withdrawal and return never revives original grant or reassigns number',async()=>{const f=await fixture();try{
 const c=await f.client().reserveOfflineCheckout(identity('irreversible'),'op');await f.client().recordPayment(c,'original-payment');
 const {authorityHash:_hash,...original}=f.grant;const memberB={...f.grant.allocations[0],allocationId:uuid(60),fiscalRangeId:uuid(61),start:10,end:20,rangeStart:10,rangeEnd:20};
 const expanded={...original,authorizationId:uuid(62),allocations:[...original.allocations,memberB]};await f.store.saveAllocation!({...expanded,authorityHash:await allocationHash(expanded)},f.local,new Date().toISOString());
 const seriesBefore=String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='internalSequences'").get()!.data),bufferBefore=String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='localFiscalBuffer'").get()!.data);
 await f.adapter.saveDocumentsAtomically([],false,['fiscalAllocations']);assert.equal(f.sql.prepare('SELECT count(*) n FROM pos_offline_fiscal_allocations_v2 WHERE revoked=1').get()!.n,2);
 assert.equal(String(f.sql.prepare("SELECT data FROM pos_fiscal_authority_withdrawals_v2 WHERE collection_name='fiscalAllocations'").get()!.data),JSON.stringify(f.allocation));
 await assert.rejects(f.adapter.saveCollection('fiscalAllocations',[{...f.allocation,nextNumber:5}]),/NUMBER_RESERVED/);
 await f.adapter.saveCollection('fiscalAllocations',[f.allocation]);const restored={...expanded,authorizationId:uuid(63)};await f.store.saveAllocation!({...restored,authorityHash:await allocationHash(restored)},f.local,new Date().toISOString());
 await assert.rejects(f.store.saveAllocation!(f.grant,f.local,new Date().toISOString()),/AUTHORITY_CHANGED/);await assert.rejects(f.store.markPaymentPossible(c.checkoutId,'second-payment'),/REVOKED/);await assert.rejects(f.store.allocationCommitPreconditions!(c),/REVOKED/);
 const saved=await f.store.readCheckout(c.checkoutId);assert.deepEqual(saved!.paymentIds,['original-payment']);assert.equal(saved!.transactionId,c.transactionId);assert.equal(saved!.allocation!.ncf,c.allocation!.ncf);
 assert.equal(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='internalSequences'").get()!.data),seriesBefore);assert.equal(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='localFiscalBuffer'").get()!.data),bufferBefore);assert.equal(f.count('sync_outbox_v2'),0);assert.equal(f.count('pos_fiscal_pending_numbers_v2'),1);
 }finally{f.sql.close();}});

test('actual COBRAR status caller admits real fully reserved buffer then disables fourth exhausted sale',async()=>{const f=await fixture();try{
 const source=readFileSync(new URL('../components/POSInterface.tsx',import.meta.url),'utf8'),start=source.indexOf('      const checkFiscalStatus = async (isCurrent: () => boolean) => {'),end=source.indexOf('      const refresh =',start);assert.ok(start>0&&end>start);
 let state:any,legacyCalls=0;const context=createContext({Error,getFiscalCheckoutReserveIssue,fiscalCheckScope:'test',usesDelegatedEcf:true,measureSettingsReturnQa:(_:string,work:()=>unknown)=>work(),requiredSaleFiscalType:'E32',isOrderTakerMode:false,isFiscalModeDisabled:false,v3Operational:{},fiscalCompliance:{mode:'ECF'},fiscalWorkflowV2Client:f.client(),terminalId:scope.terminalId,activeTerminalConfig:f.config.terminals[0].config,setStatus:()=>{},setFiscalStatus:(next:any)=>{state=next;},console:{error:()=>{}},db:{canRequestMoreNCF:async()=>{legacyCalls++;return false;},get:async()=>[]}});
 new Script(ts.transpileModule(source.slice(start,end)+'\nglobalThis.check=checkFiscalStatus;',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText).runInContext(context);
 // This is the real assigned-buffer invariant: allocation pointer past end while owned buffer remains.
 assert.equal(f.allocation.nextNumber,4);assert.equal(f.allocation.reservedEnd,3);
 for(let number=1;number<=3;number++){
  await (context.check as (isCurrent:()=>boolean)=>Promise<void>)(()=>true);assert.equal(state.hasNCF,true);assert.equal(state.remaining,4-number);assert.equal(state.total,3);
  const c=await f.client().reserveOfflineCheckout(identity('ui-'+number),'operation-'+number);await f.client().recordPayment(c,'payment-'+c.checkoutId);await f.adapter.commitFinancialTransaction(await input(f,c) as any);await f.store.acknowledgeCheckout(c.checkoutId);
 }
 await (context.check as (isCurrent:()=>boolean)=>Promise<void>)(()=>true);assert.equal(state.hasNCF,false);assert.equal(state.remaining,0);assert.equal(state.reserveExhausted,true);assert.match(state.reserveIssue,/Se agotaron los comprobantes E32/);assert.equal(legacyCalls,0);assert.equal(f.count('sync_outbox_v2'),3);await assert.rejects(f.client().reserveOfflineCheckout(identity('fourth'),'operation-fourth'),/EXHAUSTED/);
 }finally{f.sql.close();}});

test('checkout status respects native withdrawal/expiry and paid original kind before new authority',async()=>{
 for(const withdrawal of ['fiscalAllocations','fiscalRanges','config']){const f=await fixture();try{await f.adapter.saveCollection(withdrawal,[]);await assert.rejects(f.client().checkoutFiscalStatus('E32'));}finally{f.sql.close();}}
 const expired=await fixture({expiry:'2020-01-01'});try{await assert.rejects(expired.client().checkoutFiscalStatus('E32'),/EXPIRED/);}finally{expired.sql.close();}
 const f=await fixture();try{const c=await f.client().reserveOfflineCheckout(identity('original'),'op');await f.client().recordPayment(c,'original-payment');assert.deepEqual(await f.client().checkoutFiscalStatus('E32'),{remaining:1,total:1,recovery:true});await assert.rejects(f.client().checkoutFiscalStatus('E31'),/RECONCILIATION/);await f.adapter.saveCollection('fiscalAllocations',[]);await assert.rejects(f.client().checkoutFiscalStatus('E32'),/REVOKED/);assert.deepEqual((await f.store.readCheckout(c.checkoutId))!.paymentIds,['original-payment']);}finally{f.sql.close();}
});

test('UI status paid V1 recovery ignores newer V2 states and rejects invalid original proof',async()=>{const f=await fixture();try{
 for(const mode of ['NONE','REVOKED','EXPIRED','EXPANDED']){
  let probed=false;const current:any={checkoutId:'original',transactionId:'original-tx',phase:'EFFECT_POSSIBLE',paymentIds:['original-payment'],permit:{leaseId:'original-lease'},offlineBindingHash:f.local.bindingHash,offlineEffectAt:'2026-10-21T12:00:00Z',cartIdentity:identity('original')};
  const client=createFiscalWorkflowV2Client({store:()=>({currentCheckout:async()=>current,offlineLease:async()=>({leaseId:'original-lease',issuedAt:'2026-10-20T00:00:00Z',validUntil:'2026-10-22T00:00:00Z'}),allocationAvailability:async()=>{probed=true;if(mode==='REVOKED'||mode==='EXPIRED')throw Error(mode);return mode==='EXPANDED'?{remaining:{E32:10}}:null;}}),readOfflineAuthority:async()=>f.local,readAuth:()=>{throw Error('NO_NETWORK');}} as any);
  assert.deepEqual(await client.checkoutFiscalStatus('E32'),{remaining:1,total:1,recovery:true});assert.equal(probed,false);current.offlineEffectAt='2026-10-23T00:00:00Z';await assert.rejects(client.checkoutFiscalStatus('E32'),/RECONCILIATION/);assert.equal(probed,false);
 }
 }finally{f.sql.close();}});

test('actual prepayment and fresh COBRAR pipeline recover native committed table before new authority/closed guards',async()=>{const f=await fixture();try{
 const account={id:'ack-account',tableId:'mesa-6',items:[{id:'item',cartId:'line',quantity:1,price:555}],total:710.4},other={id:'unrelated',tableId:'mesa-7'};f.put('parkedTickets',account);
 const saleContext={schemaVersion:1 as const,kind:'TABLE_ACCOUNT' as const,accountId:account.id,tableId:account.tableId,sourceSha256:await tableFiscalSourceDigest(JSON.stringify(account))};
 const c=await f.client().reserveOfflineCheckout(JSON.stringify({...JSON.parse(identity('ack')),fiscalSaleContext:saleContext}),'original-operation',saleContext);await f.client().recordPayment(c,'original-cash');const nativeInput=await input(f,c);nativeInput.documents.find(row=>row.collectionName==='transactions')!.document.payments[0].id='original-cash';nativeInput.documents.find(row=>row.collectionName==='transactionHistory')!.document.payments[0].id='original-cash';nativeInput.outboxEvent.payload.transaction.payments[0].id='original-cash';
 f.setFault('COMMIT_ACK_LOST');await assert.rejects(f.adapter.commitFinancialTransaction(nativeInput as any),/COMMIT_UNCERTAIN/);f.setFault('');assert.equal(c.phase,'EFFECT_POSSIBLE');assert.equal((await f.store.readCheckout(c.checkoutId))!.phase,'COMMITTED');f.sql.prepare('UPDATE pos_offline_fiscal_allocations_v2 SET revoked=1').run();
 const literals=()=>JSON.stringify({documents:f.sql.prepare("SELECT collection_name,doc_id,data FROM documents WHERE collection_name IN('transactions','transactionHistory','nativeFiscalReservations','globalSequenceCounter','internalSequences','localFiscalBuffer','v3TicketSettlements') ORDER BY collection_name,doc_id").all(),outbox:f.sql.prepare('SELECT * FROM sync_outbox_v2').all()}),before=literals();let authority=0,closed=0,markers=0;
 const client=createFiscalWorkflowV2Client({store:()=>f.store,readOfflineAuthority:async()=>{authority++;throw Error('NO_NEW_AUTHORITY');},readAuth:()=>{throw Error('NO_TRANSPORT');}} as any);
 const source=readFileSync(new URL('../components/POSInterface.tsx',import.meta.url),'utf8'),ast=ts.createSourceFile('POSInterface.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let arrow:any;const visit=(node:any)=>{if(ts.isVariableDeclaration(node)&&node.name.getText(ast)==='beforeV3PaymentEffects')arrow=node.initializer;ts.forEachChild(node,visit);};visit(ast);assert.ok(arrow);
 const invokeFor=(fault:string,empty=false)=>{const ref:any={current:empty?null:structuredClone(c)},contextRef:any={current:empty?undefined:saleContext};const activeTable={id:account.tableId,currentOrderId:account.id};let inputIds=['original-cash'];let cartIdentity=c.cartIdentity;let localScope:any=scope;
 if(fault==='scope')localScope={...scope,deviceId:'other'};if(fault==='cart')cartIdentity=JSON.stringify({...JSON.parse(c.cartIdentity),customerId:'other'});if(fault==='account')activeTable.currentOrderId='other-account';if(fault==='table')activeTable.id='other-table';if(fault==='checkout')ref.current.checkoutId='other-checkout';if(fault==='transaction')ref.current.transactionId='other-tx';if(fault==='operation')ref.current.operationId='other-operation';if(fault==='payment')inputIds=['other-cash'];if(fault==='cachedPayment')ref.current.paymentIds=['other-cash'];if(fault==='authorization')ref.current.allocation.authorizationId='other-authority';if(fault==='context')ref.current.fiscalSaleContext={...saleContext,sourceSha256:'other-digest'};
 const fns:any={recordCheckoutDiagnostic:()=>{},completedReservationForReceipt:async()=>null,fiscalCheckoutRef:ref,offlineTableFiscalContextRef:contextRef,activeTable,v3Operational:{},fiscalCompliance:{mode:'ECF'},fiscalWorkflowV2Client:client,readFiscalWorkflowLocalScope:()=>localScope,activeTerminalConfig:f.config.terminals[0].config,terminalId:scope.terminalId,currentFiscalCheckoutCartIdentity:(context:any)=>{assert.deepEqual(context,saleContext);return cartIdentity;},assertFiscalWorkflowCheckoutReplay,tableFiscalSourceDigest,db:{getDocument:async(name:string,id:string)=>fault==='missingReceipt'?null:fault==='retainedSource'&&name==='parkedTickets'?{...account,guests:99}:f.adapter.getDocument(name,id)},assertCheckoutFiscalAuthority:async()=>{authority++;throw Error('NO_NEW_AUTHORITY');},readTableFiscalSaleContext:async()=>{closed++;throw Error('SYNC_V3_RETAINED_TICKET_CHANGED');},setLargeMasterSyncV3CriticalOperation:()=>{markers++;}};
 const helperStart=source.indexOf('   const resolveCommittedFiscalReceipt ='),helperEnd=source.indexOf('   const beforeV3PaymentEffects =',helperStart);const js=ts.transpileModule(source.slice(helperStart,helperEnd)+'const invoke='+arrow.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,invoke=new Function(...Object.keys(fns),js+';return invoke;')(...Object.values(fns));return {invoke:()=>invoke(inputIds,['CASH']),ref,contextRef,fns};};
 for(const fault of ['scope','cart','account','table','checkout','transaction','operation','payment','cachedPayment','missingReceipt','retainedSource','authorization','context']){const state=invokeFor(fault),old=JSON.stringify(state.ref.current);await assert.rejects(state.invoke(),/RECONCILIATION|RECEIPT_REQUIRED/);assert.equal(JSON.stringify(state.ref.current),old);assert.equal(literals(),before);}
 const state=invokeFor('valid');const recovered=await state.invoke();assert.equal(recovered.completedTransaction.id,c.transactionId);assert.equal(state.ref.current.phase,'COMMITTED');assert.equal(state.ref.current.checkoutId,c.checkoutId);assert.equal(literals(),before);
 const cold=invokeFor('valid',true);assert.equal((await cold.invoke()).completedTransaction.id,c.transactionId);assert.equal(cold.ref.current.phase,'COMMITTED');assert.equal(authority,0);assert.equal(closed,0);assert.equal(markers,0);assert.equal(literals(),before);
 // Existing actual completion branch ACKs and performs UI/table projection cleanup, without financial publication.
 let cleaned=0,tableClosed=0;const parkedRef={current:[account,other]};
 const bindings:any={trackingCheckoutRef:{current:null},authorizeFiscalReceiptRecovery:async()=>{},fiscalCheckoutRef:state.ref,fiscalCheckoutOperationRef:{current:c.operationId},offlineTableFiscalContextRef:state.contextRef,offlineTablePaymentFenceRef:{current:true},payments:[{id:'original-cash'}],db:{getDocument:(name:string,id:string)=>f.adapter.getDocument(name,id)},assertFiscalWorkflowCheckoutReplay,currentFiscalCheckoutCartIdentity:()=>c.cartIdentity,readFiscalWorkflowLocalScope:()=>scope,activeTerminalConfig:f.config.terminals[0].config,activeTerminal:f.config.terminals[0],terminalId:scope.terminalId,activeTable:{id:account.tableId,currentOrderId:account.id},parkedTicketsRef:parkedRef,onUpdateParkedTicketsRef:{current:async(rows:any[])=>{assert.deepEqual(rows,[other]);}},onTableOrderClosedRef:{current:async()=>{tableClosed++;}},onClearActiveTable:()=>{cleaned++;},fiscalWorkflowV2Client:client,onUpdateCart:()=>{cleaned++;},onSelectCustomer:()=>{cleaned++;}};
 // Actual fresh COBRAR request -> proceed -> full completion uses the original native receipt.
 const names=['resolveCommittedDispatchReceipt','resolveCommittedFiscalReceipt','bindCommittedFiscalReceipt','authorizeFiscalReceiptRecovery','completeCommittedFiscalReceipt','handlePaymentConfirm','assertCheckoutFiscalAuthority','assertNewCheckoutFiscalAuthority','readCheckoutAdmissionIdentity','proceedToCheckout','startCheckoutInteraction','requestCheckout'];const declarations:string[]=[];const collect=(node:any)=>{if(ts.isVariableDeclaration(node)&&names.includes(node.name.getText(ast)))declarations.push('const '+node.getText(ast)+';');ts.forEachChild(node,collect);};collect(ast);
 state.ref.current=null;state.contextRef.current=undefined;let receipt:any=null,modal=false;const errors:string[]=[];
 const entry:any={describeFiscalCheckoutFailure,dbAdapter:f.adapter,describeV3Error,...state.fns,...bindings,checkoutAdmissionRef:{current:null},checkoutProgressRef:{current:{show:()=>{},lock:()=>{},hide:()=>{}}},yieldInteractionPaint:async()=>{},checkoutAdmissionContextRef:{current:{terminalId:scope.terminalId,mode:'ECF',v3:true,terminal:f.config.terminals[0].config}},cart:JSON.parse(c.cartIdentity).items,processedCart:JSON.parse(c.cartIdentity).items,cartTotal:710.4,activeTerminalId:scope.terminalId,
 legacyFiscalAttemptRef:{current:new LegacyFiscalCheckoutAttempt()},effectiveSelectedCustomer:null,fiscalStatus:{type:'E32'},globalDiscount:null,currentUser:{id:'cashier'},
 recordCheckoutDiagnostic:()=>{},paymentFinalizationStartedAtRef:{current:null},paymentFinalizationInFlightRef:{current:false},getLatestPosInteraction:()=>null,window:{setTimeout,clearTimeout},console:{warn:()=>{},error:()=>{}},alert:(message:string)=>errors.push(message),
 isValidCartQuantity:()=>true,refundAuthorizedBy:null,activePaymentFraction:null,isCurrentPaymentFraction:true,ensureSalesWithOpenZPermission:()=>true,canCheckout:true,amountDueNow:710.4,
 observeDestinationAttempt:(_trace:any,fn:any)=>fn(),setReturnToTableMapAfterPayment:()=>{},expectInteractionDestination:()=>{},paymentModalTraceRef:{current:null},setShowPaymentModal:(value:boolean)=>{modal=value;},markInteractionStateUpdate:()=>{},markInteractionStage:()=>{},setReceiptOnlyInitialTransaction:(value:any)=>{receipt=value;},setErrorToast:(message:string)=>errors.push(message),beginDestinationInteraction:()=>({stages:{}}),checkoutTraceRef:{current:null},canProceedWithOperationalSession:async()=>true,validateTerminalDocument:()=>assert.fail('paid receipt must not seek new authority'),isOrderTakerMode:false,config:f.config};
 delete entry.assertCheckoutFiscalAuthority;delete entry.authorizeFiscalReceiptRecovery;
 const body=ts.transpileModule(declarations.join('\n')+'\nreturn requestCheckout;',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,request=new Function(...Object.keys(entry),body)(...Object.values(entry));await request(1,true);
 assert.deepEqual(errors,[]);assert.equal(modal,true);assert.equal(receipt.id,c.transactionId);assert.equal(markers,0);assert.equal(authority,0);assert.equal(closed,0);assert.equal(tableClosed,1);assert.equal(cleaned,3);assert.equal(state.ref.current,null);assert.equal((await f.store.readCheckout(c.checkoutId))!.phase,'ACKNOWLEDGED');assert.equal(literals(),before);
 }finally{f.sql.close();}});

for (const methods of [['CARD'],['CASH','CARD'],['CREDIT'],['QR'],['WALLET'],['ADVANCE'],['OTHER'],['STORE_CREDIT'],['UBER_EATS']]) test(`fiscal native allocation is tender independent: ${methods.join('+')}`,async()=>{
 const f=await fixture();try{
  const c=await f.client().reserveOfflineCheckout(identity('method-test'),'method-operation');
  const ids=methods.map((_method,index)=>`payment-${c.checkoutId}-${index}`);
  for(const id of ids)await f.client().recordPayment(c,id);
  const commit=await input(f,c),source=commit.documents.find((d:any)=>d.collectionName==='transactions')!.document;
  const cents=Math.round(source.total*100),part=Math.floor(cents/methods.length);
  source.payments=methods.map((method,index)=>({id:ids[index],method,methodId:method==='CARD'?'002':method==='CREDIT'?'003':'001',amount:(index===methods.length-1?cents-part*index:part)/100}));
  source.pendingBalance=source.payments.filter((p:any)=>p.method==='CREDIT').reduce((sum:number,p:any)=>sum+p.amount,0)||undefined;
  await f.adapter.commitFinancialTransaction(commit as any);
  const saved=JSON.parse(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='transactions' AND doc_id=?").get(c.transactionId)!.data));
  assert.deepEqual(saved.payments,source.payments);assert.equal(f.count('sync_outbox_v2'),1);
  assert.equal((await f.store.readCheckout(c.checkoutId))!.phase,'COMMITTED');
 }finally{f.sql.close();}
});
test('fiscal allocation never converts an unapproved integrated card into a manual tender',async()=>{
 const f=await fixture();try{
  const c=await f.client().reserveOfflineCheckout(identity('gateway-test'),'gateway-operation');await f.client().recordPayment(c,'payment-'+c.checkoutId);
  const commit=await input(f,c),source=commit.documents.find((d:any)=>d.collectionName==='transactions')!.document;
  source.payments[0]={...source.payments[0],method:'CARD',gatewayProvider:'AZUL',gatewayStatus:'PENDING'};
  await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),/PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
  assert.equal(f.count('sync_outbox_v2'),0);assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name='nativeFiscalReservations'").get()!.n,0);
 }finally{f.sql.close();}
});

for(const methods of [['CASH'],['CARD'],['CASH','CARD']])test(`direct legal charge ${methods.join('+')} is bound before effects and commits once without table context`,async()=>{
 const f=await fixture();try{
  let policy:any;
  f.config.terminals[0].config.financial={serviceTaxPolicies:{DINE_IN:{legalTip:{enabled:true,percentage:10}}}};
  policy=(await import('../utils/serviceTaxPolicy')).resolveAppliedServiceTaxPolicy(f.config,f.config.terminals[0].config,'DINE_IN');
  f.sql.prepare("UPDATE documents SET data=? WHERE collection_name='config' AND doc_id='current'").run(JSON.stringify(f.config));
  f.sql.exec('CREATE TABLE master_v3_taxes(sync_version INTEGER,tax_id TEXT,active INTEGER,record_json TEXT)');
  f.sql.prepare('INSERT INTO master_v3_taxes VALUES(1,?,1,?)').run('VAT',JSON.stringify({id:'VAT',name:'VAT',type:'SALES',rate:.18}));
  const items=[{id:'item',cartId:'line',quantity:1,price:555,taxable:true,appliedTaxIds:['VAT'],v3SaleAuthority:{syncVersion:1,taxIncluded:false}}];
  const cart={items,customerId:null,fiscalType:'E32',serviceChargeAmount:55.5,serviceType:'DINE_IN',serviceTaxPolicySnapshot:policy,discountAmount:0,taxExempt:false};
  for(const patch of [{serviceChargeAmount:1},{serviceTaxPolicySnapshot:{...policy,legalTip:{enabled:true,percentage:20}}}])await assert.rejects(f.client().reserveOfflineCheckout(JSON.stringify({...cart,...patch}),'forged'),/DIRECT_TIP_INVALID/);
  assert.equal(f.count('pos_fiscal_pending_numbers_v2'),0);
  const c=await f.client().reserveOfflineCheckout(JSON.stringify(cart),'direct-tip');
  const payments=methods.map((method,index)=>({id:'payment-'+c.checkoutId+'-'+index,method,amount:710.4/methods.length}));
  for(const payment of payments)await f.client().recordPayment(c,payment.id);
  const commit=await input(f,c),source=commit.outboxEvent.payload.transaction;
  Object.assign(source,{items,total:710.4,serviceChargeAmount:55.5,serviceType:'DINE_IN',serviceTaxPolicySnapshot:policy,discountAmount:0,customerSnapshot:{isTaxExempt:false},payments});
  f.setFault('transactionHistory');await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),/SYNTHETIC_DISK_FAILURE/);
  assert.equal(f.count('sync_outbox_v2'),0);assert.equal(f.sql.prepare("SELECT state FROM pos_fiscal_pending_numbers_v2").get()!.state,'EFFECT_POSSIBLE');
  f.setFault('');await f.adapter.commitFinancialTransaction(commit as any);
  assert.equal(f.count('sync_outbox_v2'),1);assert.equal(f.sql.prepare("SELECT state FROM pos_fiscal_pending_numbers_v2").get()!.state,'CONSUMED');
  await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),{message:'OFFLINE_FISCAL_COMMIT_AUTHORITY_CHANGED'});assert.equal(f.count('sync_outbox_v2'),1);
 }finally{f.sql.close();}
});

for(const tender of ['USD_OVER','EUR_MIX','CARD_USD','CREDIT'])test(`native allocation preserves normalized ${tender} settlement without another conversion`,async()=>{
 const f=await fixture();try{
  f.config.currencies=[{code:'DOP',isBase:true}];
  f.sql.prepare("UPDATE documents SET data=? WHERE collection_name='config' AND doc_id='current'").run(JSON.stringify(f.config));
  const payments:any[]=tender==='USD_OVER'?[{id:'usd',method:'CASH',amount:120,currencyCode:'USD',exchangeRate:60,amountOriginal:2}]:tender==='EUR_MIX'?[{id:'eur',method:'CASH',amount:65,currencyCode:'EUR',exchangeRate:65,amountOriginal:1},{id:'dop',method:'CASH',amount:35,currencyCode:'DOP',exchangeRate:1,amountOriginal:35}]:tender==='CARD_USD'?[{id:'card',method:'CARD',amount:100,currencyCode:'USD',exchangeRate:50,amountOriginal:2}]:[{id:'cash',method:'CASH',amount:70},{id:'credit',method:'CREDIT',amount:30}];
  const settlement=(await import('../utils/paymentSettlement')).buildTransactionSettlementFields(payments,100,'DOP');
  const items=[{id:'item',cartId:'line',quantity:1,price:100}];
  const c=await f.client().reserveOfflineCheckout(JSON.stringify({items,customerId:null,fiscalType:'E32'}),'normalized-'+tender);
  for(const payment of settlement.payments)await f.client().recordPayment(c,payment.id);
  const commit=await input(f,c),source=commit.outboxEvent.payload.transaction;
  Object.assign(source,{items,currency:'DOP',netAmount:100,taxAmount:0,total:100,pendingBalance:tender==='CREDIT'?30:0,...settlement});
  const original=JSON.stringify(source);
  await f.adapter.commitFinancialTransaction(commit as any);
  const receipt=JSON.parse(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='transactions'").get()!.data));
  assert.equal(JSON.stringify(receipt),original);assert.equal(f.count('sync_outbox_v2'),1);
  await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),{message:'OFFLINE_FISCAL_COMMIT_AUTHORITY_CHANGED'});
  assert.equal(f.count('sync_outbox_v2'),1);assert.equal(f.sql.prepare("SELECT state FROM pos_fiscal_pending_numbers_v2").get()!.state,'CONSUMED');
 }finally{f.sql.close();}
});
test('E34 REFUND cannot consume allocation without a sealed RETURN preparation',async()=>{
 const f=await fixture();try{
  const range={id:uuid(70),type:'E34',prefix:'E34',startNumber:1,endNumber:3,isActive:true,expiryDate:''};
  const allocation={id:uuid(71),terminalId:scope.terminalId,fiscalRangeId:range.id,ncfType:'E34',prefix:'E34',reservedStart:1,reservedEnd:3,nextNumber:1,status:'ACTIVE',releasedAt:null};
  f.put('fiscalRanges',range);f.put('fiscalAllocations',allocation);
  const e34Config={...f.config,terminals:[{...f.config.terminals[0],config:{...f.config.terminals[0].config,fiscal:{...f.config.terminals[0].config.fiscal,fiscalRanges:[range],fiscalAllocations:[allocation]}}}]};
  f.sql.prepare("UPDATE documents SET data=? WHERE collection_name='config' AND doc_id='current'").run(JSON.stringify(e34Config));
  const e34Local=await offlineFiscalAuthorityFromConfig(e34Config,credentials,'device');
  const unsigned:any={contractVersion:2,authorizationKind:'OFFLINE_FISCAL_ALLOCATION_V2',authorizationId:uuid(72),scope,issuerRnc:'101010101',provider:'MSELLER',environment:0,issuedAt:new Date(Date.now()-1000).toISOString(),bindingFingerprint:'c'.repeat(64),allocations:[{allocationId:allocation.id,fiscalRangeId:range.id,ncfType:'E34',prefix:'E34',padding:10,start:1,end:3,rangeStart:1,rangeEnd:3,expiryDate:null}]};
  await f.store.saveAllocation!({...unsigned,authorityHash:await allocationHash(unsigned)},e34Local,new Date().toISOString());
  const items=[{id:'item',cartId:'line',quantity:1,price:555}];
  f.sql.prepare("INSERT INTO documents(collection_name,doc_id,data)VALUES('transactions','orig-tx','{}')").run();
  const c=await f.client().reserveOfflineCheckout(JSON.stringify({items,customerId:null,fiscalType:'E34',originalTransactionId:'orig-tx'}),'refund-op');
  assert.equal(c.allocation!.ncfType,'E34');
  await f.client().recordPayment(c,'payment-'+c.checkoutId);
  const series=JSON.parse(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='internalSequences'").get()!.data)),counterRow=f.sql.prepare("SELECT data FROM documents WHERE collection_name='globalSequenceCounter'").get(),counter=counterRow?JSON.parse(String(counterRow.data)):undefined,numbers=planFinancialNumbers({seriesId:'SERIES',documentType:'TICKET',global:true},series,counter);
  const tx:any={seriesId:'SERIES',displayId:numbers.result.displayId,globalSequence:numbers.result.globalSequence,seriesNumber:numbers.result.seriesNumber,id:c.transactionId,fiscalWorkflowCheckoutId:c.checkoutId,fiscalAllocationAuthorizationId:c.allocation!.authorizationId,date:c.offlineSaleDate,terminalId:scope.terminalId,ncf:c.allocation!.ncf,ncfType:'E34',fiscalIssuance:c.allocationIssuance,fiscalEnvironment:0,fiscalProvider:'MSELLER',fiscalMode:'ECF',documentType:'REFUND',originalTransactionId:'orig-tx',total:654.9,netAmount:555,taxAmount:99.9,serviceChargeAmount:0,items,payments:[{id:'payment-'+c.checkoutId,method:'CASH',amount:654.9}]};
  const birth:any={schemaVersion:3,authorizationKind:'OFFLINE_FISCAL_ALLOCATION_V2',authorizationId:c.allocation!.authorizationId,authorityHash:c.allocation!.authorityHash,transactionId:c.transactionId,checkoutId:c.checkoutId};
  const commit={documents:[{collectionName:'internalSequences',document:numbers.series,expectedDocument:JSON.stringify(series)},{collectionName:'globalSequenceCounter',document:numbers.counter,...(counter?{expectedDocument:JSON.stringify(counter)}:{requireAbsent:true})},{collectionName:'transactions',document:tx,requireAbsent:true},{collectionName:'transactionHistory',document:tx,requireAbsent:true}],outboxEvent:{eventId:uuid(73),eventType:'SALES_CREDIT_NOTE_POSTED',aggregateType:'TRANSACTION',aggregateId:tx.id,schemaVersion:1,createdAt:tx.date,payload:{transaction:tx,fiscalWorkflowBirth:birth}},fiscalWorkflowCommits:[{checkoutId:c.checkoutId,transactionId:tx.id,birth}],fiscalAllocationPreconditions:await f.store.allocationCommitPreconditions!(c)};
  await assert.rejects(f.adapter.commitFinancialTransaction(commit as any),/FISCAL_RETURN_PREPARATION_REQUIRED/);
  assert.equal(f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2').get()!.state,'EFFECT_POSSIBLE');
  assert.equal(f.count('sync_outbox_v2'),0);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name='nativeFiscalReservations'").get()!.n,0);
 }finally{f.sql.close();}
});
test('E34 refund reservation requires a retained original reference',async()=>{
 const f=await fixture();try{
  const range={id:uuid(80),type:'E34',prefix:'E34',startNumber:1,endNumber:3,isActive:true,expiryDate:''};
  const allocation={id:uuid(81),terminalId:scope.terminalId,fiscalRangeId:range.id,ncfType:'E34',prefix:'E34',reservedStart:1,reservedEnd:3,nextNumber:1,status:'ACTIVE',releasedAt:null};
  f.put('fiscalRanges',range);f.put('fiscalAllocations',allocation);
  const e34Config={...f.config,terminals:[{...f.config.terminals[0],config:{...f.config.terminals[0].config,fiscal:{...f.config.terminals[0].config.fiscal,fiscalRanges:[range],fiscalAllocations:[allocation]}}}]};
  f.sql.prepare("UPDATE documents SET data=? WHERE collection_name='config' AND doc_id='current'").run(JSON.stringify(e34Config));
  const e34Local=await offlineFiscalAuthorityFromConfig(e34Config,credentials,'device');
  const unsigned:any={contractVersion:2,authorizationKind:'OFFLINE_FISCAL_ALLOCATION_V2',authorizationId:uuid(82),scope,issuerRnc:'101010101',provider:'MSELLER',environment:0,issuedAt:new Date(Date.now()-1000).toISOString(),bindingFingerprint:'d'.repeat(64),allocations:[{allocationId:allocation.id,fiscalRangeId:range.id,ncfType:'E34',prefix:'E34',padding:10,start:1,end:3,rangeStart:1,rangeEnd:3,expiryDate:null}]};
  await f.store.saveAllocation!({...unsigned,authorityHash:await allocationHash(unsigned)},e34Local,new Date().toISOString());
  const items=[{id:'item',cartId:'line',quantity:1,price:555}];
  await assert.rejects(f.client().reserveOfflineCheckout(JSON.stringify({items,customerId:null,fiscalType:'E34'}),'no-original'),/OFFLINE_FISCAL_REFUND_ORIGINAL_REQUIRED/);
  await assert.rejects(f.client().reserveOfflineCheckout(JSON.stringify({items,customerId:null,fiscalType:'E34',originalTransactionId:'missing-tx'}),'missing-original'),/OFFLINE_FISCAL_REFUND_ORIGINAL_RETAINED/);
 }finally{f.sql.close();}
});
test('final installment closes aggregated prior PAID parts under one NCF',async()=>{
 const f=await fixture();try{
  const account={id:'account',tableId:'mesa-6',items:[{id:'item',cartId:'line',quantity:1,price:555}],total:710.4,
   paymentFraction:{originalTotal:710.4,count:2,createdAt:'2026-10-25T00:00:00.000Z',parts:[
    {index:1,amount:355.2,status:'PAID',receiptId:'receipt-1',operationId:'op-1',effectPhase:'PAID',planFingerprint:'fp',paymentIDs:['prior-cash'],payments:[{id:'prior-cash',method:'CASH',amount:355.2}]},
    {index:2,amount:355.2,status:'PENDING'}]}};
  f.put('parkedTickets',account);
  const context={schemaVersion:1 as const,kind:'TABLE_ACCOUNT' as const,accountId:account.id,tableId:account.tableId,sourceSha256:await tableFiscalSourceDigest(JSON.stringify(account))};
  const c=await f.client().reserveOfflineCheckout(JSON.stringify({...JSON.parse(identity('account')),fiscalSaleContext:context}),'op',context);await f.client().recordPayment(c,'current-cash');
  const commit=await input(f,c),payments=[{id:'prior-cash',method:'CASH',amount:355.2},{id:'current-cash',method:'CASH',amount:355.2}];
  for(const doc of commit.documents.filter(d=>d.collectionName==='transactions'||d.collectionName==='transactionHistory'))doc.document.payments=payments;
  commit.outboxEvent.payload.transaction.payments=payments;
  await f.adapter.commitFinancialTransaction(commit as any);
  assert.equal(f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2').get()!.state,'CONSUMED');
  assert.equal(f.count('sync_outbox_v2'),1);
 }finally{f.sql.close();}
});

for(const profile of ['valid','restart','restartPointer','restartScope','restartPayment','restartCart','restartJSON','restartPhase','restartDescriptor','restartPaymentMetadata','restartOrphan','objectOrder','arrayOrder','retainedState','duplicateQuota','crossCatalogue','schema','factor','formatId','baseQuantity','quotaHash','witness','catalogue','scope','price','quantity','selection'])test(`reserved BASE allocation EP identity / ${profile}`,async()=>{
 const f=await fixture();try{
  const {issuedBaseLine}=await import('../services/dispatch/IssuedDispatchBaseLine');
  const {prepareDispatchPrecharge,markDispatchEffectPossible,DISPATCH_TRACKING_CLOCK_SCHEMA_V2}=await import('../services/db/CompanyDispatchEscrowStore');f.sql.exec(DISPATCH_TRACKING_CLOCK_SCHEMA_V2);
  const original:any={id:'item',cartId:'line',quantity:1,price:555,trackingData:[],restaurantConfig:{first:1,second:2},selected_modifiers:[{id:'one'},{id:'two'}]};
  const cart=JSON.stringify({items:[original],customerId:null,fiscalType:'E32'}),c=await f.client().reserveOfflineCheckout(cart,'reserved-base');await f.client().recordPayment(c,'payment-'+c.checkoutId);
  const catalog={commercialItem:{id:'item',metadata:{articleFormats:[{id:'base:item',variantId:null,name:'Unidad',abbreviation:'UN',factor:1,barcode:'',active:true,isBase:true,allowSale:true,allowPurchase:true,allowTransfer:true,prices:[]}]}}};
  const line:any=issuedBaseLine(original,catalog);assert.notEqual(line,original);assert.equal(line.baseQuantity,1);assert.equal(original.articleFormat,undefined);
  const plan:any=await input(f,c),tx=plan.documents.find((d:any)=>d.collectionName==='transactions').document;
  Object.assign(tx,{items:[line],inventoryEffectsContract:'WAREHOUSE_RESERVATION_V1',companyDispatchSource:{schemaVersion:1,source:'COMPANY_DISPATCH_ESCROW_V1',bindingId:'binding',generation:'generation',policyRevision:1,checkoutId:c.checkoutId,lines:[{cartId:'line',quotaAllocations:[{quotaId:'quota',quantityMinor:1000000,dimensions:{},authorityHash:'a'.repeat(64),deliveryWitnessHash:'b'.repeat(64)}]}]}});
  const authority={id:'quota',scope:{...scope,bindingId:'binding',generation:'generation'},itemId:'item',dimensions:{},catalogSource:catalog};
  if(profile==='duplicateQuota')tx.companyDispatchSource.lines[0].quotaAllocations.push({...tx.companyDispatchSource.lines[0].quotaAllocations[0]});if(profile==='objectOrder')line.restaurantConfig={second:2,first:1};if(profile==='arrayOrder')line.selected_modifiers=[...line.selected_modifiers].reverse();if(profile==='schema')line.articleFormat={...line.articleFormat,schemaVersion:2};if(profile==='factor')line.articleFormat={...line.articleFormat,factor:2};if(profile==='formatId')line.articleFormat={...line.articleFormat,id:'BOX6'};if(profile==='baseQuantity')line.baseQuantity=6;if(profile==='quotaHash')tx.companyDispatchSource.lines[0].quotaAllocations[0].authorityHash='c'.repeat(64);if(profile==='witness')tx.companyDispatchSource.lines[0].quotaAllocations[0].deliveryWitnessHash='c'.repeat(64);if(profile==='catalogue')authority.catalogSource={...catalog,commercialItem:{id:'other',metadata:catalog.commercialItem.metadata}};if(profile==='scope')authority.scope.storeId='foreign';if(profile==='price')line.price=556;if(profile==='quantity')line.quantity=2;if(profile==='selection')line.note='changed';
  f.sql.prepare("INSERT INTO pos_dispatch_pool_v1(pool_id,binding_id,generation,policy_revision,state) VALUES('pool','binding','generation',1,'WAREHOUSE_DISPATCH')").run();
  f.sql.prepare("INSERT INTO pos_dispatch_capture_cursor_v1 VALUES('pool',0)").run();
  f.sql.prepare("INSERT INTO pos_dispatch_quota_v1(id,pool_id,authority_json,authority_hash,granted_minor,state) VALUES('quota','pool',?, ?,1000000,'ACTIVE')").run(JSON.stringify(authority),'a'.repeat(64));f.sql.prepare('INSERT INTO pos_dispatch_quota_delivery_v1 VALUES(?,?)').run('quota','b'.repeat(64));
  if(profile==='crossCatalogue'){const other={...authority,id:'quota2',catalogSource:{...catalog,commercialItem:{...catalog.commercialItem,metadata:{...catalog.commercialItem.metadata,revision:'different'}}}};f.sql.prepare("INSERT INTO pos_dispatch_quota_v1(id,pool_id,authority_json,authority_hash,granted_minor,state) VALUES('quota2','pool',?,?,1000000,'ACTIVE')").run(JSON.stringify(other),'a'.repeat(64));f.sql.prepare('INSERT INTO pos_dispatch_quota_delivery_v1 VALUES(?,?)').run('quota2','b'.repeat(64));tx.companyDispatchSource.lines[0].quotaAllocations[0].quantityMinor=500000;tx.companyDispatchSource.lines[0].quotaAllocations.push({...tx.companyDispatchSource.lines[0].quotaAllocations[0],quotaId:'quota2'});}
  await prepareDispatchPrecharge(f.bridge,{checkoutId:c.checkoutId,transactionId:c.transactionId,poolId:'pool',demandDigest:'a'.repeat(64),source:tx,demands:profile==='crossCatalogue'?[{quotaId:'quota',quantityMinor:500000},{quotaId:'quota2',quantityMinor:500000}]:[{quotaId:'quota',quantityMinor:1000000}]});await markDispatchEffectPossible(f.bridge,c.checkoutId,'b'.repeat(64),tx.payments);
  if(profile==='retainedState'){f.sql.prepare("UPDATE pos_dispatch_quota_v1 SET state='RETURN_PENDING'").run();f.put('products',{id:'item',articleFormats:[],price:999});}
  plan.dispatchCommit={checkoutId:c.checkoutId,transactionId:c.transactionId};
  let restartContext:any,restartExtract:any;
  if(profile.startsWith('restart')){
   const binding=JSON.stringify([scope.tenantId,scope.terminalId,scope.deviceId,'https://erp.invalid','https://erp.invalid']);
   f.sql.prepare('INSERT INTO master_v3_operational_owner VALUES(1,?,?,?)').run('sync',1,binding);f.sql.prepare('INSERT INTO pos_dispatch_pool_install_v1 VALUES(?,?,?,?)').run('pool',binding,'fixture','fixture');f.sql.prepare('INSERT INTO pos_dispatch_active_pool_v1 VALUES(1,?,?)').run('pool',binding);
   const sourceText=readFileSync(new URL('../components/POSInterface.tsx',import.meta.url),'utf8'),tree=ts.createSourceFile('POSInterface.tsx',sourceText,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
   const extract=(name:string,bindings:any)=>{let expression:any;const visit=(node:any)=>{if(ts.isVariableDeclaration(node)&&node.name.getText(tree)===name)expression=node.initializer;ts.forEachChild(node,visit);};visit(tree);assert.ok(expression);return new Function(...Object.keys(bindings),ts.transpileModule('return '+expression.getText(tree),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)(...Object.values(bindings));};
   const fiscalRef={current:null as any},dispatchRef={current:null as any},operationRef={current:null as any};let newEligibility=0;
   const context:any={recordCheckoutDiagnostic:()=>{},assertFiscalWorkflowCheckoutReplay,offlineTableFiscalContextRef:{current:undefined},dbAdapter:f.adapter,db:{getDocument:(name:string,id:string)=>f.adapter.getDocument(name,id)},processedCart:[original],cartTotal:tx.total,effectiveSelectedCustomer:null,fiscalCheckoutRef:fiscalRef,dispatchCheckoutRef:dispatchRef,fiscalCheckoutOperationRef:operationRef,activeTable:null,v3Operational:{},fiscalCompliance:{mode:'ECF'},fiscalWorkflowV2Client:f.client(),activeTerminalConfig:f.config.terminals[0].config,terminalId:scope.terminalId,currentFiscalCheckoutCartIdentity:()=>cart,readFiscalWorkflowLocalScope,fiscalWorkflowScopeKey:await import('../services/fiscal/FiscalWorkflowV2Types').then(m=>m.fiscalWorkflowScopeKey),dispatchPaymentIntents:await import('../services/db/CompanyDispatchEscrowStore').then(m=>m.dispatchPaymentIntents),completedReservationForReceipt:async()=>null,assertCheckoutFiscalAuthority:async()=>{newEligibility++;throw Error('NO_NEW_AUTHORITY');}};
   for(const name of ['resolveCommittedFiscalReceipt','resolveCommittedDispatchReceipt','resolveCommittedTrackingReceipt','bindCommittedFiscalReceipt'])context[name]=extract(name,context);
   if(profile==='restartPaymentMetadata')f.sql.prepare("UPDATE pos_fiscal_checkouts_v2 SET checkout_json=json_set(checkout_json,'$.paymentIds',json(?))").run(JSON.stringify(['','']));
   if(profile==='restartOrphan'){const orphan=uuid(901),transaction=uuid(902),orphanSource=JSON.parse(f.sql.prepare('SELECT source_json FROM pos_dispatch_precharge_v1').get()!.source_json as string);orphanSource.companyDispatchSource.checkoutId=orphan;f.sql.prepare("INSERT INTO pos_dispatch_precharge_v1(checkout_id,pool_id,transaction_id,demand_digest,source_json,phase,effect_digest,effects_json) SELECT ?,'pool',?,demand_digest,?,'EFFECT_POSSIBLE',effect_digest,effects_json FROM pos_dispatch_precharge_v1 LIMIT 1").run(orphan,transaction,JSON.stringify(orphanSource));f.sql.prepare("INSERT INTO pos_fiscal_pending_numbers_v2 SELECT ?,?,authorization_id,issuer_rnc,environment,NULL,buffer_id,allocation_id,'E320000000002',2,'EFFECT_POSSIBLE' FROM pos_fiscal_pending_numbers_v2 LIMIT 1").run(orphan,transaction);}
   if(profile==='restartPointer')f.sql.prepare('DELETE FROM pos_fiscal_checkout_current_v2').run();
   if(profile==='restartScope'){const changed=structuredClone(f.config);changed.terminals[0].config.erpBinding.storeId='other';f.sql.prepare("UPDATE documents SET data=? WHERE collection_name='config'").run(JSON.stringify(changed));}
   if(profile==='restartJSON')f.sql.prepare("UPDATE pos_fiscal_checkouts_v2 SET checkout_json='invalid'").run();
   if(profile==='restartPhase')f.sql.prepare("UPDATE pos_fiscal_checkouts_v2 SET phase='PREPARED'").run();
   if(profile==='restartDescriptor')f.sql.prepare("UPDATE pos_fiscal_checkouts_v2 SET checkout_json=json_set(checkout_json,'$.transactionId','foreign')").run();
   if(profile==='restartCart')context.currentFiscalCheckoutCartIdentity=()=>JSON.stringify({...JSON.parse(cart),customerId:'foreign'});
   if(profile!=='restart'){await assert.rejects(extract('beforeV3PaymentEffects',context)(profile==='restartPayment'?['different']:c.paymentIds,['CASH'],0),/RECONCILIATION|SCOPE_CONFLICT/);assert.equal(newEligibility,0);assert.equal(f.count('pos_dispatch_native_capture_v1'),0);assert.equal(f.count('sync_outbox_v2'),0);return;}
   restartContext=context;restartExtract=extract;
   const fence=await extract('beforeV3PaymentEffects',context)(c.paymentIds,['CASH'],0);await fence.preparePaymentEffects(tx.payments);
   assert.equal(newEligibility,0);assert.equal(fiscalRef.current.checkoutId,c.checkoutId);assert.equal(dispatchRef.current.checkoutId,c.checkoutId);assert.equal(operationRef.current,c.operationId);assert.equal(dispatchRef.current.source.items[0].articleFormat.id,'base:item');
  }

  const identityBefore=f.sql.prepare('SELECT cart_identity FROM pos_fiscal_checkouts_v2').get()!.cart_identity,sourceBefore=f.sql.prepare('SELECT source_json FROM pos_dispatch_precharge_v1').get()!.source_json;
  if(!['valid','restart','restartPointer','restartScope','restartPayment','restartCart','restartJSON','restartPhase','restartDescriptor','restartPaymentMetadata','restartOrphan','objectOrder','retainedState'].includes(profile)){await assert.rejects(f.adapter.commitFinancialTransaction(plan),/OFFLINE_FISCAL_SOURCE_UNSUPPORTED/);assert.equal(f.sql.prepare('SELECT phase FROM pos_dispatch_precharge_v1').get()!.phase,'EFFECT_POSSIBLE');assert.equal(f.count('pos_dispatch_native_capture_v1'),0);assert.equal(f.count('sync_outbox_v2'),0);assert.equal(f.sql.prepare('SELECT consumed_minor FROM pos_dispatch_quota_v1').get()!.consumed_minor,0);return;}
  f.setFault('nativeFiscalReservations');await assert.rejects(f.adapter.commitFinancialTransaction(plan),/SYNTHETIC_DISK_FAILURE/);f.setFault('');
  assert.equal(f.sql.prepare('SELECT phase FROM pos_dispatch_precharge_v1').get()!.phase,'EFFECT_POSSIBLE');assert.equal(f.count('pos_dispatch_native_capture_v1'),0);assert.equal(f.count('sync_outbox_v2'),0);
  await f.adapter.commitFinancialTransaction(plan);assert.equal(f.count('pos_dispatch_native_capture_v1'),1);assert.equal(f.count('sync_outbox_v2'),1);assert.equal(f.sql.prepare('SELECT state FROM pos_fiscal_pending_numbers_v2').get()!.state,'CONSUMED');
  if(restartContext){restartContext.fiscalCheckoutRef.current=null;restartContext.dispatchCheckoutRef.current=null;const receiptFence=await restartExtract('beforeV3PaymentEffects',restartContext)(c.paymentIds,['CASH'],0);assert.equal(receiptFence.completedTransaction.id,c.transactionId);assert.equal(receiptFence.completedTransaction.ncf,c.allocation.ncf);}
  assert.equal(f.sql.prepare('SELECT cart_identity FROM pos_fiscal_checkouts_v2').get()!.cart_identity,identityBefore);assert.equal(f.sql.prepare('SELECT source_json FROM pos_dispatch_precharge_v1').get()!.source_json,sourceBefore);
  await f.adapter.commitFinancialTransaction(plan);assert.equal(f.count('pos_dispatch_native_capture_v1'),1);assert.equal(f.count('sync_outbox_v2'),1);
 }finally{f.sql.close();}
});

test('un buffer recreado no reutiliza un NCF ya emitido aunque el ERP sincronice un nextNumber atrasado',async()=>{
 const f=await fixture({buffer:false});try{
  const first=await f.client().reserveOfflineCheckout(identity('a'),'op-reuse-1');
  assert.equal(first.allocation!.sequence,1);
  await f.client().recordPayment(first,'payment-'+first.checkoutId);
  await f.adapter.commitFinancialTransaction(await input(f,first) as any);
  await f.store.acknowledgeCheckout(first.checkoutId);
  const receipts=()=>Number(f.sql.prepare("SELECT count(*) n FROM documents WHERE collection_name='nativeFiscalReservations'").get()!.n);
  assert.equal(receipts(),1);
  // Reasignación/restauración: el ERP vuelve a mandar el puntero del bloque y la caja
  // rehidrata su buffer. Sin piso, la caja reintentaría el NCF ya emitido.
  f.sql.prepare("UPDATE documents SET data=json_set(data,'$.nextNumber',1) WHERE collection_name='fiscalAllocations'").run();
  f.sql.prepare("DELETE FROM documents WHERE collection_name='localFiscalBuffer'").run();
  const second=await f.client().reserveOfflineCheckout(identity('b'),'op-reuse-2');
  assert.equal(second.allocation!.sequence,2);
  assert.equal(second.allocation!.ncf,'E320000000002');
 }finally{f.sql.close();}
});

test('el marcador end+1 reanuda por encima de lo emitido sin reiniciar el bloque',async()=>{
 const f=await fixture({buffer:false});try{
  const first=await f.client().reserveOfflineCheckout(identity('a'),'op-sentinel-1');
  await f.client().recordPayment(first,'payment-'+first.checkoutId);
  await f.adapter.commitFinancialTransaction(await input(f,first) as any);
  await f.store.acknowledgeCheckout(first.checkoutId);
  const pointer=JSON.parse(String(f.sql.prepare("SELECT data FROM documents WHERE collection_name='fiscalAllocations'").get()!.data)).nextNumber;
  assert.equal(pointer,4);
  f.sql.prepare("DELETE FROM documents WHERE collection_name='localFiscalBuffer'").run();
  const second=await f.client().reserveOfflineCheckout(identity('b'),'op-sentinel-2');
  assert.equal(second.allocation!.sequence,2);
 }finally{f.sql.close();}
});
test('sin recibos locales el marcador end+1 falla cerrado en vez de reemitir el bloque',async()=>{
 const f=await fixture({buffer:false});try{
  f.sql.prepare("UPDATE documents SET data=json_set(data,'$.nextNumber',4) WHERE collection_name='fiscalAllocations'").run();
  await assert.rejects(f.client().checkoutFiscalStatus('E32'), error =>
   error instanceof Error && error.message === 'OFFLINE_FISCAL_RANGE_EXHAUSTED');
  await assert.rejects(f.client().reserveOfflineCheckout(identity('a'),'op-no-evidence'),/RANGE_EXHAUSTED/);
  assert.equal(f.count('pos_fiscal_pending_numbers_v2'),0);
 }finally{f.sql.close();}
});

test('an APK update and a reboot renew the same grant without using the old Android clock',async t=>{
 const at=Date.now();
 let wall=at-48606356, elapsed=80000, boot=2;
 t.mock.method(Date,'now',()=>wall);
 const f=await fixture({download:false});
 Object.defineProperty(globalThis,'ClicPOSAppBridge',{configurable:true,value:{fiscalClock:()=>boot+':'+elapsed}});
 try{
  await f.store.saveAllocation(f.grant,f.local,new Date(at).toISOString());
  wall=at+86400000;
  elapsed+=1200;
  assert.equal((await f.store.offlineAllocation(f.local))!.now,at+1200);
  wall=at;
  boot++;
  elapsed=100;
  await assert.rejects(f.client().reserveOfflineCheckout(identity('boot'),'boot'),/CLOCK_INVALID/);
  assert.equal(f.count('pos_fiscal_pending_numbers_v2'),0);
  await f.store.saveAllocation(f.grant,f.local,new Date(at+2000).toISOString());
  const checkout=await f.client().reserveOfflineCheckout(identity('boot'),'boot');
  assert.equal(checkout.offlineSaleDate,new Date(at+2000).toISOString());
  assert.equal(f.count('pos_offline_fiscal_allocations_v2'),1);
 }finally{delete (globalThis as any).ClicPOSAppBridge;f.sql.close();}
});
