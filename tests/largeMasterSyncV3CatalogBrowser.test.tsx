import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LARGE_MASTER_SYNC_V3_SCHEMA_SQL } from '../services/db/LargeMasterSyncV3Schema';
import { LargeMasterSyncV3SqliteStore } from '../services/db/LargeMasterSyncV3SqliteStore';
import { LargeMasterSyncV3CatalogRead, useV3CatalogBrowser } from '../services/sync/LargeMasterSyncV3CatalogRead';
import { v3BindingKey, v3InventoryBaselineKey } from '../services/sync/LargeMasterSyncV3OperationalSession';
import { v3ErpStockDisplay, v3ErpStockDisplayScope } from '../services/sync/LargeMasterSyncV3ErpStockDisplay';
import { createV3CatalogView } from '../services/sync/LargeMasterSyncV3CatalogView';
import CatalogManager, { V3CatalogPageView } from '../components/LargeMasterSyncV3CatalogManager';
import { getInitialConfig } from '../constants';
import { applyTerminalConfigSnapshot } from '../utils/terminalConfigSnapshot';
import type { BusinessConfig, Warehouse } from '../types';

const version = { syncId: 'S', syncVersion: 2, contractVersion: 2 };
const identity = { tenantId: 'tenant', terminalId: 'erp-terminal', deviceId: 'device',
  syncToken: 'bound-token', erpSyncBaseUrl: 'https://erp.example.test/api/sync' };
const origin = 'https://railway.example.test';
function fixture(size = 260) {
  const sql = new DatabaseSync(':memory:'); sql.exec(LARGE_MASTER_SYNC_V3_SCHEMA_SQL);
  sql.exec("CREATE TABLE documents(collection_name TEXT,doc_id TEXT,data TEXT);");
  const binding = v3BindingKey(identity, origin);
  sql.exec("INSERT INTO sync_v3_sessions(sync_id,sync_version,schema_version,contract_version,status,manifest_json,created_at,updated_at) VALUES('S',2,3,2,'ACTIVE','{}','now','now'); UPDATE master_v3_state SET active_sync_id='S',active_version=2;");
  sql.prepare('INSERT INTO master_v3_operational_owner VALUES(1,?,?,?)').run('S',2,binding);
  sql.exec("INSERT INTO master_v3_inventory_state VALUES(1,'S',2,4,'C','now');");
  sql.prepare('INSERT INTO master_v3_tariffs VALUES(?,?,?,?,?,?,?)').run(2,'T','T','Tariff','DOP',1,JSON.stringify({id:'T',taxIncluded:true}));
  sql.prepare('INSERT INTO master_v3_tariffs VALUES(?,?,?,?,?,?,?)').run(2,'OTHER','OTHER','Other','DOP',1,JSON.stringify({id:'OTHER',taxIncluded:false}));
  const insert = sql.prepare('INSERT INTO master_v3_articles(sync_version,article_id,sku,description,article_type,taxable,tax_ids_json,category_id,active,sellable,record_json) VALUES(?,?,?,?,?,0,?,?,?,?,?)');
  sql.exec('BEGIN');
  for(let i=0;i<size;i++) insert.run(2,`P${String(i).padStart(6,'0')}`,`REF${i}`,i===0?'Literal %_ product':`Product ${i}`,
    i===0?'KIT':'PRODUCT','[]',i%3===0?null:i%3===1?'':'ERP-category',i===0?0:1,i===0?0:1,'invalid JSON deliberately');
  sql.exec('COMMIT');
  insert.run(1,'P000001','OLD','Old version','PRODUCT','[]',null,1,1,'{}');
  sql.prepare('INSERT INTO master_v3_prices(sync_version,article_id,tariff_id,price) VALUES(?,?,?,?)').run(2,'P000000','T',0);
  sql.prepare('INSERT INTO master_v3_prices(sync_version,article_id,tariff_id,price) VALUES(?,?,?,?)').run(2,'P000001','OTHER',999);
  sql.exec("INSERT INTO master_v3_barcodes(sync_version,barcode,article_id) VALUES(2,'CODE-unique','P000000'),(2,'CODE-second','P000000'),(1,'OLD-code','P000001');");
  sql.prepare('INSERT INTO master_v3_inventory_balances VALUES(?,?,?,?,?,?)').run('P000000','W',3,2,1,'now');
  sql.prepare('INSERT INTO master_v3_inventory_balances VALUES(?,?,?,?,?,?)').run('P000001','OTHER',999,0,0,'now');
  const baseline=v3InventoryBaselineKey(binding,{...version,tariffId:'T',taxIncluded:true,inventoryVersion:4,inventoryCursor:'C'});
  for(const [id,base,warehouse,qty] of [['good',baseline,'W',2],['old','old','W',99],['other',baseline,'OTHER',99]] as const)
    sql.prepare('INSERT INTO documents VALUES(?,?,?)').run('inventoryLedger',id,JSON.stringify({productId:'P000000',warehouseId:warehouse,v3InventoryBaseline:base,qtyIn:qty,qtyOut:0}));
  const queries: {sql:string;params:unknown[];length:number}[]=[]; let writes=0; let hook: (()=>void)|undefined;
  const bridge = {query:async(query:string,params:unknown[]=[])=>{ const values=sql.prepare(query).all(...params as any[]);
    queries.push({sql:query,params,length:values.length}); hook?.(); return {values}; },
    execute:async()=>{writes++;throw Error('write forbidden');},run:async()=>{writes++;throw Error('write forbidden');}};
  const store=new LargeMasterSyncV3SqliteStore(()=>bridge,async()=>{writes++;throw Error('write lock forbidden');});
  let currentIdentity={...identity};
  const context={config:{terminals:[{id:'local',config:{erpTerminalId:'erp-terminal',currentDeviceId:'device',
    pricing:{defaultTariffId:'T'},inventoryScope:{defaultSalesWarehouseId:'W'}}}],tariffs:[]} as unknown as BusinessConfig,
    terminalId:'local',warehouses:[{id:'W',name:'Warehouse'}] as Warehouse[]};
  const deps={enabled:true,store,readIdentity:()=>currentIdentity,downloadOrigin:()=>origin};
  const request={tariffId:'T',warehouseId:'W',inventoryVersion:4,inventoryCursor:'C'};
  return {sql,store,queries,context,deps,request,writes:()=>writes,setIdentity:()=>{currentIdentity={...identity,deviceId:'other'};},
    hook:(callback?:()=>void)=>{hook=callback;}};
}

