import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

test('executable readonly component resets cursor/search/context, ignores late completion and exposes no mutation', async () => {
  const slots:any[]=[];let index=0;let dirty=false;const effects:Array<()=>void>=[];
  const timers=new Map<number,()=>void>();let timerId=0;
  const LabelPrintModalFixture = () => { throw Error('the catalog test must not invoke printer code'); };
  const hooks={
    lazy: () => LabelPrintModalFixture,
    Suspense: 'suspense',
    useMemo: (factory: () => unknown) => factory(),
    createElement:(type:any,props:any,...children:any[])=>({type,props:{...props,children}}),
    useState:(initial:any)=>{const at=index++;if(!slots[at])slots[at]={value:typeof initial==='function'?initial():initial};
      return [slots[at].value,(next:any)=>{const value=typeof next==='function'?next(slots[at].value):next;
        if(value!==slots[at].value){slots[at].value=value;dirty=true;}}];},
    useRef:(initial:any)=>{const at=index++;return slots[at]??(slots[at]={current:initial});},
    useSyncExternalStore:(_subscribe:any,get:any)=>get(),
    useEffect:(effect:any,deps:any[])=>{const at=index++;const previous=slots[at];
      if(!previous||deps.some((value,i)=>value!==previous.deps[i])) {slots[at]={deps,cleanup:previous?.cleanup};
        effects.push(()=>{slots[at].cleanup?.();slots[at].cleanup=effect();});}},
  };
  let opens=0;const requests:any[]=[];let lateResolve:any;let hold=false;
  const rows = [
    { id: 'item-a', name: 'Agua', barcode: '012345', sku: 'AGUA', price: 0, balance: 3, active: true, sellable: true },
    { id: 'item-b', name: 'Café', barcode: null, sku: 'CAFE', price: 25, balance: 4, active: true, sellable: true },
  ];
  const page={total:300,filteredTotal:300,rows,nextCursor:'P000025'};
  const read={open:async()=>{opens++;return {page:async(request:any,tariffFilter?:string)=>{requests.push({...request,tariffFilter});
    if(hold){hold=false;return new Promise(resolve=>{lateResolve=resolve;});}return page;}};}};
  const built=await build({entryPoints:['components/LargeMasterSyncV3CatalogManager.tsx'],bundle:true,write:false,
    platform:'node',format:'cjs',jsx:'transform',tsconfigRaw:{compilerOptions:{jsx:'react'}},plugins:[{name:'component-fixture',setup(builder){
      builder.onResolve({filter:/^react$/},()=>({path:'react',namespace:'fixture'}));
      builder.onResolve({filter:/LargeMasterSyncV3CatalogRead$/},()=>({path:'read',namespace:'fixture'}));
      builder.onResolve({filter:/LabelPrintModal$/},()=>({path:'label-modal',namespace:'fixture'}));
      builder.onLoad({filter:/.*/,namespace:'fixture'},({path})=>({contents:path==='react'
        ?'module.exports=globalThis.__catalogHooks;module.exports.default=module.exports;'
        :path==='read'?'exports.LargeMasterSyncV3CatalogRead=globalThis.__catalogRead;'
        :'module.exports=()=>null;'}));
    }}]});
  const previousWindow=(globalThis as any).window;
  Object.assign(globalThis,{__catalogHooks:hooks,__catalogRead:read,window:Object.assign(new EventTarget(),{setTimeout:(callback:()=>void)=>{
    const id=++timerId;timers.set(id,callback);return id;},clearTimeout:(id:number)=>timers.delete(id)})});
  const module={exports:{} as any};new Function('module','exports',built.outputFiles[0].text)(module,module.exports);
  const exported=module.exports;
  let props:any={terminalId:'local',config:{terminals:[{id:'local',config:{currentDeviceId:'device',erpTerminalId:'erp',
    pricing:{defaultTariffId:'T',allowedTariffIds:['T','OTHER']},inventoryScope:{defaultSalesWarehouseId:'W'}}}],
    currencies:[{code:'USD',symbol:'US$'}],currencySymbol:'RD$',
    tariffs:[{id:'T',name:'General'},{id:'OTHER',name:'Mayorista',currency:'USD'},{id:'FOREIGN',name:'Otra caja'}]},warehouses:[{id:'W'}],onClose:()=>{},
    onUpdateProducts:()=>{throw Error('mutation callback must never be consumed');}};
  let tree:any;
  const render=()=>{for(let count=0;count<10;count++){dirty=false;index=0;tree=exported.default(props);
    const pageView = find(node => node.type === exported.V3CatalogPageView);
    if (pageView) {
      pageView.rendered = pageView.type(pageView.props);
      const detail = find(node => node.type?.name === 'ArticleDetail', pageView.rendered);
      if (detail) detail.rendered = detail.type(detail.props);
    }
    while(effects.length)effects.shift()!();if(!dirty)return;}throw Error('render loop');};
  const settle=async()=>{for(let i=0;i<8;i++)await Promise.resolve();render();};
  const find=(predicate:(node:any)=>boolean,node=tree):any=>{if(!node||typeof node!=='object')return;
    if(Array.isArray(node)){for(const child of node){const match=find(predicate,child ?? null);if(match)return match;}return;}
    return predicate(node)?node:find(predicate,node.rendered ?? node.props?.children ?? null);};
  const button=(text:string)=>find(node=>node.type==='button'&&node.props.children.includes(text));
  try {
    render();await settle();assert.equal(opens,1);assert.equal(requests.length,1);assert.equal(requests[0].afterId,null);
    button('Siguiente').props.onClick();render();await settle();assert.equal(requests.at(-1).afterId,'P000025');
    find(node=>node.type==='input').props.onChange({target:{value:'new query'}});render();
    assert.equal(requests.length,2);for(const callback of [...timers.values()])callback();timers.clear();render();await settle();
    assert.equal(requests.at(-1).afterId,null);assert.equal(requests.at(-1).query,'new query');
    button('Siguiente').props.onClick();render();await settle();
    find(node=>node.type==='select').props.onChange({target:{value:'NONE'}});render();await settle();
    assert.equal(requests.at(-1).afterId,null);assert.equal(requests.at(-1).category,'NONE');
    find(node=>node.type==='select'&&node.props['aria-label']==='Departamento').props.onChange({target:{value:'department-selected'}});render();await settle();
    assert.equal(requests.at(-1).departmentId,'department-selected');
    button('Siguiente').props.onClick();render();await settle();
    const tariffSelect=find(node=>node.type==='select'&&node.props['aria-label']==='Filtrar por tarifa');
    assert.equal(find(node=>node.type==='option'&&node.props.value==='FOREIGN'),undefined);
    tariffSelect.props.onChange({target:{value:'OTHER'}});render();await settle();
    assert.equal(requests.at(-1).tariffFilter,'OTHER');
    assert.equal(requests.at(-1).departmentId,'department-selected');
    assert.equal(requests.at(-1).afterId,null);
    assert.equal(props.config.terminals[0].config.pricing.defaultTariffId,'T');
    const labelModal = () => find(node => node.type === LabelPrintModalFixture);
    const selectArticle = (name: string) => {
      find(node => node.type === 'button' && node.props['aria-controls'] === 'v3-article-detail'
        && find(child => child.type === 'span' && child.props.children.includes(name), node)).props.onClick();
      render();
    };
    assert.equal(button('Imprimir etiqueta'), undefined);
    selectArticle('Agua');
    assert.equal(labelModal(), undefined);
    button('Imprimir etiqueta').props.onClick();
    render();
    const modal = labelModal();
    assert.ok(modal);
    assert.equal(modal.props.config.currencySymbol, 'US$');
    assert.equal(props.config.currencySymbol, 'RD$');
    assert.equal(modal.props.terminalId, 'local');
    assert.equal(modal.props.labelCatalogTerminalId, 'local');
    assert.equal(modal.props.defaultQuantityMode, 'FIXED');
    assert.equal(modal.props.omitMissingSalePrice, true);
    assert.deepEqual(modal.props.items, [
      { productId: 'item-a', catalogItemId: 'item-a', productName: 'Agua', sku: '012345', price: 0, quantityReceived: 1 },
    ]);
    window.dispatchEvent(new Event('v3ErpStockDisplayUpdated'));
    render();
    assert.equal(labelModal().props.items, modal.props.items);
    await settle();
    modal.props.onClose();
    render();
    assert.equal(labelModal(), undefined);
    find(node=>node.props?.['aria-label']==='Quitar filtro Tarifa').props.onClick();render();await settle();
    assert.equal(requests.at(-1).tariffFilter,undefined);
    selectArticle('Café');
    button('Imprimir etiqueta').props.onClick();
    render();
    assert.deepEqual(labelModal().props.items, [
      { productId: 'item-b', catalogItemId: 'item-b', productName: 'Café', sku: 'CAFE', price: undefined, quantityReceived: 1 },
    ]);
    window.dispatchEvent(new Event('v3CatalogUpdated'));
    render();
    assert.equal(labelModal(), undefined);
    await settle();

    button('Imprimir etiqueta').props.onClick();
    render();
    assert.ok(labelModal());
    hold=true;button('Siguiente').props.onClick();render();await settle();assert.ok(lateResolve);
    const opensBeforeTerminalChange = opens;
    props={...props,terminalId:'new-terminal',config:{terminals:[]}};render();await settle();
    assert.equal(labelModal(), undefined);
    assert.equal(opens, opensBeforeTerminalChange + 1);assert.equal(requests.at(-1).afterId,null);
    assert.equal(requests.at(-1).departmentId,undefined);
    lateResolve({...page,total:999});await settle();
    const visible=find(node=>typeof node.type==='function'&&node.type.name==='V3CatalogPageView');
    assert.equal(visible.props.state.page.total,300);
    for(const action of ['Editar','Guardar','Eliminar','Importar','Nuevo'])assert.equal(button(action),undefined);
    for(const slot of slots)slot?.cleanup?.();
  }finally{(globalThis as any).window=previousWindow;delete (globalThis as any).__catalogHooks;delete (globalThis as any).__catalogRead;}
});

