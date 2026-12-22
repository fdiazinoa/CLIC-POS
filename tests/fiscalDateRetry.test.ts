import assert from 'node:assert/strict';
import test from 'node:test';
import {createFiscalReconciliation} from '../services/fiscal/OfflineFiscalReconciliation';

function setup() {
  let visible = true, online = true, calls = 0;
  const states: string[] = [];
  let check = async () => ({reason: 'OFFLINE_FISCAL_PREPARATION_TIMEOUT'});
  const queue = createFiscalReconciliation({
    check: () => { calls++; return check(); },
    visible: () => visible, online: () => online,
  });
  const dispose = queue.subscribe(state => states.push(state));
  return {queue, states, dispose, calls: () => calls,
    show: (value: boolean) => { visible = value; queue.visibility(); },
    connect: (value: boolean) => { online = value; },
    response: (fn: typeof check) => { check = fn; },
  };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('no healthy retries, bounded schedule and recovery on a later online signal', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = setup();
  await f.queue.run('online');
  f.show(true);
  assert.equal(f.calls(), 0);
  f.queue.degraded('OFFLINE_FISCAL_CLOCK_INVALID');
  for (const [n, delay] of [1000,2000,4000,8000,16000,60000,120000].entries()) {
    f.queue.degraded('OFFLINE_FISCAL_CLOCK_INVALID');
    t.mock.timers.tick(delay-1);
    await flush();
    assert.equal(f.calls(), n);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(f.calls(), n+1);
  }
  assert.equal(f.states.at(-1), 'exhausted');
  t.mock.timers.tick(600000);
  assert.equal(f.calls(), 7);
  f.response(async () => ({reason:'READY_ALLOCATION'}));
  assert.equal(await f.queue.run('online'), true);
  assert.equal(f.states.at(-1), 'ready');
  await f.queue.run('online');
  assert.equal(f.calls(), 8);
  f.dispose();
});

test('manual action is immediate and single flight across reconnect and visible signals', async () => {
  const f = setup();
  f.connect(false);
  assert.equal(await f.queue.run('manual'), false);
  assert.deepEqual(f.states,['offline']);
  f.connect(true);
  f.response(async () => ({reason:'READY_V1'}));
  const manual = f.queue.run('manual');
  assert.equal(f.states.at(-1),'checking');
  assert.equal(manual, f.queue.run('online'));
  f.show(true);
  assert.equal(await manual, true);
  assert.equal(f.calls(),1);
  f.dispose();
});

test('authorization, permanent and binding errors stop automatic work even during a transient failure', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const reason of ['DEVICE_TOKEN_INVALID','NEEDS_REAUTH','OFFLINE_FISCAL_BINDING_CHANGED','FISCAL_RANGE_EXHAUSTED','READY_UNKNOWN']) {
    const f = setup();
    f.response(async () => {
      f.queue.degraded(reason);
      return {reason:'TIMEOUT'};
    });
    assert.equal(await f.queue.run('manual'),false);
    assert.equal(f.states.at(-1),'paused');
    f.show(false);f.show(true);
    await f.queue.run('online');
    t.mock.timers.tick(1000000);await flush();
    assert.equal(f.calls(),1);
    f.dispose();
  }
});

test('hide and detach discard stale success, visible restarts only pending work', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = setup();
  let complete!: (value: {reason:string}) => void;
  f.response(() => new Promise(resolve => { complete = resolve; }));
  const stale = f.queue.run('manual');
  await flush();
  f.show(false);
  complete({reason:'READY_V1'});
  assert.equal(await stale,false);
  f.show(true);await flush();
  assert.equal(f.calls(),2);
  f.dispose();
  complete({reason:'READY_V1'});
  await flush();
  assert.ok(!f.states.includes('ready'));
  t.mock.timers.tick(600000);
  assert.equal(f.calls(),2);
});