// Counts include inventory snapshot + anchor reads and both owner/context fences in the current baseline.
test('tariff filter uses the selected prices, includes zero and respects scope and pagination', async () => {
  const f = fixture();
  try {
    const pricing = f.context.config.terminals[0].config.pricing!;
    pricing.allowedTariffIds = ['T', 'OTHER'];
    const reader = await LargeMasterSyncV3CatalogRead.open(() => f.context, f.deps);
    const general = await reader.page({ limit: 1 }, 'T');
    assert.equal(general.total, 260);
    assert.equal(general.filteredTotal, 1);
    assert.equal(general.nextCursor, null);
    assert.deepEqual(general.rows.map(({ id, price, balance }) => [id, price, balance]), [['P000000', 0, 2]]);
    const other = await reader.page({ query: 'REF1' }, 'OTHER');
    assert.equal(other.filteredTotal, 1);
    assert.deepEqual(other.rows.map(({ id, price }) => [id, price]), [['P000001', 999]]);
    assert.equal((await reader.page({ afterId: 'P000001' }, 'OTHER')).rows.length, 0);
    await assert.rejects(reader.page({}, 'FOREIGN'), { code: 'SYNC_V3_TARIFF_UNAVAILABLE' });
    assert.equal((await reader.page({})).filteredTotal, 260);
    pricing.allowedTariffIds = ['T'];
    await assert.rejects(reader.page({}, 'OTHER'), { code: 'SYNC_V3_CATALOG_CONTEXT_CHANGED' });
    assert.equal(f.writes(), 0);
  } finally { f.sql.close(); }
});

