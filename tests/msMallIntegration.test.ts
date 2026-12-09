import assert from 'node:assert/strict';
import test from 'node:test';
import type { Transaction, ZReport } from '../types';

test('MsMall verifies credentials with no sales and retries the exact committed close', async () => {
  const requests: Array<{ url: string; data: any; headers: Record<string, string>; disableRedirects: boolean }> = [];
  let storedCredentials: string | undefined;
  let failUpload = true;
  Object.assign(globalThis, {
    androidBridge: {},
    Capacitor: {
      PluginHeaders: [
        { name: 'MsMallCredentials', methods: [{ name: 'read', rtype: 'promise' }, { name: 'write', rtype: 'promise' }] },
        { name: 'CapacitorHttp', methods: [{ name: 'post', rtype: 'promise' }] },
      ],
      nativePromise: async (plugin: string, method: string, options: any) => {
        if (plugin === 'MsMallCredentials') {
          if (method === 'read') return { value: storedCredentials };
          storedCredentials = options.value;
          return;
        }
        assert.equal(plugin, 'CapacitorHttp');
        assert.equal(method, 'post');
        requests.push(options);
        if (options.url.endsWith('/auth/token')) {
          return { status: 200, data: { access_token: 'test-token', expires_in: 3600 } };
        }
        if (options.data.rows.length && failUpload) return { status: 503 };
        return { status: 200, data: { accepted: true, received: options.data.rows.length } };
      },
    },
  });

  const service = await import('../services/msmall/msMallIntegration');
  const { dbAdapter } = await import('../services/db');
  const collections = new Map<string, Map<string, any>>();
  dbAdapter.getCollection = async name => [...(collections.get(name)?.values() ?? [])];
  dbAdapter.saveDocument = async (name, doc) => {
    const docs = collections.get(name) ?? new Map();
    docs.set(doc.id, doc);
    collections.set(name, docs);
  };

  let failLocalWrite = true;
  dbAdapter.saveDocumentSet = async entries => {
    if (failLocalWrite) throw new Error('Fixture SQLite abort');
    for (const { collection, document } of entries) await dbAdapter.saveDocument(collection, document);
  };

  const settings = {
    ...service.defaultMsMallSettings(), enabled: true,
    mallId: 'fixture-mall', localId: 'fixture-local', clientId: 'fixture-client',
    timeZone: 'America/Santo_Domingo',
  };
  await service.testMsMallConnection(settings, 'fixture-secret');
  assert.equal(requests[0].data.client_secret, 'fixture-secret');
  assert.equal(requests[0].disableRedirects, true);
  assert.deepEqual(requests[1].data.rows, []);
  assert.equal(requests[1].headers.Authorization, 'Bearer test-token');
  await service.saveMsMallSettings(settings, 'fixture-secret');
  const persisted = await service.getMsMallSettings();
  assert.equal(persisted.hasSecret, true);
  assert.equal(JSON.stringify(persisted).includes('fixture-secret'), false);
  await assert.rejects(service.testMsMallConnection({ ...settings, url: 'https://example.test' }, ''), /Client Secret/);
  assert.equal(requests.length, 2);

  const report = { id: 'close-1', terminalId: 'CAJA 1' } as ZReport;
  const sale = {
    id: 'transaction-1', displayId: 'T-123', documentType: 'TICKET',
    date: '2026-12-09T02:30:10Z', total: 118, taxAmount: 18, netAmount: 100,
    currencyCode: 'USD', exchangeRate: 61.25, ncf: 'E320000000001',
    payments: [{ amount: 118, currencyCode: 'DOP' }],
    customerName: 'Excluded from export',
  } as Transaction;
  await assert.rejects(service.persistMsMallClose(report, [sale], 'DOP'), /SQLite abort/);
  assert.equal((await dbAdapter.getCollection('zReports')).length, 0);
  await service.flushMsMallQueue();
  assert.equal(requests.length, 2, 'an uncommitted Z must not send');

  failLocalWrite = false;
  await service.persistMsMallClose(report, [
    sale,
    { ...sale, id: 'refund-1', documentType: 'REFUND' },
    { ...sale, id: 'refund-2', documentType: undefined, ncfType: 'B04' },
  ], 'DOP');
  assert.equal((await dbAdapter.getCollection('zReports')).length, 1);
  await service.flushMsMallQueue();
  const failed = await service.getMsMallStatus();
  assert.equal(failed.pending, 1);
  assert.match(failed.error ?? '', /503/);
  const sent = requests.at(-1)!.data;
  assert.equal(sent.meta.batch_id, 'CAJA 1:close-1');
  assert.deepEqual(sent.rows, [{
    documento_numero: 'transaction-1', documento_tipo: 'ticket',
    fecha_venta: '2026-12-08', hora_venta: '22:30:10',
    total_bruto: 118, total_impuesto: 18, total_neto: 100,
    ticket_numero: 'T-123', comprobante: 'E320000000001', moneda: 'USD', tasa_cambio: 61.25,
  }]);
  failUpload = false;
  await service.flushMsMallQueue(true);
  assert.deepEqual(requests.at(-1)!.data, sent);
  const completed = await service.getMsMallStatus();
  assert.equal(completed.pending, 0);
  assert.ok(completed.lastSent);
  const previousCount = requests.length;
  await service.flushMsMallQueue();
  assert.equal(requests.length, previousCount);
});