test('actual Settings route preserves OFF/nonERP V2 and permission-gates readonly V3 even programmatic initialView',async()=>{
  let enabled=true;let kind='ERP_ACTIVE';let writes=0;
  const react={createElement:(type:any,props:any,...children:any[])=>({type,props:{...props,children}}),
    useState:(value:any)=>[value,()=>{}],useEffect:()=>{},lazy:(factory:any)=>({lazy:factory.toString()}),Suspense:'suspense'};
  const built=await build({entryPoints:['components/Settings.tsx'],bundle:true,write:false,platform:'node',format:'cjs',
    tsconfigRaw:{compilerOptions:{jsx:'react'}},plugins:[{name:'settings-fixture',setup(builder){
      builder.onResolve({filter:/.*/},args=>args.kind==='entry-point'?undefined:{path:args.path,namespace:'fixture'});
      builder.onLoad({filter:/.*/,namespace:'fixture'},({path})=>({contents:path==='react'
        ?'module.exports=globalThis.__settingsReact;module.exports.default=module.exports;'
        :path.endsWith('LargeMasterSyncV3Authority')?'Object.defineProperty(exports,"LARGE_MASTER_SYNC_V3_CANDIDATE_ENABLED",{get:()=>globalThis.__settingsEnabled()});'
        :path.endsWith('SyncProfile')?'exports.resolveSyncTarget=()=>({kind:globalThis.__settingsKind()});'
        :path.endsWith('LargeMasterSyncV3CatalogRead')?'exports.useV3CatalogBrowser=(enabled,kind)=>enabled&&kind==="ERP_ACTIVE";'
        :path.endsWith('deviceRoleHelpers')?'exports.resolveDeviceRoleValue=()=>"STANDARD_POS";'
        :path.endsWith('/types')?'exports.DeviceRole={STANDARD_POS:"STANDARD_POS",ORDER_TAKER:"ORDER_TAKER"};'
        :'module.exports=new Proxy(function(){},{get:(_,key)=>key==="__esModule"?false:function(){}});'}));
    }}]});
  Object.assign(globalThis,{__settingsReact:react,__settingsEnabled:()=>enabled,__settingsKind:()=>kind});
  const module={exports:{} as any};new Function('module','exports',built.outputFiles[0].text)(module,module.exports);
  const props:any={initialView:'CATALOG',config:{terminals:[]},roles:[{id:'role',permissions:['CATALOG_VIEW']}],
    currentUser:{role:'role'},products:[],warehouses:[],users:[],onUpdateProducts:()=>writes++,onClose:()=>{}};
  const find=(predicate:(node:any)=>boolean,node:any):any=>{if(!node||typeof node!=='object')return;
    if(Array.isArray(node)){for(const child of node){const value=find(predicate,child);if(value)return value;}return;}
    return predicate(node)?node:find(predicate,node.props?.children ?? null);};
  const route=()=>find(node=>node.type?.lazy?.includes('CatalogManager'),module.exports.default(props));
  try {
    const v3=route();assert.ok(v3.type.lazy.includes('LargeMasterSyncV3CatalogManager'));
    assert.equal(v3.props.onUpdateProducts,undefined);assert.equal(v3.props.products,undefined);
    // An injected update callback is never forwarded/available to invoke on the candidate route.
    v3.props.onUpdateProducts?.([]);assert.equal(writes,0);
    props.currentUser=null;assert.equal(route(),undefined);
    assert.ok(find(node=>node.props?.role==='alert',module.exports.default(props)));
    props.currentUser={role:'role'};
    enabled=false;assert.ok(!route().type.lazy.includes('LargeMasterSyncV3CatalogManager'));assert.equal(route().props.onUpdateProducts,props.onUpdateProducts);
    enabled=true;for(const other of ['LAN','LOCAL','ERP_CLIENT','UNBOUND']){kind=other;assert.ok(!route().type.lazy.includes('LargeMasterSyncV3CatalogManager'));}
  }finally{delete (globalThis as any).__settingsReact;delete (globalThis as any).__settingsEnabled;delete (globalThis as any).__settingsKind;}
});