test('real SQLite keyset pages all 260 including inactive/unpriced/advanced; bridge never returns 101',async()=>{
  const f=fixture();try {let afterId:string|null=null;const ids:string[]=[];
    do {const start=f.queries.length;const page=await f.store.readAdministrativeCatalogPage(version,{...f.request,afterId,limit:100});
      assert.equal(page.total,260);assert.equal(page.filteredTotal,260);assert.equal(f.queries.length-start,6);
      ids.push(...page.rows.map(row=>row.id));afterId=page.nextCursor;
      if(ids.length===100){assert.equal(page.rows[0].active,false);assert.equal(page.rows[0].sellable,false);
        assert.equal(page.rows[0].type,'KIT');assert.equal(page.rows[0].price,0);assert.equal(page.rows[0].balance,0);
        assert.equal(page.rows[1].price,null);assert.equal(page.rows[1].balance,null);}
    }while(afterId);
    assert.equal(new Set(ids).size,260);assert.equal(ids.length,260);
    assert.ok(f.queries.every(row=>row.length<=100));assert.equal(f.writes(),0);
  }finally{f.sql.close();}
});
test('literal searches and scoped barcode EXISTS share filtered count, NONE includes null/empty and no duplicate',async()=>{
  const f=fixture();try {
    for(const query of ['%_','CODE-','REF0']){const page=await f.store.readAdministrativeCatalogPage(version,{...f.request,query});
      assert.equal(page.filteredTotal,1);assert.equal(page.rows.length,1);assert.equal(page.rows[0].id,'P000000');}
    for(const query of ["' OR 1=1 --",'OLD-code']){const page=await f.store.readAdministrativeCatalogPage(version,{...f.request,query});assert.equal(page.filteredTotal,0);}
    const none=await f.store.readAdministrativeCatalogPage(version,{...f.request,category:'NONE',limit:100});
    assert.equal(none.filteredTotal,174);assert.ok(none.rows.every(row=>!row.categoryId?.trim()));
    await assert.rejects(f.store.readAdministrativeCatalogPage(version,{...f.request,tariffId:'missing'}),{code:'SYNC_V3_TARIFF_UNAVAILABLE'});
  }finally{f.sql.close();}
});
test('53000 articles and 53000 native codes use uncorrelated actual COUNT/PAGE plans and bounded transfers',async()=>{
  const f=fixture(53000);try {
    f.sql.exec('DELETE FROM master_v3_barcodes WHERE sync_version=2;BEGIN');
    const insert=f.sql.prepare('INSERT INTO master_v3_barcodes(sync_version,barcode,article_id) VALUES(2,?,?)');
    for(let i=0;i<53000;i++)insert.run(`BAR-${i}`,`P${String(i).padStart(6,'0')}`);
    f.sql.exec('COMMIT');
    for(const [query,expected] of [['absent-code',0],['BAR-',53000]] as const){
      const start=f.queries.length;
      const page=await f.store.readAdministrativeCatalogPage(version,{...f.request,query,limit:500});
      assert.equal(page.total,53000);assert.equal(page.filteredTotal,expected);assert.equal(page.rows.length,Math.min(expected,100));
      assert.equal(f.queries.length-start,expected?6:5);assert.equal(page.nextCursor,expected?'P000099':null);
      for(const generated of f.queries.slice(start).filter(row=>row.sql.includes('AS filteredTotal')||row.sql.includes('SELECT a.article_id AS id'))){
        const plan=f.sql.prepare('EXPLAIN QUERY PLAN '+generated.sql).all(...generated.params as any[]);
        assert.ok(!plan.some(row=>String(row.detail).includes('CORRELATED')));
        assert.match(generated.sql,/c.sync_version = \? AND instr/);
        const inner=generated.sql.slice(generated.sql.indexOf('SELECT c.article_id'),generated.sql.indexOf('instr(lower(c.barcode)')+30);
        assert.doesNotMatch(inner,/a\.(?:sync_version|article_id)/);
      }
    }
    assert.ok(f.queries.every(row=>row.length<=100));
    assert.ok(f.queries.every(row=>Buffer.byteLength(JSON.stringify(row))<65536));assert.equal(f.writes(),0);
  }finally{f.sql.close();}
});
test('shared generated membership predicate preserves aliases/version/literal/category/cursor semantics',async()=>{
  const f=fixture();try {
    const cases=['','absent','product','REF','CODE-','code-unique','OLD-code','%','_','%_',"'","' OR 1=1 --"];
    for(const query of cases)for(const category of ['ALL','NONE'] as const)for(const afterId of [null,'P000025']){
      const normalized=query.trim().toLowerCase();
      const expected=Array.from({length:260},(_,i)=>({id:`P${String(i).padStart(6,'0')}`,name:i===0?'Literal %_ product':`Product ${i}`,sku:`REF${i}`,none:i%3!==2}))
        .filter(row=>(category==='ALL'||row.none)&&(!normalized||row.name.toLowerCase().includes(normalized)
          ||row.sku.toLowerCase().includes(normalized)||(row.id==='P000000'&&['CODE-unique','CODE-second'].some(code=>code.toLowerCase().includes(normalized)))));
      const remaining=expected.filter(row=>row.id>(afterId||''));
      const result=await f.store.readAdministrativeCatalogPage(version,{...f.request,query,category,afterId,limit:25});
      assert.equal(result.filteredTotal,expected.length);assert.deepEqual(result.rows.map(row=>row.id),remaining.slice(0,25).map(row=>row.id));
      assert.equal(result.nextCursor,remaining.length>25?remaining[24].id:null);
    }
    assert.equal(f.writes(),0);
  }finally{f.sql.close();}
});
test('cached reader validates native tariff even with empty legacy tariffs; batches exact-baseline delta and fences owner',async()=>{
  const f=fixture();try {const reader=await LargeMasterSyncV3CatalogRead.open(()=>f.context,f.deps);assert.equal(f.queries.length,8);
    const start=f.queries.length;const page=await reader.page({limit:25});assert.equal(f.queries.length-start,15);
    assert.equal(page.rows[0].balance,2);assert.equal(page.rows[1].balance,null);assert.equal(f.writes(),0);
    const emptyStart=f.queries.length;assert.equal((await reader.page({query:'absent'})).rows.length,0);
    assert.equal(f.queries.length-emptyStart,13);
    f.sql.exec("UPDATE master_v3_operational_owner SET binding='foreign'");
    await assert.rejects(reader.page({}),{code:'SYNC_V3_CATALOG_VERSION_CHANGED'});
  }finally{f.sql.close();}
});
test('native tariff active exact-version boolean required, no substitute; true and false preserve baseline',async()=>{
  for(const taxIncluded of [true,false]) {const f=fixture();try {
    f.sql.prepare('UPDATE master_v3_tariffs SET record_json=? WHERE tariff_id=?').run(JSON.stringify({id:'T',taxIncluded}),'T');
    const reader=await LargeMasterSyncV3CatalogRead.open(()=>f.context,f.deps);await reader.page({});
    const delta=f.queries.find(row=>row.sql.includes("collection_name = 'inventoryLedger'"));
    assert.equal(delta?.params[0],v3InventoryBaselineKey(v3BindingKey(identity,origin),{...version,tariffId:'T',taxIncluded,inventoryVersion:4,inventoryCursor:'C'}));
  }finally{f.sql.close();}}
  for(const mutation of ["UPDATE master_v3_tariffs SET active=0 WHERE tariff_id='T'",
    "DELETE FROM master_v3_tariffs WHERE tariff_id='T'", "UPDATE master_v3_tariffs SET record_json='{\"taxIncluded\":\"false\"}' WHERE tariff_id='T'"]) {
    const f=fixture();try {if(mutation.startsWith('DELETE'))f.sql.exec("DELETE FROM master_v3_prices WHERE tariff_id='T'");
      f.sql.exec(mutation);await assert.rejects(LargeMasterSyncV3CatalogRead.open(()=>f.context,f.deps),{code:'SYNC_V3_TARIFF_UNAVAILABLE'});
      assert.equal(f.writes(),0);
    }finally{f.sql.close();}
  }
});
test('identity/config/inventory changes during native read reject before publishing; OFF does zero reads',async()=>{
  const f=fixture();try {
    await assert.rejects(LargeMasterSyncV3CatalogRead.open(()=>f.context,{...f.deps,enabled:false}),{code:'SYNC_V3_CANDIDATE_DISABLED'});
    assert.equal(f.queries.length,0);
    const reader=await LargeMasterSyncV3CatalogRead.open(()=>f.context,f.deps);
    f.hook(()=>{if(f.queries.at(-1)?.sql.includes('SELECT a.article_id AS id')){f.hook();f.sql.exec("UPDATE master_v3_inventory_state SET cursor='new'");}});
    await assert.rejects(reader.page({}),{code:'SYNC_V3_CATALOG_VERSION_CHANGED'});
    f.sql.exec("UPDATE master_v3_inventory_state SET cursor='C'");f.context.config.terminals[0].config.pricing!.defaultTariffId='different';
    await assert.rejects(reader.page({}),{code:'SYNC_V3_CATALOG_CONTEXT_CHANGED'});
    f.context.config.terminals[0].config.pricing!.defaultTariffId='T';f.setIdentity();
    await assert.rejects(reader.page({}));assert.equal(f.writes(),0);
  }finally{f.sql.close();}
});
test('missing cached context/runtime and native SQL error are errors, runtime rollover is fenced',async()=>{
  for(const mode of ['context','runtime','rollover','sql']) {const f=fixture();try {
    if(mode==='context'){f.context.terminalId='missing';await assert.rejects(LargeMasterSyncV3CatalogRead.open(()=>f.context,f.deps),{code:'SYNC_V3_CATALOG_CONTEXT_REQUIRED'});continue;}
    if(mode==='runtime'){f.sql.exec('UPDATE master_v3_state SET active_sync_id=NULL,active_version=NULL');
      await assert.rejects(LargeMasterSyncV3CatalogRead.open(()=>f.context,f.deps),{code:'SYNC_V3_CATALOG_NOT_READY'});continue;}
    const reader=await LargeMasterSyncV3CatalogRead.open(()=>f.context,f.deps);
    f.hook(()=>{if(f.queries.at(-1)?.sql.includes('SELECT a.article_id AS id')) {f.hook();
      if(mode==='sql')throw Error('injected readonly SQL failure');
      f.sql.exec('UPDATE master_v3_state SET active_version=3');}});
    const view=createV3CatalogView();await view.load(()=>reader.page({}));
    assert.equal(view.getSnapshot().status,'error');assert.equal(view.getSnapshot().page,undefined);
    assert.equal(f.writes(),0);
  }finally{f.sql.close();}}
});
test('real view and rendered component distinguish loading/error/zero/filtered/unknown, fence stale and unsubscribe',async()=>{
  const f=fixture();try {const page=await f.store.readAdministrativeCatalogPage(version,{...f.request});
    const render=(state:any)=>renderToStaticMarkup(<V3CatalogPageView state={state}/>);
    assert.match(render({status:'loading'}),/role="status"/);assert.match(render({status:'error',error:'disk'}),/role="alert"/);
    assert.doesNotMatch(render({status:'error',error:'disk'}),/Todos \(0\)/);
    assert.match(render({status:'ready',page}),/Sin precio/);assert.doesNotMatch(render({status:'ready',page}),/Desconocido/);assert.match(render({status:'ready',page}),/<td>0<\/td>/);
    assert.match(render({status:'ready',page:{...page,total:0,rows:[]}}),/está vacío/);
    assert.match(render({status:'ready',page:{...page,filteredTotal:0,rows:[]}}),/Sin resultados/);
    const view=createV3CatalogView();let release!:(value:typeof page)=>void;
    const old=view.load(()=>new Promise(resolve=>{release=resolve;}));view.cancel();
    await view.load(async()=>({...page,rows:[]}));release(page);await old;assert.equal(view.getSnapshot().page?.rows.length,0);
    let callbacks=0;let stopB=()=>{};const stopA=view.subscribe(()=>stopB());stopB=view.subscribe(()=>callbacks++);
    view.cancel();assert.equal(callbacks,0);stopA();
    const markup=renderToStaticMarkup(<CatalogManager {...f.context} onClose={()=>{}}/>);
    assert.match(markup,/Maestro de Artículos/);assert.doesNotMatch(markup,/Editar|Eliminar|Guardar|Importar/);
    assert.equal(useV3CatalogBrowser(false,'ERP_ACTIVE'),false);
    for(const kind of ['LAN','LOCAL','ERP_CLIENT','UNBOUND'])assert.equal(useV3CatalogBrowser(true,kind),false);
    assert.equal(useV3CatalogBrowser(true,'ERP_ACTIVE'),true);
  }finally{f.sql.close();}
});


