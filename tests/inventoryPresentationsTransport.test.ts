import test from 'node:test';
import assert from 'node:assert/strict';
import SQLite from 'better-sqlite3';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import ts from 'typescript';
import {assertPresentationAdmission} from '../services/inventoryPresentations/admission';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nativeFixture,id} from './articleFormatsNativeFixture';
import {buildInventoryPresentationMaster,presentationRevision} from './fixtures/inventoryPresentations/erp/server/services/inventoryPresentations.js';
import {createInventoryPresentationClient,capturePresentationAuth,PRESENTATIONS_ROOT,type PresentationAuthority,type PresentationContext,type PresentationPage} from '../services/inventoryPresentations/client';
import {isInventoryPresentationEligible} from '../services/inventoryPresentations/eligibility';
import {readPreparedSalePresentation, readSalePresentationBarcode, readSalePresentation, readVerifiedSalePresentation} from '../services/inventoryPresentations/runtime';
import {InventoryPresentationStore} from '../services/inventoryPresentations/store';
import {inventoryPresentationRevision} from '../services/inventoryPresentations/contract';
const scope={tenantId:id(1),companyId:id(2),storeId:id(3),terminalId:id(4),deviceId:id(50),warehouseId:id(5),localId:id(51)};
function fixtures(){
 const authority:PresentationAuthority={origin:'https://erp.invalid',scope:{...scope},tariffIds:[id(6)],categories:[]};
 const body={schemaVersion:1,contract:'INVENTORY_PRESENTATIONS_V1',scope:authority.scope,tariffIds:authority.tariffIds,categories:[],inventoryQuantityUnit:'BASE'};
 const context={...body,contextRevision:presentationRevision(body),returnPolicy:'SOURCE_REQUIRED_NOT_YET_SUPPORTED',mastersUrl:PRESENTATIONS_ROOT+'/masters'} as PresentationContext;
 const master=(itemId=id(7),price=250)=>buildInventoryPresentationMaster({id:itemId,sku:'BEB-003',nombre:'Agua',precio_venta:85,metadata:{articleFormats:[{id:'unit',variantId:null,name:'Unidad',abbreviation:'UN',factor:1,active:true,isBase:true,allowSale:true,allowPurchase:false,defaultSale:false,defaultPurchase:false,sortOrder:0,prices:[{tariffId:id(6),price:85}]},{id:'pack',variantId:null,name:'Pack',abbreviation:'PK',factor:12,active:true,isBase:false,allowSale:true,allowPurchase:true,defaultSale:true,defaultPurchase:true,sortOrder:1,prices:[{tariffId:id(6),price}]}]}},[{id:id(6),tax_included:false}],{contextRevision:context.contextRevision});
 const page=(items:any[],nextAfter:string|null=null):PresentationPage=>({schemaVersion:1,contract:'INVENTORY_PRESENTATIONS_V1',contextRevision:context.contextRevision,items,checksum:presentationRevision(items),nextAfter});
 return {authority,context,master,page};
}
async function fixture(db?:SQLite.Database){
 const f=await nativeFixture(db),store=new InventoryPresentationStore(f.adapter.inventoryPresentationsSQL()),data=fixtures(),requests:{url:string;init:RequestInit}[]=[];let session=0,revoked=false;
 let pages=[data.page([data.master()])];let response=(url:string)=>url.endsWith('/negotiate')?data.context:pages.shift();
 const options={store,authority:()=>data.authority,auth:()=>({origin:data.authority.origin,scope:{...scope},headers:{Authorization:'Bearer private-token','X-Sync-Token':'private-token','X-Device-Token':'private-device-token'},assertCurrent(){if(revoked)throw Error('AUTH_REVOKED');}}),sessionId:()=>id(200+session++),fetchImpl:async(url:any,init:any)=>{requests.push({url:String(url),init});return new Response(JSON.stringify(response(String(url))),{status:200,headers:{'X-Clic-Inventory-Presentations':'1'}});}};
 await store.migrate();const client=createInventoryPresentationClient(options);
 return {...f,store,data,client,options,requests,setPages:(value:any[])=>{pages=value;},respond:(fn:(url:string)=>any)=>{response=fn;},revoke:()=>{revoked=true;}};
}
test('exact producer pages publish once through native shared port; blank filtered pages continue until final null',async()=>{
 const f=await fixture();try{
  f.setPages([f.data.page([],id(6)),f.data.page([f.data.master()],id(7)),f.data.page([])]);
  const before=f.state(),first=f.client.prepare();assert.strictEqual(f.client.prepare(),first);await first;
  assert.equal(f.requests.length,4);assert.equal(f.requests[0].url,'https://erp.invalid'+PRESENTATIONS_ROOT+'/negotiate');
  for(const request of f.requests){assert.equal((request.init.headers as any)['X-Clic-Inventory-Presentations'],'1');assert.equal(request.init.redirect,'error');assert.equal(request.init.credentials,'omit');assert.ok(!request.url.includes('fiscal'));}
  const cached=await f.client.cached();assert.ok(cached);const master=await f.store.master(cached.bindingKey,id(7));assert.equal(master!.formats[1].prices[0].price,250);assert.equal(master!.formats[1].factor,12);
  assert.deepEqual(f.state(),before);assert.equal(f.documents('transactions').length,0);assert.equal(f.documents('nativeFiscalReservations').length,0);
  const cache=JSON.stringify(f.db.prepare('SELECT * FROM inventory_presentation_contexts').all());assert.ok(!cache.includes('private-token'));assert.ok(!cache.includes('private-device-token'));
 }finally{f.db.close();}
});
test('a format barcode resolves outside visible products and follows the current catalog session', async () => {
 const f=await fixture();
 try {
  const code='2000000000127';
  const barcodeMaster=(itemId:string,allowSale=true)=>{
   const {masterRevision:_,...body}=f.data.master(itemId);
   body.formats=body.formats.map(format=>format.id==='pack'?{...format,barcode:code,allowSale}:format);
   return {...body,masterRevision:presentationRevision(body)};
  };
  f.setPages([f.data.page([barcodeMaster(id(7))])]);
  await f.client.prepare();
  const runtime={client:f.client,store:f.store};
  const match=await readSalePresentationBarcode(runtime,code);
  assert.equal(match?.master.itemId,id(7));
  assert.equal(match?.format.id,'pack');
  assert.equal(match?.format.factor,12);
  assert.equal(await readSalePresentationBarcode(runtime,'9999999999999'),null);

  f.setPages([f.data.page([barcodeMaster(id(7),false),barcodeMaster(id(8))])]);
  await f.client.prepare();
  assert.equal((await readSalePresentationBarcode(runtime,code))?.master.itemId,id(8));

  f.setPages([f.data.page([barcodeMaster(id(7)),barcodeMaster(id(8))])]);
  await f.client.prepare();
  await assert.rejects(readSalePresentationBarcode(runtime,code),/INVENTORY_PRESENTATION_BARCODE_AMBIGUOUS/);
 }finally{f.db.close();}
});

