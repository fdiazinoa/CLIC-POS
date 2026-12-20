import assert from 'node:assert/strict';
import test from 'node:test';
import {
  projectBootCredentials, readTerminalCredentials, readTerminalCredentialsSync,
  setTerminalCredentialNativeReaderForTests, setTerminalCredentialNativeWriterForTests,
  awaitTerminalCredentialWrites,
} from '../services/sync/TerminalCredentialStore';

const key = 'clic_terminal_credentials_v1';
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const native = {
  deviceId: 'qa-device', erpTerminalId: id, terminalId: id, deviceToken: 'fixture',
  tenantId: 'tenant', erpTenantId: 'tenant', companyId: 'company', storeId: 'store',
  authStatus: 'BOUND', syncToken: 'fixture-session',
};
const gap = { ...native, terminalId: null, erpTerminalId: null, identityMigrationRequired: true };

function setup() {
  const values = new Map<string, string>([['CLIC_POS_DEVICE_ID', native.deviceId]]);
  const storage = {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, String(v)),
    removeItem: (k: string) => values.delete(k),
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  setTerminalCredentialNativeReaderForTests(async () => JSON.stringify(native));
  return values;
}

test('boot repairs absent and normalized BOUND mirrors on the same device without rewriting Preferences', async () => {
  const writes: string[] = [];
  setTerminalCredentialNativeWriterForTests(async v => { writes.push(v); });
  for (const source of [null, gap]) {
    const values = setup();
    if (source) values.set(key, JSON.stringify(source));
    readTerminalCredentialsSync();
    for (let i = 0; i < 2; i++) {
      const c = await readTerminalCredentials();
      assert.equal(c.erpTerminalId, id);
      assert.equal(projectBootCredentials(c, native.deviceId), true);
      assert.equal(values.get('clic_erp_sync_terminal_id'), id);
      assert.equal(readTerminalCredentialsSync().terminalId, id);
    }
  }
  await awaitTerminalCredentialWrites();
  assert.deepEqual(writes, []);
});

test('refuses explicit removal, scope mismatch, takeover, token rotation and unresolved projections', async () => {
  for (const patch of [
    { authStatus: 'REVOKED' }, { identityMigrationRequired: false }, { companyId: 'other' },
    { deviceId: 'other' }, { tenantId: 'other' }, { storeId: 'other' }, { syncToken: 'rotated' },
    { deviceToken: 'rotated' }, { terminalId: '11111111-1111-4111-8111-111111111111' },
  ]) {
    const values = setup();
    const doc = JSON.stringify({ ...gap, ...patch });
    values.set(key, doc);
    await assert.rejects(readTerminalCredentials(), /CONFLICT/);
    assert.equal(values.get(key), doc);
  }
  for (const [k, v] of [
    ['clic_sync_last_auth_error', 'DEVICE_SUPERSEDED'], ['clic_sync_auth_status', 'NEEDS_REAUTH'],
    ['clic_terminal_binding_status', 'TOKEN_INVALID'], ['clic_terminal_auth_envelope_projection_v1', '1'],
  ]) {
    const values = setup();
    values.set(k, v);
    await assert.rejects(readTerminalCredentials(), /CONFLICT/);
    assert.equal(values.has(key), false);
  }
});

test('native read failure and concurrent rotation cannot overwrite newer web credentials', async () => {
  const values = setup();
  setTerminalCredentialNativeReaderForTests(async () => { throw Error('read failed'); });
  await assert.rejects(readTerminalCredentials(), /read failed/);
  const newer = JSON.stringify({ ...native, syncToken: 'new' });
  setTerminalCredentialNativeReaderForTests(async () => {
    values.set(key, newer);
    return JSON.stringify(native);
  });
  await assert.rejects(readTerminalCredentials(), /SESSION_CHANGED/);
  assert.equal(values.get(key), newer);
  values.set('clic_sync_auth_status', 'REVOKED');
  assert.equal(projectBootCredentials(native, native.deviceId), false);
  assert.equal(values.get(key), newer);
});

test('a complete BOUND mirror cannot mask a native revocation or scope conflict', async () => {
  for (const patch of [
    { authStatus: 'REVOKED' }, { authStatus: 'REVOKED', terminalId: null, erpTerminalId: null },
    { companyId: 'other' }, { storeId: 'other' }, { tenantId: 'other' },
  ]) {
    const values = setup();
    values.set(key, JSON.stringify(native));
    setTerminalCredentialNativeReaderForTests(async () => JSON.stringify({ ...native, ...patch }));
    await assert.rejects(readTerminalCredentials(), /CONFLICT/);
    assert.equal(values.get(key), JSON.stringify(native));
  }
});

test('first install without any credentials remains unbound', async () => {
  const values = setup();
  setTerminalCredentialNativeReaderForTests(async () => null);
  const result = await readTerminalCredentials();
  assert.equal(projectBootCredentials(result, native.deviceId), true);
  assert.equal(values.has(key), false);
});