test('classification filters combine in SQLite before count and keyset page, preserving warehouse stock', async () => {
  const f=fixture();
  try {
    f.sql.prepare("UPDATE master_v3_articles SET family_id=?,category_id=?,record_json=? WHERE sync_version=2 AND article_id=?")
      .run('F','C',JSON.stringify({departmentId:'D',sectionId:'S',brandId:'B'}),'P000000');
    f.sql.prepare("UPDATE master_v3_inventory_balances SET qty_on_hand=12,qty_reserved=3,qty_committed=2 WHERE item_id='P000000' AND warehouse_id='W'").run();
    const filters={departmentId:'D',sectionId:'S',familyId:'F',brandId:'B',categoryId:'C'};
    for(const key of Object.keys(filters) as Array<keyof typeof filters>) {
      const page=await f.store.readAdministrativeCatalogPage(version,{...f.request,[key]:filters[key]});
      assert.equal(page.filteredTotal,1); assert.equal(page.rows[0].id,'P000000');
    }
    const page=await f.store.readAdministrativeCatalogPage(version,{...f.request,...filters});
    assert.equal(page.filteredTotal,1); assert.equal(page.rows[0].stock,12); assert.equal(page.rows[0].balance,7);
    const empty=await f.store.readAdministrativeCatalogPage(version,{...f.request,...filters,brandId:'missing'});
    assert.equal(empty.filteredTotal,0); assert.equal(empty.rows.length,0);
    const reader=await LargeMasterSyncV3CatalogRead.open(()=>f.context,f.deps);
    assert.equal((await reader.page({...filters})).rows[0].stock,14);
    assert.equal(f.writes(),0);
  } finally {f.sql.close();}
});