test('an explicit selection opens Unidad and Pack without adding Agua to Tickets', async () => {
 const f = await fixture();
 try {
  const source = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('POSInterface.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let handler: ts.Expression | undefined;
  function visit(node: ts.Node) {
   if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'handleProductClick'
       && node.initializer && ts.isCallExpression(node.initializer)) {
    handler = node.initializer.arguments[0];
   }
   ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(handler);
  const js = ts.transpileModule('const select=' + handler.getText(ast), {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const v3Operational = {};
  const agua = {id:id(7), name:'Agua', type:'PRODUCT', isInventoriable:true};
  for (let visit = 0; visit < 2; visit++) {
   f.setPages([f.data.page([f.data.master()])]);
   const client = createInventoryPresentationClient(f.options);
   let finishLoading!: () => void;
   const loading = new Promise<void>(resolve => { finishLoading = resolve; });
   const ready = loading.then(() => client.prepare()).then(() => true);
   let selected: typeof agua & {inventoryPresentationMaster: ReturnType<typeof f.data.master>} | undefined;
   let unitsAdded = 0;
   const bindings = {
    v3Operational, suppressProductInputUntilMs:0, rejectFormatQuickReturn:()=>false,
    knownSearchPresentations:{current:{scope:'test',itemIds:new Set()}}, presentationSearchScope:'test',
    retailPresentationSearch:{current:null},
    isMobileViewport:false, isWeightedProduct:()=>false, productHasRestaurantConfiguration:()=>false,
    isReturnMode:false, ensureSalesWithOpenZPermission:()=>true, articleFormatsEnabled:false,
    presentationPreparationRef:{current:{runtime:{client,store:f.store},ready,previewAllowed:true}},
    uiLifetime:{current:{capture:()=>()=>true}}, addContext:{current:v3Operational},
    isInventoryPresentationEligible, readPreparedSalePresentation, readSalePresentation,
    clearPresentationSelection:()=>{selected=undefined;},
    setPresentationSelection:(product:typeof selected)=>{selected=product;},
    addToCart:()=>{unitsAdded++;},
   };
   const select = new Function(...Object.keys(bindings), js + ';return select;')(...Object.values(bindings));
   const beforePreview = f.fault.queries;
   const preview = visit === 1 ? await client.previewMasters([id(7), id(8)]) : null;
   if (visit === 1) {
    assert.ok(preview);
    assert.equal(f.fault.queries-beforePreview, 1);
   }
   const queriesBefore = f.fault.queries;
   const pending = select(agua, preview, () => true);
   if (visit === 0) {
    await Promise.resolve();
    assert.equal(selected, undefined);
    assert.equal(unitsAdded, 0);
    finishLoading();
    await pending;
   } else {
    assert.deepEqual(selected?.inventoryPresentationMaster.formats.map(format => format.name), ['Unidad', 'Pack']);
    assert.equal(f.fault.queries, queriesBefore);
    assert.equal(await pending,true);
    let current = true;
    selected = undefined;
    const stale = select(agua, null, () => current);
    current = false;
    finishLoading();
    await ready;
    await stale;
    assert.equal(selected, undefined);
    assert.equal(unitsAdded,0);
    assert.equal(await select(agua, null, () => true),true);
   }
   assert.deepEqual(selected?.inventoryPresentationMaster.formats.map(format => format.name), ['Unidad', 'Pack']);
   assert.equal(unitsAdded, 0);
   await select({...agua,id:id(8)});
   assert.equal(unitsAdded, 1);
   client.cancel();
   assert.equal(readPreparedSalePresentation(preview, id(7)), null);
  }
 } finally {
  f.db.close();
 }
});
test('a local preview cannot confirm a stale revision while refresh is pending', async () => {
 const f = await fixture();
 try {
  await f.client.prepare();
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>(resolve => { release=resolve; });
  const entered = new Promise<void>(resolve => { started=resolve; });
  const {createPresentationRuntime} = await import('../services/inventoryPresentations/runtime');
  const runtime = createPresentationRuntime(() => f.data.authority, {
   sql: f.adapter.inventoryPresentationsSQL(), auth: f.options.auth, sessionId: () => id(600),
   fetchImpl: async (url, init) => {
    if (String(url).endsWith('/negotiate')) { started(); await wait; }
    return f.options.fetchImpl(url, init);
   },
  });
  f.setPages([f.data.page([f.data.master(id(7), 275)])]);
  const ready = runtime.client.prepare().then(() => true);
  await entered;
  const preview = await readSalePresentation(runtime, ready, id(7));
  assert.equal(preview?.formats[1].prices[0].price, 250);
  await assert.rejects(runtime.client.cached(), /PREPARATION_PENDING/);

  const source = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('POSInterface.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let handler: ts.Expression | undefined;
  function visit(node: ts.Node) {
   if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'confirmSalePresentation') handler=node.initializer;
   ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(handler);
  const js = ts.transpileModule('const confirm=' + handler.getText(ast), {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  let selection = { id:id(7), inventoryPresentationMaster:preview };
  let added = 0;
  let warning = '';
  const boundary = {};
  const bindings = {
   presentationPreparationRef:{current:{runtime, ready}}, presentationConfirmation:{current:null},
   uiLifetime:{current:{capture:()=>()=>true}}, v3Operational:boundary, addContext:{current:boundary},
   presentationTariff:{current:id(6)}, activeTariffId:id(6), readVerifiedSalePresentation,
   retailPresentationSearch:{current:null}, clearRetailFormatSearch:()=>{},
   setConfirmingPresentation:()=>{}, addSelectedPresentation:()=>{added++;},
   setPresentationSelection:(product:typeof selection)=>{selection=product;},
   setPresentationConfirmationMessage:(message:string)=>{warning=message;},
  };
  const confirm = new Function(...Object.keys(bindings), js + ';return confirm;')(...Object.values(bindings));
  const pending = confirm(selection, 'pack');
  await confirm(selection, 'pack');
  assert.equal(added, 0);
  release();
  await pending;
  assert.equal(added, 0);
  assert.match(warning, /precios cambiaron/);
  assert.equal(selection.inventoryPresentationMaster?.formats[1].prices[0].price, 275);
  await confirm(selection, 'pack');
  assert.equal(added, 1);
  const active = await runtime.client.cached();
  assert.ok(active);
  await runtime.store.deny(active.bindingKey);
  assert.equal(await runtime.client.previewMaster(id(7)), null);
 } finally {
  f.db.close();
 }
});
for(const mode of ['hash','context','cursor-loop','duplicate','foreign-tariff','master-revision','header','partial','redirect','401','403','404','500','network','timeout'])test(`download ${mode} keeps partial cache invisible and commercial data untouched`,async()=>{
 const f=await fixture();try{
  const before=f.state();let calls=0;
  f.options.fetchImpl=async(url:any,init:any)=>{
   calls++;const negotiate=String(url).endsWith('/negotiate');
   if(mode==='network')throw Error('network-offline');
   if(mode==='timeout')return new Promise((_resolve,reject)=>init.signal.addEventListener('abort',()=>reject(Error('timeout')),{once:true}));
   if(['401','403','404','500'].includes(mode))return new Response('{}',{status:Number(mode)});
   let value:any=negotiate?f.data.context:f.data.page([f.data.master()]);
   if(!negotiate){
    if(mode==='hash')value.checksum='b'.repeat(64);
    if(mode==='context')value.contextRevision='b'.repeat(64);
    if(mode==='cursor-loop')value=f.data.page([],id(6));
    if(mode==='duplicate')value=f.data.page([f.data.master(),f.data.master()]);
    if(mode==='foreign-tariff'){value.items[0].basePrices[0].tariffId=id(99);const {masterRevision:_,...body}=value.items[0];value.items[0].masterRevision=presentationRevision(body);value.checksum=presentationRevision(value.items);}
    if(mode==='master-revision'){value.items[0].formats[1].factor=2;value.checksum=presentationRevision(value.items);}
    if(mode==='partial')value={...value,unexpected:true};
   }
   const response=new Response(JSON.stringify(value),{headers:mode==='header'?{}:{'X-Clic-Inventory-Presentations':'1'}});
   if(mode==='redirect')Object.defineProperty(response,'redirected',{value:true});return response;
  };
  const client=createInventoryPresentationClient({...f.options,timeoutMs:5,maxPages:4});await assert.rejects(client.prepare());
  assert.equal(await f.store.active(await inventoryPresentationRevision({origin:f.data.authority.origin,scope})),null);
  assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='inventory_presentation_sessions'").get()&&Number((f.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='inventory_presentation_sessions'").get() as any).n)>0?(f.db.prepare('SELECT count(*) n FROM inventory_presentation_sessions').get() as any).n:0,0);
  assert.deepEqual(f.state(),before);assert.ok(calls<=4);
 }finally{f.db.close();}
});
test('binding/auth change and cancellation prevent publishing old response, with no implicit retry',async()=>{
 for(const mode of ['binding','revoke','cancel']){const f=await fixture();try{
  let release!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;});let started!:()=>void;const requestStarted=new Promise<void>(resolve=>{started=resolve;});
  f.options.fetchImpl=async()=>{started();await blocked;return new Response(JSON.stringify(f.data.context),{headers:{'X-Clic-Inventory-Presentations':'1'}});};
  const client=createInventoryPresentationClient(f.options),pending=client.prepare();await requestStarted;
  if(mode==='binding')f.data.authority.scope.deviceId='different-device';else if(mode==='revoke')f.revoke();else client.cancel();release();await assert.rejects(pending);
  assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='inventory_presentation_active'").get()&&Number((f.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='inventory_presentation_active'").get() as any).n)>0?(f.db.prepare('SELECT count(*) n FROM inventory_presentation_active').get() as any).n:0,0);
 }finally{f.db.close();}}
});
test('retained old revision survives new master and failed later download; batch lookup is one bounded SQL query',async()=>{
 const f=await fixture();try{
  await f.client.prepare();const old=await f.client.cached();assert.ok(old);const original=f.data.master();
  f.setPages([f.data.page([f.data.master(id(7),275)])]);await f.client.prepare();const current=await f.client.cached();assert.equal((await f.store.master(current!.bindingKey,id(7)))!.formats[1].prices[0].price,275);assert.deepEqual(await f.store.retained(old.contextKey,original.masterRevision),original);
  f.respond(url=>url.endsWith('/negotiate')?f.data.context:{bad:true});await assert.rejects(f.client.prepare());assert.equal((await f.store.master(current!.bindingKey,id(7)))!.formats[1].prices[0].price,275);
  const before=f.fault.queries;assert.equal(Object.keys(await f.store.masters(current!.bindingKey,[id(7),id(8)])).length,1);assert.equal(f.fault.queries-before,1);await assert.rejects(f.store.masters(current!.bindingKey,Array.from({length:201},(_,n)=>id(n+7))),/QUERY_LIMIT/);
  for(const sql of ["DELETE FROM inventory_presentation_masters","UPDATE inventory_presentation_masters SET content='{}'","INSERT OR REPLACE INTO inventory_presentation_masters SELECT context_key,master_revision,item_id,'{}' FROM inventory_presentation_masters LIMIT 1","DELETE FROM inventory_presentation_pages","DELETE FROM inventory_presentation_sessions"]){assert.throws(()=>f.db.exec(sql),/IMMUTABLE/);}
 }finally{f.db.close();}
});
test('publication fault rolls back pointer and retained rows; cache reopens offline without requests',async()=>{
 const f=await fixture();try{
  const port=f.adapter.inventoryPresentationsSQL();let inject=true;
  const store=new InventoryPresentationStore({...port,runTransaction:work=>port.runTransaction(tx=>work({...tx,executeAtomic:async statements=>{if(inject&&statements.some(s=>s.statement.startsWith('INSERT INTO inventory_presentation_active'))){inject=false;return tx.executeAtomic([...statements,{statement:'INSERT INTO missing_table VALUES(1)'}]);}return tx.executeAtomic(statements);}}))});
  const client=createInventoryPresentationClient({...f.options,store});await assert.rejects(client.prepare(),/missing_table/);
  const bindingKey=await inventoryPresentationRevision({origin:f.data.authority.origin,scope});assert.equal(await store.active(bindingKey),null);assert.equal((f.db.prepare('SELECT count(*) n FROM inventory_presentation_masters').get() as any).n,0);
  f.setPages([f.data.page([f.data.master()])]);await client.prepare();
  const reopened=new InventoryPresentationStore(f.adapter.inventoryPresentationsSQL()),offline=createInventoryPresentationClient({...f.options,store:reopened,fetchImpl:async()=>{throw Error('must not fetch');}});
  const cached=await offline.cached();assert.ok(cached);assert.equal((await reopened.master(cached.bindingKey,id(7)))!.formats[1].factor,12);
 }finally{f.db.close();}
});
test('current session and exact device credentials guard commercial transport without rewriting historical pairing expiry',()=>{
 const identity={erpSyncBaseUrl:'https://erp.invalid/api/sync',tenantId:scope.tenantId,terminalId:scope.terminalId,deviceId:scope.deviceId,syncToken:'secret'};
 const credentials:any={...identity,companyId:scope.companyId,storeId:scope.storeId,deviceToken:'private-device',deviceTokenSource:'ERP_REGISTER',authStatus:'AUTHENTICATED',syncTokenExpiresAt:'2099-01-01',deviceTokenExpiresAt:'2020-01-01'};
 const before=JSON.stringify(credentials),auth=capturePresentationAuth(()=>identity,()=>credentials);auth.assertCurrent();assert.equal(JSON.stringify(credentials),before);
 credentials.syncToken='rotated';assert.throws(()=>auth.assertCurrent(),/AUTH_REQUIRED|AUTH_CHANGED/);credentials.syncToken='secret';credentials.syncTokenExpiresAt='2020-01-01';assert.throws(()=>capturePresentationAuth(()=>identity,()=>credentials),/AUTH_REQUIRED/);
});
test('complete retained cache survives actual SQLite close/reopen while offline and changed scope cannot read it',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'clic-presentation-cache-')),file=join(directory,'pos.sqlite');let current:SQLite.Database|undefined;
 try{
  const f=await fixture(new SQLite(file));current=f.db;await f.client.prepare();const old=await f.client.cached();assert.ok(old);f.db.close();
  const g=await nativeFixture(new SQLite(file),false);current=g.db;const store=new InventoryPresentationStore(g.adapter.inventoryPresentationsSQL()),client=createInventoryPresentationClient({...f.options,store,fetchImpl:async()=>{throw Error('network-offline');}});
  assert.equal((await client.cached())!.contextKey,old.contextKey);assert.equal((await store.master(old.bindingKey,id(7)))!.formats[1].prices[0].price,250);
  f.data.authority.scope.warehouseId=id(99);await assert.rejects(client.cached(),/SCOPE_CHANGED/);assert.ok(await store.retained(old.contextKey,f.data.master().masterRevision));
 }finally{if(current?.open)current.close();rmSync(directory,{recursive:true,force:true});}
});
for(const at of [0,1,2,3])test(`each publication write ${at} rolls back all retained/cache-pointer effects`,async()=>{
 const f=await fixture();try{
  const bindingKey=await inventoryPresentationRevision({origin:f.data.authority.origin,scope}),sessionId=id(900+at);await f.store.begin(sessionId,bindingKey,f.data.authority.origin,f.data.context);await f.store.stage(sessionId,0,f.data.page([f.data.master()]));
  f.fault.failWrite=f.fault.writes+at;await assert.rejects(f.store.publish(sessionId,()=>{}),/injected-write/);
  assert.equal(await f.store.active(bindingKey),null);assert.equal((f.db.prepare('SELECT count(*) n FROM inventory_presentation_masters').get() as any).n,0);assert.equal((f.db.prepare('SELECT state FROM inventory_presentation_sessions WHERE id=?').get(sessionId) as any).state,'STAGING');
  assert.equal(f.documents('transactions').length,0);assert.equal(f.documents('nativeFiscalReservations').length,0);
 }finally{f.db.close();}
});
test('staging selection tamper cannot publish a valid but undelivered revision',async()=>{
 const f=await fixture();try{
  const bindingKey=await inventoryPresentationRevision({origin:f.data.authority.origin,scope}),sessionId=id(950);await f.store.begin(sessionId,bindingKey,f.data.authority.origin,f.data.context);await f.store.stage(sessionId,0,f.data.page([f.data.master()]));
  const foreign=f.data.master(id(7),275);f.db.prepare('UPDATE inventory_presentation_selection SET master_revision=?,content=? WHERE session_id=?').run(foreign.masterRevision,JSON.stringify(Object.fromEntries(Object.entries(foreign).sort())),sessionId);
  await assert.rejects(f.store.publish(sessionId,()=>{}),/CACHE_INVALID/);assert.equal(await f.store.active(bindingKey),null);assert.equal((f.db.prepare('SELECT count(*) n FROM inventory_presentation_masters').get() as any).n,0);
 }finally{f.db.close();}
});
for(const kind of ['warehouse','tariff','cancel','null-warehouse','null-tariff','null-cancel'])test(`cached ${kind} race is denied after lookup even without auth-token change`,async()=>{
 const f=await fixture();try{
  await f.client.prepare();let release!:()=>void,entered!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
  const original=f.store.active.bind(f.store);f.store.active=async key=>{const result=await original(key);entered();await blocked;return kind.startsWith('null-')?null:result;};
  const pending=f.client.cached();await started;
  if(kind.endsWith('warehouse'))f.data.authority.scope.warehouseId=id(99);else if(kind.endsWith('tariff'))f.data.authority.tariffIds=[id(99)];else f.client.cancel();
  release();await assert.rejects(pending,/CONTEXT_CHANGED/);
  assert.equal(f.documents('transactions').length,0);assert.equal((f.db.prepare('SELECT count(*) n FROM inventory_presentation_masters').get() as any).n,1);
 }finally{f.db.close();}
});
test('new presentation validators work in isolated Chrome83 API profile without Object.hasOwn or structuredClone',async()=>{
 const {spawnSync}=await import('node:child_process');const {authority,context,master}=fixtures();
 const source=`Object.hasOwn=undefined;globalThis.structuredClone=undefined;Object.defineProperty(globalThis.crypto,'randomUUID',{value:undefined});globalThis.fetch=()=>{throw Error('network forbidden');};const contract=await import(${JSON.stringify(new URL('../services/inventoryPresentations/contract.ts',import.meta.url).href)});const client=await import(${JSON.stringify(new URL('../services/inventoryPresentations/client.ts',import.meta.url).href)});await contract.validateInventoryPresentationMaster(${JSON.stringify(master())},{contextRevision:${JSON.stringify(context.contextRevision)}});await client.validatePresentationContext(${JSON.stringify(context)},${JSON.stringify(authority)});console.log('CHROME83_PROFILE_OK');`;
 const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',source],{encoding:'utf8',timeout:20000});assert.equal(child.status,0,child.stderr);assert.match(child.stdout,/CHROME83_PROFILE_OK/);
});
test('publication of 5000 masters reads bounded pages and selections and retains with one SQL projection',async()=>{
 const f=await fixture();try{
  const sessionId=id(990),bindingKey=await inventoryPresentationRevision({origin:f.data.authority.origin,scope});await f.store.begin(sessionId,bindingKey,f.data.authority.origin,f.data.context);
  for(let index=0;index<25;index++){const items=Array.from({length:200},(_,offset)=>f.data.master(id(10000+index*200+offset)));await f.store.stage(sessionId,index,f.data.page(items,index===24?null:items[199].itemId));}
  const port=f.adapter.inventoryPresentationsSQL();let maxRows=0,maxParameters=0,projection=0;
  const store=new InventoryPresentationStore({...port,runTransaction:work=>port.runTransaction(tx=>work({...tx,query:async<T>(statement:string,values:(string|number|null)[])=>{const rows=await tx.query<T>(statement,values);maxRows=Math.max(maxRows,rows.length);maxParameters=Math.max(maxParameters,values?.length||0);return rows;},executeAtomic:async statements=>{projection+=statements.filter(s=>s.statement.startsWith('INSERT OR IGNORE INTO inventory_presentation_masters')&&s.statement.includes(' SELECT ')).length;return tx.executeAtomic(statements);}}))});
  await store.publish(sessionId,()=>{});assert.equal(maxRows,200);assert.ok(maxParameters<=201);assert.equal(projection,1);assert.equal((f.db.prepare('SELECT count(*) n FROM inventory_presentation_masters').get() as any).n,5000);assert.equal((await store.active(bindingKey))!.sessionId,sessionId);
 }finally{f.db.close();}
});
test('authority revoked after publication writes rolls back retained masters and active pointer',async()=>{
 const f=await fixture();try{
  const sessionId=id(991),bindingKey=await inventoryPresentationRevision({origin:f.data.authority.origin,scope});await f.store.begin(sessionId,bindingKey,f.data.authority.origin,f.data.context);await f.store.stage(sessionId,0,f.data.page([f.data.master()]));
  const port=f.adapter.inventoryPresentationsSQL();let revoked=false;const store=new InventoryPresentationStore({...port,runTransaction:work=>port.runTransaction(tx=>work({...tx,executeAtomic:async statements=>{await tx.executeAtomic(statements);revoked=true;}}))});
  await assert.rejects(store.publish(sessionId,()=>{if(revoked)throw Error('AUTH_REVOKED');}),/AUTH_REVOKED/);assert.equal(await store.active(bindingKey),null);assert.equal((f.db.prepare('SELECT count(*) n FROM inventory_presentation_masters').get() as any).n,0);assert.equal((f.db.prepare('SELECT state FROM inventory_presentation_sessions WHERE id=?').get(sessionId) as any).state,'STAGING');
 }finally{f.db.close();}
});
test('online denial survives a new runtime and SQLite reopen offline; fresh successful negotiation clears only scoped availability',async()=>{
 const {createPresentationRuntime}=await import('../services/inventoryPresentations/runtime');
 const directory=mkdtempSync(join(tmpdir(),'clic-presentation-denial-')),file=join(directory,'pos.sqlite');let current:SQLite.Database|undefined;
 try{
  const f=await fixture(new SQLite(file));current=f.db;await f.client.prepare();const original=f.data.master(),cached=await f.client.cached();assert.ok(cached);
  const denied=createPresentationRuntime(()=>f.data.authority,{sql:f.adapter.inventoryPresentationsSQL(),auth:f.options.auth,sessionId:()=>id(998),fetchImpl:async()=>new Response('{}',{status:403})});await assert.rejects(denied.client.prepare());
  await assert.rejects(denied.client.cached(),/ERP_DENIED/);assert.deepEqual(await f.store.retained(cached.contextKey,original.masterRevision),original);assert.equal(f.documents('transactions').length,0);f.db.close();
  const g=await nativeFixture(new SQLite(file),false);current=g.db;const offline=createPresentationRuntime(()=>f.data.authority,{sql:g.adapter.inventoryPresentationsSQL(),auth:f.options.auth,sessionId:()=>id(999),fetchImpl:async()=>{throw Error('network offline');}});
  await assert.rejects(offline.client.cached(),/ERP_DENIED/);await assert.rejects(offline.client.prepare());await assert.rejects(offline.client.cached(),/ERP_DENIED/);
  const restored=createPresentationRuntime(()=>f.data.authority,{sql:g.adapter.inventoryPresentationsSQL(),auth:f.options.auth,sessionId:()=>id(1000),fetchImpl:async(url:any)=>new Response(JSON.stringify(String(url).endsWith('/negotiate')?f.data.context:f.data.page([original])),{headers:{'X-Clic-Inventory-Presentations':'1'}})});await restored.client.prepare();assert.ok(await restored.client.cached());assert.deepEqual(await restored.store.retained(cached.contextKey,original.masterRevision),original);assert.equal(g.documents('transactions').length,0);
 }finally{if(current?.open)current.close();rmSync(directory,{recursive:true,force:true});}
});
for(const status of [408,429,500,502,503,504])test(`temporary HTTP ${status} reuses only an authenticated complete cache without a durable denial`,async()=>{
 const {createPresentationRuntime}=await import('../services/inventoryPresentations/runtime');const f=await fixture();try{
  await f.client.prepare();const original=await f.client.cached();const runtime=createPresentationRuntime(()=>f.data.authority,{sql:f.adapter.inventoryPresentationsSQL(),auth:f.options.auth,sessionId:()=>id(1100+status),fetchImpl:async()=>new Response('{}',{status})});
  assert.deepEqual(await runtime.client.prepare(),f.data.context);assert.equal((await runtime.client.cached())!.sessionId,original!.sessionId);assert.equal((f.db.prepare('SELECT state FROM inventory_presentation_availability').get() as any).state,'READY');assert.equal(f.documents('transactions').length,0);
 }finally{f.db.close();}
});
for(const status of [429,503])test(`temporary HTTP ${status} without previous cache cannot enable presentations`,async()=>{
 const {createPresentationRuntime}=await import('../services/inventoryPresentations/runtime');const f=await fixture();try{
  const runtime=createPresentationRuntime(()=>f.data.authority,{sql:f.adapter.inventoryPresentationsSQL(),auth:f.options.auth,sessionId:()=>id(1200+status),fetchImpl:async()=>new Response('{}',{status})});await assert.rejects(runtime.client.prepare(),new RegExp(`HTTP_${status}`));assert.equal(await runtime.client.cached(),null);assert.equal((f.db.prepare('SELECT count(*) n FROM inventory_presentation_availability').get() as any).n,0);
 }finally{f.db.close();}
});
test('503 refresh preserves READY through physical SQLite reopen and offline restart',async()=>{
 const {createPresentationRuntime}=await import('../services/inventoryPresentations/runtime');const directory=mkdtempSync(join(tmpdir(),'clic-presentation-503-')),file=join(directory,'pos.sqlite');let current:SQLite.Database|undefined;
 try{
  const f=await fixture(new SQLite(file));current=f.db;await f.client.prepare();const initial=await f.client.cached();const runtime=createPresentationRuntime(()=>f.data.authority,{sql:f.adapter.inventoryPresentationsSQL(),auth:f.options.auth,sessionId:()=>id(1800),fetchImpl:async()=>new Response('{}',{status:503})});await runtime.client.prepare();assert.ok(await runtime.client.cached());f.db.close();
  const g=await nativeFixture(new SQLite(file),false);current=g.db;const restarted=createPresentationRuntime(()=>f.data.authority,{sql:g.adapter.inventoryPresentationsSQL(),auth:f.options.auth,sessionId:()=>id(1801),fetchImpl:async()=>{throw Error('network offline');}});await restarted.client.prepare();assert.equal((await restarted.client.cached())!.sessionId,initial!.sessionId);assert.equal((g.db.prepare('SELECT state FROM inventory_presentation_availability').get() as any).state,'READY');assert.equal(g.documents('transactions').length,0);
 }finally{if(current?.open)current.close();rmSync(directory,{recursive:true,force:true});}
});

