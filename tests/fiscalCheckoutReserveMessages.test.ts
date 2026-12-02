import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_FISCAL_COMPLIANCE_CONFIG, getFiscalCheckoutReserveIssue, getFiscalReserveAlert } from '../utils/fiscal/fiscalHelpers';

test('the checkout asks for replenishment with the remaining count and configured threshold', () => {
  const config = { ...DEFAULT_FISCAL_COMPLIANCE_CONFIG, reserveAlert: { quantity: 5, percent: 0 } };
  assert.equal(getFiscalReserveAlert(6, 100, config, 'E32'), null);
  assert.equal(getFiscalReserveAlert(4, 100, config, 'E32')?.message, 'Quedan 4 comprobantes E32 en esta caja. Solicita un nuevo rango al supervisor.');
  assert.match(getFiscalReserveAlert(1, 100, config, 'E32')!.message, /^Queda 1 comprobante E32/);
  assert.equal(getFiscalReserveAlert(0, 0, config, 'E32'), null);
});

test('a confirmed depleted block differs from missing authority, ambiguous counts and expiration', () => {
  assert.match(getFiscalCheckoutReserveIssue('E32', 'OFFLINE_FISCAL_RANGE_EXHAUSTED_CONFIRMED')!, /^Se agotaron los comprobantes E32/);
  for (const code of ['MISSING_AUTHORIZATION', 'FISCAL_TERMINAL_AUTH_REQUIRED', 'OFFLINE_FISCAL_RANGE_EXHAUSTED']) {
    const issue = getFiscalCheckoutReserveIssue('E32', code);
    assert.match(issue!, /Sincroniza la caja/);
    assert.doesNotMatch(issue!, /Se agotaron/);
  }
  assert.match(getFiscalCheckoutReserveIssue('E32', 'OFFLINE_FISCAL_RANGE_EXPIRED')!, /^Venció el rango/);
});