test('five administrative IDs remain distinct from SKU/ERP category and filter before bounded count/keyset',async()=>{
 const f=fixture();try{
  const filters={departmentId:'DEPT-ID',sectionId:'SECTION-ID',familyId:'FAMILY-ID',brandId:'BRAND-ID',posCategoryId:'pos-id'};
  const update=f.sql.prepare('UPDATE master_v3_articles SET description=?,family_id=?,category_id=?,pos_category_id=?,record_json=? WHERE sync_version=2 AND article_id=?');
  for(let n=0;n<65;n++)update.run('Agua Dasani',filters.familyId,'ERP-CATEGORY',filters.posCategoryId,JSON.stringify({departmentId:filters.departmentId,sectionId:filters.sectionId,brandId:filters.brandId}),`P${String(n).padStart(6,'0')}`);
  for(const key of Object.keys(filters) as Array<keyof typeof filters>){const page=await f.store.readAdministrativeCatalogPage(version,{...f.request,[key]:filters[key],limit:25});assert.equal(page.filteredTotal,65);assert.equal(page.rows.length,25);}
  const ids:string[]=[];let afterId:string|null=null;do{
   const page=await f.store.readAdministrativeCatalogPage(version,{...f.request,...filters,query:'agua',afterId,limit:25});assert.equal(page.total,260);assert.equal(page.filteredTotal,65);assert.ok(page.rows.length<=25);
   assert.ok(page.rows.every(row=>row.id!==row.sku&&row.name==='Agua Dasani'&&row.categoryId==='ERP-CATEGORY'&&Object.entries(filters).every(([key,value])=>(row as any)[key]===value)));ids.push(...page.rows.map(row=>row.id));afterId=page.nextCursor;
  }while(afterId);assert.equal(new Set(ids).size,65);
  assert.equal((await f.store.readAdministrativeCatalogPage(version,{...f.request,...filters,posCategoryId:'  POS-ID  '})).filteredTotal,65);
  assert.equal((await f.store.readAdministrativeCatalogPage(version,{...f.request,categoryId:'ERP-CATEGORY'})).filteredTotal,65);
  assert.equal((await f.store.readAdministrativeCatalogPage(version,{...f.request,categoryId:'pos-id'})).filteredTotal,0);
  assert.equal((await f.store.readAdministrativeCatalogPage(version,{...f.request,posCategoryId:'ERP-CATEGORY'})).filteredTotal,0);
  assert.equal((await f.store.readAdministrativeCatalogPage(version,{...f.request,...filters,departmentId:'dept-id'})).filteredTotal,0,'D/S/F/B IDs retain exact case');
  const reader=await LargeMasterSyncV3CatalogRead.open(()=>f.context,f.deps);assert.equal((await reader.page({posCategoryId:'pos-id'})).filteredTotal,65);
  assert.equal((await reader.page({posCategoryId:'REF0'})).filteredTotal,0);assert.equal(f.writes(),0);assert.ok(f.queries.every(row=>row.length<=100));
 }finally{f.sql.close();}
});