function livePresentationAuth(){
 const identity={erpSyncBaseUrl:'https://erp.invalid/api/sync',tenantId:scope.tenantId,terminalId:scope.terminalId,deviceId:scope.deviceId,syncToken:'synthetic-session'};
 const credentials:any={...identity,companyId:scope.companyId,storeId:scope.storeId,deviceToken:'synthetic-device',deviceTokenSource:'ERP_REGISTER',authStatus:'AUTHENTICATED',syncTokenExpiresAt:'2099-01-01',deviceTokenExpiresAt:'2020-01-01'};
 return {credentials,auth:()=>capturePresentationAuth(()=>identity,()=>credentials)};
}
function presentationStartupEffect(bindings:Record<string,unknown>){
 const source=readFileSync(new URL('../components/POSInterface.tsx',import.meta.url),'utf8'),ast=ts.createSourceFile('POSInterface.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);const effects:ts.Expression[]=[];
 function visit(node:ts.Node){if(ts.isCallExpression(node)&&node.expression.getText(ast)==='useEffect'&&node.arguments[0]?.getText(ast).includes('runtime.client.prepare()'))effects.push(node.arguments[0]);ts.forEachChild(node,visit);}visit(ast);assert.equal(effects.length,1);
 const js=ts.transpileModule('const mount='+effects[0].getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 return new Function(...Object.keys(bindings),js+';return mount();')(...Object.values(bindings)) as (()=>void)|undefined;
}
test('actual POS startup effect handles a real expired session without synchronous escape, cache fallback or admission lease',async()=>{
 const {createPresentationRuntime}=await import('../services/inventoryPresentations/runtime'),f=await fixture(),live=livePresentationAuth();let cleanup:(()=>void)|undefined;
 try{
  await f.client.prepare();const before=f.state(),requests=f.requests.length,retained=JSON.stringify(f.db.prepare('SELECT * FROM inventory_presentation_active').all());live.credentials.syncTokenExpiresAt='2020-01-01';const credentialBytes=JSON.stringify(live.credentials);
  const errors:(string|null)[]=[],reference:{current:unknown}={current:null};let cacheReads=0,ready=0,runtime:ReturnType<typeof createPresentationRuntime>|undefined;
  const authority=()=>{live.auth();return JSON.parse(JSON.stringify(f.data.authority));};
  assert.doesNotThrow(()=>{cleanup=presentationStartupEffect({v3Operational:{},activeTerminalId:scope.terminalId,presentationConfigRef:{current:{terminals:[{id:scope.terminalId}]}},presentationAuthority:authority,presentationRuntimeRef:reference,presentationPreparationRef:{current:null},clearPresentationSelection:()=>{},setPresentationMasters:()=>{},setPresentationSelection:()=>{},setPresentationError:(e:string|null)=>errors.push(e),setPresentationReadyGeneration:()=>{ready++;},createPresentationRuntime:(readAuthority:()=>PresentationAuthority)=>{
   runtime=createPresentationRuntime(readAuthority,{sql:f.adapter.inventoryPresentationsSQL(),auth:live.auth,fetchImpl:f.options.fetchImpl,sessionId:()=>id(1900)});const active=runtime.store.active.bind(runtime.store);runtime.store.active=async key=>{cacheReads++;return active(key);};return runtime;
  }});});
  await new Promise<void>(resolve=>setImmediate(resolve));assert.match(errors.at(-1)||'',/INVENTORY_PRESENTATION_AUTH_REQUIRED/);assert.equal(reference.current,null);assert.equal(ready,0);assert.equal(cacheReads,0);assert.equal(f.requests.length,requests);assert.equal(JSON.stringify(live.credentials),credentialBytes);assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM inventory_presentation_active').all()),retained);assert.deepEqual(f.state(),before);assert.doesNotThrow(()=>assertPresentationAdmission(f.data.authority));
  // The rejected preparation must not poison a later valid session or leave a fence behind.
  live.credentials.syncTokenExpiresAt='2099-01-01';f.setPages([f.data.page([f.data.master()])]);assert.deepEqual(await runtime!.client.prepare(),f.data.context);assert.doesNotThrow(()=>assertPresentationAdmission(f.data.authority));
 }finally{cleanup?.();f.db.close();}
});
for(const reason of ['session','scope','cancel'])test(`runtime ${reason} denial after request releases its admission and never publishes or reads cached masters`,async()=>{
 const {createPresentationRuntime}=await import('../services/inventoryPresentations/runtime'),f=await fixture(),live=livePresentationAuth();let release!:()=>void,started!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{started=resolve;});
 try{
  const expected=JSON.parse(JSON.stringify(f.data.authority)),runtime=createPresentationRuntime(()=>{live.auth();return JSON.parse(JSON.stringify(f.data.authority));},{sql:f.adapter.inventoryPresentationsSQL(),auth:live.auth,sessionId:()=>id(1901),fetchImpl:async(url:any,init:any)=>{started();await blocked;return f.options.fetchImpl(url,init);}});let cacheReads=0;const active=runtime.store.active.bind(runtime.store);runtime.store.active=async key=>{cacheReads++;return active(key);};const before=f.state(),pending=runtime.client.prepare();assert.throws(()=>assertPresentationAdmission(expected),/PREPARATION_PENDING/);await entered;
  if(reason==='session')live.credentials.syncTokenExpiresAt='2020-01-01';else if(reason==='scope')f.data.authority.scope.warehouseId=id(99);else runtime.client.cancel();release();await assert.rejects(pending,/AUTH_REQUIRED|CONTEXT_CHANGED/);
  assert.doesNotThrow(()=>assertPresentationAdmission(expected));assert.equal(cacheReads,0);assert.equal((f.db.prepare('SELECT count(*) n FROM inventory_presentation_active').get() as any).n,0);assert.deepEqual(f.state(),before);
 }finally{release?.();f.db.close();}
});
