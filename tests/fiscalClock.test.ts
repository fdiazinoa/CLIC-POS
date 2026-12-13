import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveFiscalTime,validateSample} from '../services/db/FiscalClock';
const sample = {wall: 1000000,server:1000135,elapsed:5000,boot:3};
test('Android uses elapsed time despite small changes to wall time',()=>{
  assert.equal(resolveFiscalTime(sample,{boot:3,elapsed:15000},1013000,48606356),1010135);
});
test('reboot, missing anchor and elapsed rollback require calibration',()=>{
  const tick={boot:3,elapsed:15000};
  for(const t of [null,{...tick,boot:4},{...tick,elapsed:10}])
    assert.throws(()=>resolveFiscalTime(sample,t,1010000,0),/CLOCK/);
  assert.throws(()=>resolveFiscalTime(undefined,tick,1010000,135),/CLOCK/);
  for (const wall of [2010000,900000, 86400000])
    assert.equal(resolveFiscalTime(sample,tick,wall,0),1010135);
});
test('the ERP calendar crosses Santo Domingo midnight while Android is behind',()=>{
  const server=Date.parse('2026-12-14T03:59:59Z');
  const fiscal=resolveFiscalTime({...sample, server},{boot:3,elapsed:7000},server-3600000,0);
  assert.equal(new Date(fiscal).toISOString(),'2026-12-14T04:00:01.000Z');
  validateSample(server,server-3600000);
  assert.throws(()=>validateSample(fiscal,server),/CLOCK_INVALID/);
});
