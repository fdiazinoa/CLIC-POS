import test from 'node:test';
import assert from 'node:assert/strict';
import { fiscalClockNotice } from '../services/fiscal/FiscalClockNotice';

test('allocation rejection survives lease fallback without exposing raw server details', () => {
    const notice = fiscalClockNotice('FISCAL_DEVICE_TOKEN_INVALID','OFFLINE_FISCAL_BINDING_CHANGED');
    assert.ok(notice.reauthorize);
    assert.match(notice.text,/DEVICE_TOKEN_INVALID/);
    assert.ok(fiscalClockNotice(null,'DEVICE_TOKEN_INVALID').reauthorize);
});
test('clock, fallback, timeout and untrusted messages never prompt a token rotation', () => {
    for (const code of [null,'OFFLINE_FISCAL_CLOCK_INVALID','OFFLINE_FISCAL_BINDING_CHANGED','OFFLINE_FISCAL_PREPARATION_TIMEOUT','untrusted DEVICE_TOKEN_INVALID']) {
        const notice = fiscalClockNotice(code);
        assert.equal(notice.reauthorize,false);
        assert.doesNotMatch(notice.text,/untrusted/);
    }
});