test('a blocked clock during a failed network read preserves the transient cause for this attempt only', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = setup();
  let network = true;
  f.response(async () => {
    if (network) f.queue.degraded('OFFLINE_FISCAL_NETWORK_ERROR');
    f.queue.degraded('OFFLINE_FISCAL_CLOCK_INVALID');
    return {reason:'PREPARATION_FAILED', code:'OFFLINE_FISCAL_PREPARATION_FAILED'};
  });
  await f.queue.run('manual');
  assert.equal(f.states.at(-1),'pending');
  network = false;
  await f.queue.run('online');
  assert.equal(f.states.at(-1),'paused');
  f.show(false); f.show(true);
  assert.equal(f.states.at(-1),'paused');
  assert.equal(f.calls(),2);
  f.response(async () => ({reason:'READY_V1'}));
  f.queue.sessionChanged();
  t.mock.timers.tick(1000);await flush();
  assert.equal(f.states.at(-1),'ready');
  f.queue.sessionChanged();
  t.mock.timers.tick(10000);await flush();
  assert.equal(f.calls(),3);
  f.dispose();
});

test('real preparation distinguishes a rejected request from a failed fetch without touching the network', async () => {
  const {createFiscalWorkflowV2Client} = await import('../services/fiscal/FiscalWorkflowV2Client');
  const {subscribeFiscalReconciliation} = await import('../services/fiscal/OfflineFiscalReconciliation');
  const scope = {tenantId:'qa',companyId:'qa',storeId:'qa',terminalId:'qa',deviceId:'qa'};
  const host = new EventTarget();
  Object.defineProperty(globalThis,'window',{configurable:true,value:host});
  try {
    for (const status of [0,403,401,429,503]) {
      const states:string[]=[];
      const dispose=subscribeFiscalReconciliation(state=>states.push(state));
      try {
        let calls=0;
        const client=createFiscalWorkflowV2Client({
          store:()=>({saveAllocation:async()=>{},refillOperation:async()=>'qa',currentCheckout:async()=>null}),
          readOfflineAuthority:async()=>({scope,bindingHash:'qa'}),
          readAuth:()=>({base:'https://test.invalid',headers:{},descriptor:scope,assertCurrent(){}}),
          fetchImpl:async()=>{
            calls++;
            if(status)return {ok:false,status,json:async()=>{ if(status===403)return {};throw SyntaxError('Not JSON'); }};
            throw new TypeError('Failed to fetch');
          },
        } as any);
        await client.prepareOfflineAuthority();
        assert.equal(calls,1);
        assert.equal(states.at(-1),[401,403].includes(status)?'paused':'pending');
        assert.equal((await client.offlineReadiness()).reason,'PREPARATION_FAILED');
      } finally { dispose(); }
    }
  } finally { Reflect.deleteProperty(globalThis,'window'); }
});

test('an intermediate clock ok joins the current check and cannot confirm an exhausted reserve', async () => {
  const f = setup();
  f.response(async () => {
    void f.queue.run('verify');
    return {reason:'FISCAL_RANGE_EXHAUSTED'};
  });
  assert.equal(await f.queue.run('manual'),false);
  assert.equal(f.calls(),1);
  assert.deepEqual(f.states,['checking','paused']);
  f.dispose();
});

test('a client failure captured before unmount cannot rearm another context', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = setup();
  const stale = f.queue.capture();
  f.dispose();
  stale('TIMEOUT');
  t.mock.timers.tick(120000); await flush();
  assert.equal(f.calls(),0);
});

test('an external clock update may verify local readiness while network retries remain paused', async () => {
  const queue = createFiscalReconciliation({
    online: () => false, visible: () => true,
    check: async (_, localOnly) => {
      assert.equal(localOnly,true);
      return {reason:'READY_ALLOCATION'};
    },
  });
  queue.degraded('DEVICE_TOKEN_INVALID');
  assert.equal(await queue.run('online'), false);
  assert.equal(await queue.run('verify'), true);
});

test('successful local verification after reauthorization cancels the session retry', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = setup();
  f.queue.degraded('DEVICE_TOKEN_INVALID');
  f.queue.sessionChanged();
  f.response(async () => ({reason:'READY_V1'}));
  assert.equal(await f.queue.run('verify'), true);
  t.mock.timers.tick(600000);
  await flush();
  assert.equal(f.calls(),1);
  assert.equal(f.states.at(-1),'ready');
  f.dispose();
});
