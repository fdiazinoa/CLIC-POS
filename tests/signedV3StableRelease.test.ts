import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSync } from 'esbuild';

const script = readFileSync(new URL('../scripts/release-android.sh',import.meta.url),'utf8');
const policy = script.slice(script.indexOf('V3_CANARY_ENABLED='),script.indexOf('info() {'));
const origin='https://erp.example.invalid';
const sha='a'.repeat(40);
const stable = {
  VITE_LARGE_MASTER_SYNC_V3_STABLE:'true', CLIC_POS_SIGNED_V3_STABLE:'true',
  VITE_LARGE_MASTER_SYNC_V3_BASE_URL:origin, VITE_POS_FISCAL_IDLE_PREFETCH:'true',
};
function run(flags:NodeJS.ProcessEnv) {
  return spawnSync('bash',['-c',`set -eu\n${policy}\nprintf '%s|%s|%s|%s|%s' "$VITE_LARGE_MASTER_SYNC_V3_STABLE" "$NONPROMOTABLE" "$V3_DOWNLOAD_ORIGIN" "$VITE_POS_FISCAL_LOCAL_SIGNING_QA" "$VITE_POS_FISCAL_LOCAL_PRINT_QA"`],
    {encoding:'utf8',env:{PATH:process.env.PATH,LAN_HTTP_ENABLED:'true',VITE_POS_FISCAL_LOCAL_SIGNING_QA:'false',VITE_POS_FISCAL_LOCAL_PRINT_QA:'false',...flags}});
}
test('stable V3 requires explicit paired flags, idle prefetch and an HTTPS origin',()=>{
  assert.equal(run({}).stdout,'false|false||false|false');
  const ok=run({...stable,VITE_LARGE_MASTER_SYNC_V3_BASE_URL:origin+'/',VITE_POS_FISCAL_LOCAL_PRINT_QA:undefined,VITE_POS_FISCAL_LOCAL_SIGNING_QA:undefined});
  assert.equal(ok.status,0,ok.stderr);
  assert.equal(ok.stdout,'true|false|'+origin+'|false|false');
  for(const key of Object.keys(stable))for(const value of [undefined,'','1','false'])
    assert.equal(run({...stable,[key]:value}).status,1,key);
  for(const url of ['http://localhost','http://erp.example.invalid','https://a:b@erp.example.invalid',
    'https://@erp.example.invalid',origin+'/api',origin+'?x',origin+'#x',origin+'?'])
    assert.equal(run({...stable,VITE_LARGE_MASTER_SYNC_V3_BASE_URL:url}).status,1,url);
});
test('stable V3 excludes signed candidate, canary, QA and diagnostics',()=>{
  for(const mode of ['CANARY','CANDIDATE'])assert.equal(run({...stable,
    ['VITE_LARGE_MASTER_SYNC_V3_'+mode]:'true',['CLIC_POS_SIGNED_V3_'+mode]:'true'}).status,1);
  for(const key of ['CLIC_POS_DIAGNOSTICS','CLIC_POS_WEBVIEW_PROFILE','CLIC_POS_TABLE_LATENCY_QA',
    'CLIC_POS_SCANNER_FOCUS_DIAGNOSTICS','CLIC_POS_BROAD_DIAGNOSTICS','CLIC_POS_QA_DCPTEST','CLIC_POS_DEBUG_SYNC',
    'VITE_POS_FISCAL_LOCAL_SIGNING_QA','VITE_POS_FISCAL_LOCAL_PRINT_QA','VITE_POS_SETTINGS_RETURN_TRACE','VITE_TABLE_LATENCY_QA'])
    for(const value of ['true','yes',''])assert.equal(run({...stable,[key]:value}).status,1,key);
});
test('stable enables operational authority independently of candidate branding',()=>{
  for(const [stable,candidate,idle] of [[false,false,true],[true,false,true],[false,true,true],[true,false,false]]){
    const result=buildSync({entryPoints:['services/sync/LargeMasterSyncV3Authority.ts'],write:false,bundle:true,
      platform:'node',format:'cjs',minify:true,define:{
        'import.meta.env.VITE_LARGE_MASTER_SYNC_V3_STABLE':JSON.stringify(String(stable)),
        'import.meta.env.VITE_LARGE_MASTER_SYNC_V3_CANDIDATE':JSON.stringify(String(candidate)),
        'import.meta.env.VITE_LARGE_MASTER_SYNC_V3_CANARY':'"false"',
        'import.meta.env.VITE_POS_FISCAL_IDLE_PREFETCH':JSON.stringify(String(idle))}});
    assert.equal(result.outputFiles[0].text.includes(JSON.stringify('clic-pos:stable-v3:idle-prefetch:v1')),stable&&idle);
    const mod={exports:{} as Record<string,unknown>};
    const runtime:any={};
    new Function('module','exports','require','globalThis',result.outputFiles[0].text)(mod,mod.exports,()=>assert.fail(),runtime);
    assert.equal(runtime.__CLIC_POS_BUILD_MODE__,stable&&idle?'clic-pos:stable-v3:idle-prefetch:v1':undefined);
    assert.equal(mod.exports.LARGE_MASTER_SYNC_V3_STABLE_ENABLED,stable);
    assert.equal(mod.exports.LARGE_MASTER_SYNC_V3_CANDIDATE_ENABLED,stable||candidate);
  }
});
function producer(after:string,args:string[],env:NodeJS.ProcessEnv) {
  const start=script.indexOf("import fs from 'node:fs';",script.indexOf(after));
  assert.ok(start>0);
  return spawnSync(process.execPath,['--input-type=module','-',...args],{
    input:script.slice(start,script.indexOf('\nNODE',start)),encoding:'utf8',env});
}
test('exact pre-Gradle producer binds stable metadata and packaged hashes, rejects conflicting assets',t=>{
  const root=mkdtempSync(join(tmpdir(),'qa-pos-stable-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dist=join(root,'dist'),assets=join(root,'android/app/src/main/assets'),web=join(assets,'public');
  const report=join(root,'report.json'),marker=join(assets,'clic-pos-stable.json'),metadata=join(root,'metadata.json');
  const candidateJs='const origin='+JSON.stringify(origin)+';const recovery="clic-pos:open-day:v1";';
  const js=candidateJs+';const buildMode="clic-pos:stable-v3:idle-prefetch:v1";';
  for(const dir of [dist,web]){mkdirSync(join(dir,'assets'),{recursive:true});writeFileSync(join(dir,'index.html'),'index');writeFileSync(join(dir,'assets/runtime.js'),candidateJs);}
  const emit=(env:NodeJS.ProcessEnv)=>producer('ASSET_REPORT=',[root,report,sha,'1845','1.1.845'],env);
  assert.equal(emit({}).status,0);assert.equal(existsSync(marker),false);
  assert.match(emit(stable).stderr,/no acredita V3 estable/);
  assert.equal(existsSync(marker),false);
  for(const dir of [dist,web])writeFileSync(join(dir,'assets/runtime.js'),js);
  writeFileSync(join(web,'extra.js'),'extra');
  assert.notEqual(emit(stable).status,0);assert.equal(existsSync(marker),false);
  rmSync(join(web,'extra.js'));
  assert.notEqual(emit({...stable,VITE_LARGE_MASTER_SYNC_V3_BASE_URL:'https://other.invalid'}).status,0);
  writeFileSync(join(web,'cordova.js'),'');
  const output=emit(stable);
  assert.equal(output.status,0,output.stderr);
  const hashes=JSON.parse(readFileSync(report,'utf8')).hashes;
  assert.deepEqual(hashes,{'index.html':createHash('sha256').update('index').digest('hex'),'assets/runtime.js':createHash('sha256').update(js).digest('hex'),'cordova.js':createHash('sha256').digest('hex')});
  assert.deepEqual(JSON.parse(readFileSync(marker,'utf8')),{buildMode:'stable-v3',sourceCommit:sha,
    versionCode:1845,versionName:'1.1.845',packageName:'com.clicpos.app',stableV3:true,
    signedV3StableOptIn:true,idlePrefetch:true,downloadOrigin:origin,hashes});
  writeFileSync(metadata,'{}');
  assert.equal(producer('# Preserve actual Gradle identity',[metadata,sha],stable).status,0);
  const result=JSON.parse(readFileSync(metadata,'utf8'));
  assert.equal(result.buildMode,'stable-v3');
  assert.equal(result.nonpromotable,false);
  assert.equal(result.operationalV3Candidate,false);
  assert.equal(result.signedV3StableOptIn,true);
  assert.equal(result.idlePrefetch,true);
});