test('matches a POS category key or exact UUID and displays its synchronized label', async () => {
  const f = fixture(4);
  try {
    const uuid = '58b57216-a283-42d0-8da7-de60560a5d0b';
    const otherUuid = '60b57216-a283-42d0-8da7-de60560a5d0b';
    const update = f.sql.prepare('UPDATE master_v3_articles SET sku=?, category_id=?, pos_category_id=?, pos_category_key=?, pos_category_label=? WHERE sync_version=2 AND article_id=?');
    update.run('QA2696POS01', 'ERP-CATEGORY', uuid, 'bebidas', 'Bebidas', 'P000001');
    update.run('ALT', null, otherUuid, 'bebidas', 'Bebidas', 'P000002');
    update.run('UUID-LOOKALIKE', null, '', uuid, uuid, 'P000003');

    const reader = await LargeMasterSyncV3CatalogRead.open(() => f.context, f.deps);
    const page = await reader.page({ query: 'QA2696POS01', posCategoryId: '  Bebidas  ' });
    assert.equal(page.filteredTotal, 1);
    assert.equal(page.rows[0].posCategoryId, uuid);
    assert.equal(page.rows[0].posCategoryLabel, 'Bebidas');
    assert.equal(page.rows[0].categoryId, 'ERP-CATEGORY');
    assert.deepEqual((await reader.page({ posCategoryId: uuid.toUpperCase() })).rows.map(row => row.sku), ['QA2696POS01']);
    assert.equal((await reader.page({ posCategoryId: 'ERP-CATEGORY' })).filteredTotal, 0);
    assert.equal((await f.store.readAdministrativeCatalogPage(version, {
      ...f.request, posCategoryId: 'Bebidas', operationalCategoryKeys: [otherUuid],
    })).rows[0].sku, 'ALT');
    const markup = renderToStaticMarkup(<V3CatalogPageView state={{ status: 'ready', page }}/>);
    assert.match(markup, /QA2696POS01 · POS: Bebidas/);
    assert.equal(f.writes(), 0);
  } finally { f.sql.close(); }
});

