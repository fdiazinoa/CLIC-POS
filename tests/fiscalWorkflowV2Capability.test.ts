import test from 'node:test';import assert from 'node:assert/strict';
import {observeFiscalWorkflowCapability,hasFiscalWorkflowCapability,clearFiscalWorkflowCapability} from '../services/fiscal/FiscalWorkflowV2Capability';
import {createFiscalWorkflowV2Client} from '../services/fiscal/FiscalWorkflowV2Client';
const base='https://erp.example.invalid/api/sync',headers={'X-Tenant-Id':'tenant','X-Terminal-Id':'terminal','X-Device-Id':'device','X-Sync-Token':'synthetic'};
test('unknown backend only probes capability on consultation and fails closed; explicit bound master capability enables and expires',async()=>{clearFiscalWorkflowCapability();let requests=0,storeReads=0;const client=createFiscalWorkflowV2Client({readAuth:()=>({base,headers,descriptor:{origin:'https://erp.example.invalid',tenantId:'tenant',companyId:'company',storeId:'store',terminalId:'terminal',deviceId:'device'},fingerprint:'auth',assertCurrent(){}}),fetchImpl:async(url:string,init:RequestInit)=>{assert.equal(url,base+'/fiscal/workflow/v2/capability');assert.equal(init.method,'GET');assert.equal(init.body,undefined);requests++;throw Error('NO_NETWORK');},store:()=>{storeReads++;throw Error('NO_NATIVE_ACCESS');}} as any);assert.equal(client.enabled(),false);await client.prefetch();await client.runRound();assert.equal(requests,0);await assert.rejects(client.consult('historical'),/NO_NETWORK/);assert.equal(client.enabled(),false);await assert.rejects(client.correct('historical',{expectedRevision:0,reason:'unchanged',buyer:{},actorId:'actor',pin:'1234'}),/DISABLED/);await assert.rejects(client.reserveCheckout('cart','operation'),/DISABLED/);assert.equal(requests,1);assert.equal(storeReads,0);
 observeFiscalWorkflowCapability(base,headers,'2',1000);assert.equal(hasFiscalWorkflowCapability(base,headers,1001),true);assert.equal(hasFiscalWorkflowCapability(base,{...headers,'X-Sync-Token':'new'},1001),false);assert.equal(hasFiscalWorkflowCapability('https://other.invalid/api/sync',headers,1001),false);assert.equal(hasFiscalWorkflowCapability(base,headers,301001),false);observeFiscalWorkflowCapability(base,headers,null);assert.equal(client.enabled(),false);observeFiscalWorkflowCapability(base,headers,'disabled');assert.equal(client.enabled(),false);
});
test('format wire serializes a real permit DTO without its local pool state',async()=>{const {formatWirePermit}=await import('../services/fiscal/FiscalWorkflowV2FormatRuntime');const p:any={schemaVersion:2,permitId:'permit',transactionId:'transaction',nonce:'nonce',createdAt:'created',expiresAt:'expires',scope:{tenantId:'tenant',companyId:'company',storeId:'store',terminalId:'terminal',deviceId:'device'},issuerRnc:'101010101',environment:0,authorityHash:'hash',operationKind:'SALE',state:'PERMIT'};const wire=formatWirePermit(p);assert.equal('state'in wire,false);assert.equal(p.state,'PERMIT');assert.deepEqual(Object.keys(wire).sort(),['schemaVersion','permitId','transactionId','nonce','createdAt','expiresAt','scope','issuerRnc','environment','authorityHash','operationKind'].sort());});
test('format buffer preparation preserves a live subpool and renews only missing/exhausted pools',async()=>{const {prepareFormatFiscalBuffer}=await import('../services/fiscal/FiscalWorkflowV2FormatPorts');let buffer:any=null,calls=0;const sql:any={query:async()=>buffer?[{data:JSON.stringify(buffer)}]:[]},context:any={scope:{terminalId:'terminal'}};const reserve=async()=>{calls++;buffer={currentNumber:calls,endNumber:calls};return buffer;};await prepareFormatFiscalBuffer(sql,context,'E32',reserve);assert.equal(calls,1);await prepareFormatFiscalBuffer(sql,context,'E32',reserve);assert.equal(calls,1);buffer.currentNumber++;await prepareFormatFiscalBuffer(sql,context,'E32',reserve);assert.equal(calls,2);buffer.currentNumber='bad';await assert.rejects(prepareFormatFiscalBuffer(sql,context,'E32',reserve),/AUTHORITY/);assert.equal(calls,2);buffer=null;await assert.rejects(prepareFormatFiscalBuffer(sql,context,'E34',async()=>null),/ALLOCATION/);});
async function prepaymentBeforeEffects(){
 const {readFileSync}=await import('node:fs'),ts=await import('typescript');
 const text=readFileSync(new URL('../components/POSInterface.tsx',import.meta.url),'utf8');
 const start=text.indexOf('   const beforeV3PaymentEffects =');
 const end=text.indexOf("      setLargeMasterSyncV3CriticalOperation('PAYMENT', true)",start);
 assert.ok(start>=0&&end>start);
 const prefix=text.slice(start,end)+"throw Error('PAYMENT_EFFECT_FORBIDDEN');};";
 return ts.transpileModule(prefix,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText+';return beforeV3PaymentEffects;';
}
test('actual checkout callback holds a retained operation across lost capability instead of falling through to legacy',async()=>{const code=await prepaymentBeforeEffects();for(const retained of ['ref','operation','tag','none']){let reserves=0,releases=0;const ref={current:retained==='ref'?{phase:'EFFECT_POSSIBLE',transactionId:'same'}:null};const f:any={recordCheckoutDiagnostic:()=>{},dbAdapter:{},dispatchProjection:null,dispatchCheckoutRef:{current:null},resolveCommittedDispatchReceipt:async()=>null,requiredSaleFiscalType:'E32',currentFiscalCheckoutCartIdentity:()=> 'fixture-cart',completedReservationForReceipt:async()=>null,resolveCommittedFiscalReceipt:async()=>null,resolveCommittedTrackingReceipt:async()=>null,assertCheckoutFiscalAuthority:async()=>{},hasV3ReservationCart:false,activeV3Reservation:null,selectedCustomer:null,v3Operational:{},fiscalCompliance:{mode:'ECF'},fiscalWorkflowV2Client:{pendingCheckoutInfo:async()=>null,cancelUnreconcilableAttempt:async()=>{releases++;return {cancelled:false,note:'retained'};},offlineReadiness:async()=>({reason:'UNAVAILABLE'}),enabled:()=>false,reserveCheckout:async()=>{reserves++;throw Error('FORBIDDEN');}},getDefaultFiscalProvider:()=> 'MSELLER',config:{},activeTerminalConfig:{},activeRecoveredReservation:null,activeDirectV3TicketId:null,activeTable:null,processedCart:[{quantity:1,...(retained==='tag'?{fiscalCheckoutOperationId:'same-operation'}:{})}],fiscalCheckoutRef:ref,fiscalCheckoutOperationRef:{current:retained==='operation'?'same-operation':null}};const invoke=new Function('f',`const {${Object.keys(f).join(',')}}=f;${code}`)(f);if(retained==='none')await assert.rejects(invoke(),/No se pudo verificar la reserva E32.*No se registró ningún pago/);else await assert.rejects(invoke(),/FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED:retained/);assert.equal(releases,retained==='none'?0:1);assert.equal(reserves,0);if(retained==='ref')assert.equal(ref.current?.transactionId,'same');}});
test('actual prepayment format callback requires a local permit and rejects pool exhaustion before publishing a checkout or reaching payment effects',async()=>{const code=await prepaymentBeforeEffects();let reserves=0,updates=0;const f:any={recordCheckoutDiagnostic:()=>{},dbAdapter:{},dispatchProjection:null,dispatchCheckoutRef:{current:null},resolveCommittedDispatchReceipt:async()=>null,completedReservationForReceipt:async()=>null,resolveCommittedFiscalReceipt:async()=>null,resolveCommittedTrackingReceipt:async()=>null,assertCheckoutFiscalAuthority:async()=>{},hasV3ReservationCart:false,activeV3Reservation:null,selectedCustomer:null,v3Operational:{},fiscalCompliance:{mode:'ECF'},fiscalWorkflowV2Client:{pendingCheckoutInfo:async()=>null,cancelUnreconcilableAttempt:async()=>({cancelled:false,note:'retained'}),offlineReadiness:async()=>({reason:'UNAVAILABLE'}),enabled:()=>true,reserveCheckout:async(_cart:string,_op:string,options:any)=>{reserves++;assert.deepEqual(options,{requirePermit:true});throw Error('FISCAL_WORKFLOW_PERMIT_REQUIRED');}},getDefaultFiscalProvider:()=> 'MSELLER',config:{},activeTerminalConfig:{},activeRecoveredReservation:null,activeDirectV3TicketId:null,activeTable:null,processedCart:[{quantity:1,articleFormat:{id:'case'}}],fiscalCheckoutRef:{current:null},fiscalCheckoutOperationRef:{current:'same-operation'},effectiveSelectedCustomer:null,requiredSaleFiscalType:'E32',currentFiscalCheckoutCartIdentity:()=> 'fixture-cart',onUpdateCart:()=>{updates++;}};const invoke=new Function('f',`const {${Object.keys(f).join(',')}}=f;${code}`)(f);await assert.rejects(invoke(),/No hay autorización fiscal disponible/);assert.equal(reserves,1);assert.equal(updates,0);assert.equal(f.fiscalCheckoutRef.current,null);});

test('capability arrival notifies mounted preparation once per bound authority; refresh does not create a refill loop',async()=>{
 const {subscribeFiscalWorkflowCapability}=await import('../services/fiscal/FiscalWorkflowV2Capability');clearFiscalWorkflowCapability();let notifications=0;
 const unsubscribe=subscribeFiscalWorkflowCapability(()=>{notifications++;});
 observeFiscalWorkflowCapability(base,headers,'2',1000);assert.equal(notifications,1);
 observeFiscalWorkflowCapability(base,headers,'2',2000);assert.equal(notifications,1);
 observeFiscalWorkflowCapability(base,headers,'2',302001);assert.equal(notifications,2);
 observeFiscalWorkflowCapability(base,{...headers,'X-Device-Id':'other'},'2',302002);assert.equal(notifications,3);
 unsubscribe();clearFiscalWorkflowCapability();assert.equal(notifications,3);
});
test('prefetch is singleflight and cannot save stale authority after invalidation',async()=>{
 clearFiscalWorkflowCapability();observeFiscalWorkflowCapability(base,headers,'2');let requests=0,saves=0,release:()=>void=()=>{};
 const pending=new Promise<void>(r=>{release=r;});const store:any={refillOperation:async()=> 'stable-refill',savePermits:async()=>{saves++;}};
 const client=createFiscalWorkflowV2Client({store:()=>store,readAuth:()=>({base,headers,descriptor:{tenantId:'tenant',companyId:'company',storeId:'store',terminalId:'terminal',deviceId:'device'},assertCurrent(){}}),fetchImpl:async()=>{requests++;await pending;return {ok:true,json:async()=>({schemaVersion:2,authorityHash:'a'.repeat(64),permits:[]})} as Response;}} as any);
 const a=client.prefetch(),b=client.prefetch();assert.equal(a,b);await Promise.resolve();client.invalidate();release();await assert.rejects(a,/DISABLED/);assert.equal(requests,1);assert.equal(saves,0);clearFiscalWorkflowCapability();
});
test('ordinary NONE and LEGACY_B retain their local prepayment path without workflow requests',async()=>{
 const {readFileSync}=await import('node:fs'),ts=await import('typescript');const text=readFileSync(new URL('../components/POSInterface.tsx',import.meta.url),'utf8'),ast=ts.createSourceFile('POSInterface.tsx',text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let arrow:any;function visit(n:any){if(ts.isVariableDeclaration(n)&&n.name.getText(ast)==='beforeV3PaymentEffects')arrow=n.initializer;ts.forEachChild(n,visit);}visit(ast);
 for(const mode of ['NONE','LEGACY_B']){let validations=0,requests=0;const f:any={isIntermediateFractionPayment:false,recordCheckoutDiagnostic:()=>{},dbAdapter:{},dispatchProjection:null,dispatchCheckoutRef:{current:null},resolveCommittedDispatchReceipt:async()=>null,completedReservationForReceipt:async()=>null,resolveCommittedFiscalReceipt:async()=>null,resolveCommittedTrackingReceipt:async()=>null,assertCheckoutFiscalAuthority:async()=>{},hasV3ReservationCart:false,activeV3Reservation:null,selectedCustomer:null,v3Operational:{validate:async()=>{validations++;}},fiscalCompliance:{mode},fiscalWorkflowV2Client:{pendingCheckoutInfo:async()=>null,enabled:()=>false,reserveCheckout:async()=>{requests++;throw Error('FORBIDDEN');}},getDefaultFiscalProvider:()=> 'NONE',config:{},activeTerminalConfig:{},activeRecoveredReservation:null,activeDirectV3TicketId:null,activeTable:null,processedCart:[{quantity:1}],cart:[{quantity:1}],fiscalCheckoutRef:{current:null},fiscalCheckoutOperationRef:{current:null},trackingCheckoutRef:{current:null},setLargeMasterSyncV3CriticalOperation:()=>{}};
 const js=ts.transpileModule('const invoke='+arrow.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;const invoke=new Function(...Object.keys(f),js+';return invoke;')(...Object.values(f));const fence=await invoke();assert.equal(typeof fence,'function');assert.equal(fence.futureCheckout,undefined);assert.equal(validations,1);assert.equal(requests,0);fence();}
});

test('capability is invalidated by device credential rotation even with the same sync token',()=>{
 const original={...headers,'X-Device-Token':'one'},rotated={...headers,'X-Device-Token':'two'};
 observeFiscalWorkflowCapability(base,original,'2');assert.equal(hasFiscalWorkflowCapability(base,original),true);assert.equal(hasFiscalWorkflowCapability(base,rotated),false);clearFiscalWorkflowCapability();
});


test('actual prepayment callback recovers an existing committed receipt before authority checks or new payment effects', async () => {
 const { readFileSync } = await import('node:fs');
 const ts = await import('typescript');
 const source = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
 const ast = ts.createSourceFile('POSInterface.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
 let callback: import('typescript').ArrowFunction | undefined;
 function visit(node: import('typescript').Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'beforeV3PaymentEffects') {
   callback = node.initializer as import('typescript').ArrowFunction;
  }
  ts.forEachChild(node, visit);
 }
 visit(ast);
 assert.ok(callback);
 const transaction = { id: 'already-committed', payments: [{ id: 'original-payment' }] };
 const receipt = { transaction };
 let bound = 0;
 const dependencies = {recordCheckoutDiagnostic:()=>{},
  completedReservationForReceipt: async () => null,
  resolveCommittedFiscalReceipt: async (paymentIds: string[]) => {
   assert.deepEqual(paymentIds, ['original-payment']);
   return receipt;
  },
  bindCommittedFiscalReceipt: (recovered: typeof receipt) => {
   assert.equal(recovered, receipt);
   bound++;
  },
  assertCheckoutFiscalAuthority: async () => { assert.fail('Recovered receipt must not request new authority'); },
  fiscalWorkflowV2Client: { reserveCheckout: async () => { assert.fail('Recovered receipt must not reserve again'); } },
 };
 const js = ts.transpileModule('const invoke=' + callback.getText(ast), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
 }).outputText;
 const invoke = new Function(...Object.keys(dependencies), js + ';return invoke;')(...Object.values(dependencies));
 const fence = await invoke(['original-payment'], ['CARD']);
 assert.equal(fence.completedTransaction, transaction);
 assert.equal(bound, 1);
 fence();
 assert.equal(bound, 1);
});