test('MS0001 displays 50 from ERP after refresh without adopting SQLite inventory or adding the local ledger', async () => {
  const f = fixture();
  try {
    const terminal = f.context.config.terminals[0];
    Object.assign(terminal.config, { erpBinding: { tenantId: identity.tenantId, companyId: 'mykon', storeId: 'mega-centro' } });
    f.sql.exec("UPDATE master_v3_articles SET sku='MS0001' WHERE sync_version=2 AND article_id='P000002'");
    const reader = await LargeMasterSyncV3CatalogRead.open(() => f.context, f.deps);
    const initial = (await reader.page({ query: 'MS0001' })).rows[0];
    assert.equal(initial.stock, null);
    assert.equal(initial.balance, null);
    assert.equal(initial.stockSource, undefined);
    const scope = v3ErpStockDisplayScope(terminal, identity.tenantId, v3BindingKey(identity, origin), version)!;
    await v3ErpStockDisplay.refresh(async () => scope, async () => ({
      version: 1, cursor: 'erp-count', balances: [
        { item_id: 'P000002', warehouse_id: 'W', qty_on_hand: 50, qty_reserved: 0, qty_committed: 0, updated_at: 'now' },
        { item_id: 'P000002', warehouse_id: 'OTHER', qty_on_hand: 99, qty_reserved: 0, qty_committed: 0, updated_at: 'now' },
        { item_id: 'P000000', warehouse_id: 'W', qty_on_hand: 0, qty_reserved: 0, qty_committed: 0, updated_at: 'now' },
      ],
    }));
    const start = f.queries.length;
    const updatedPage = await reader.page({ query: 'MS0001' });
    const updated = updatedPage.rows[0];
    assert.deepEqual([updated.stock, updated.balance, updated.stockSource], [50, 50, 'ERP']);
    assert.deepEqual(
      (({ stock, balance, stockSource }) => [stock, balance, stockSource])((await reader.page({ query: 'REF0' })).rows[0]),
      [0, 0, 'ERP'],
    );
    assert(!f.queries.slice(start).some(query => query.sql.includes("collection_name = 'inventoryLedger'")));
    assert.match(renderToStaticMarkup(<V3CatalogPageView state={{ status: 'ready', page: updatedPage }} />), /50.*ERP/);
    assert.equal(f.writes(), 0);
    assert.equal((await f.store.getInventoryAuthority())?.cursor, 'C');

    terminal.config.erpBinding!.companyId = 'other-company';
    await assert.rejects(reader.page({ query: 'MS0001' }), {code:'SYNC_V3_CATALOG_CONTEXT_CHANGED'});
    const foreign = await LargeMasterSyncV3CatalogRead.open(() => f.context, f.deps);
    assert.equal((await foreign.page({ query: 'MS0001' })).rows[0].stockSource, undefined);
  } finally { f.sql.close(); }
});

test('ERP stock uses the selected warehouse ID when Caja 6 receives a separate inventory-local alias', async () => {
  const f = fixture();
  try {
    const terminal = f.context.config.terminals[0];
    const rawWarehouse = { id: 'W', name: 'Almacén Central', inventory_local_id: 'central-alias' };
    const normalized = applyTerminalConfigSnapshot(getInitialConfig('Supermercado'), {
      terminalId: terminal.id,
      posDeviceId: identity.deviceId,
      incomingSnapshot: {
        terminal_id: identity.terminalId,
        resolved: {
          identity: { terminal_id: identity.terminalId, tenant_id: identity.tenantId, company_id: 'company-6', store_id: 'store-6' },
          inventory: { default_warehouse_id: 'W', default_warehouse: rawWarehouse, allowed_warehouse_ids: ['W'], warehouses: [rawWarehouse] },
        },
      },
    }).config.terminals.find(row => row.id === terminal.id)!;
    terminal.config.inventoryScope = normalized.config.inventoryScope;
    terminal.config.erpBinding = normalized.config.erpBinding;
    const selected = terminal.config.inventoryScope!.warehouses![0];
    assert.equal(selected.erpWarehouseId, 'central-alias', 'preexisting normalizer produces the alias');
    assert.equal(selected.sourceWarehouseId, undefined);

    f.sql.exec("UPDATE master_v3_articles SET sku='C001-05' WHERE sync_version=2 AND article_id='P000002'");
    const binding = v3BindingKey(identity, origin);
    const scope = v3ErpStockDisplayScope(terminal, identity.tenantId, binding, version)!;
    assert.equal(scope.erpWarehouseId, 'W');
    await v3ErpStockDisplay.refresh(async () => scope, async () => ({
      version: 1, cursor: 'erp-count', balances: [
        { item_id: 'P000002', warehouse_id: 'W', qty_on_hand: 49, qty_reserved: 0, qty_committed: 0, updated_at: 'now' },
        { item_id: 'P000002', warehouse_id: 'central-alias', qty_on_hand: 99, qty_reserved: 0, qty_committed: 0, updated_at: 'now' },
        { item_id: 'P000002', warehouse_id: 'OTHER', qty_on_hand: 11, qty_reserved: 0, qty_committed: 0, updated_at: 'now' },
      ],
    }));
    const reader = await LargeMasterSyncV3CatalogRead.open(() => f.context, f.deps);
    const row = (await reader.page({ query: 'C001-05' })).rows[0];
    assert.deepEqual([row.stock, row.balance, row.stockSource], [49, 49, 'ERP']);
    assert.equal(f.writes(), 0);

    const mappings: Array<{ fields: Partial<Warehouse>; expected: string }> = [
      { fields: { sourceWarehouseId: 'explicit-source' }, expected: 'explicit-source' },
      { fields: { sourceWarehouseId: 'central-alias' }, expected: 'central-alias' },
      { fields: { erpWarehouseId: 'explicit-erp', sourceWarehouseId: 'explicit-source' }, expected: 'explicit-erp' },
      { fields: { warehouseId: 'canonical-warehouse' }, expected: 'canonical-warehouse' },
    ];
    for (const { fields, expected } of mappings) {
      const mapped = structuredClone(terminal);
      Object.assign(mapped.config.inventoryScope!.warehouses![0], fields);
      assert.equal(v3ErpStockDisplayScope(mapped, identity.tenantId, binding, version)?.erpWarehouseId, expected);
    }

    for (const change of [{ companyId: 'other-company' }, { storeId: 'other-store' }]) {
      const foreign = structuredClone(terminal);
      Object.assign(foreign.config.erpBinding!, change);
      assert.equal(v3ErpStockDisplay.read(v3ErpStockDisplayScope(foreign, identity.tenantId, binding, version), row.id), undefined);
    }
  } finally { f.sql.close(); }
});
