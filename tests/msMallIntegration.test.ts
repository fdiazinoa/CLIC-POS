import assert from 'node:assert/strict';
import test from 'node:test';
import type { Transaction, ZReport } from '../types';

test('MsMall requires ERP confirmation for closing, date range and scheduled sales', async () => {
  const requests: Array<{ url: string; data: any; headers: Record<string, string>; disableRedirects: boolean }> = [];
  let storedCredentials: string | undefined;
  let failUpload = true;
  const binding = new Map([
    ['clic_erp_sync_tenant_id', 'tenant-qa'],
    ['clic_erp_sync_company_id', 'company-qa'],
    ['clic_erp_sync_store_id', 'store-qa'],
    ['clic_erp_sync_terminal_uuid', '123e4567-e89b-42d3-a456-426614174000'],
  ]);
  Object.assign(globalThis, {
    androidBridge: {},
    localStorage: { getItem: (key: string) => binding.get(key) ?? null, setItem: () => {}, removeItem: () => {} },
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
  const storeDocument = async (name: string, doc: { id: string }) => {
    const docs = collections.get(name) ?? new Map();
    docs.set(doc.id, doc);
    collections.set(name, docs);
  };

  dbAdapter.saveDocument = storeDocument;
  dbAdapter.bulkUpsert = async (name, documents) => {
    for (const document of documents) await storeDocument(name, document);
  };
  dbAdapter.getDocument = async (name, id) => collections.get(name)?.get(id) ?? null;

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

  const report = {
    id: 'close-1', terminalId: 'CAJA 1', closedAt: new Date().toISOString(),
    recoveryMemberIds: { transactions: ['transaction-1', 'refund-1', 'refund-2'] },
  } as ZReport;
  const sale = {
    id: 'transaction-1', displayId: 'T-123', documentType: 'TICKET',
    date: '2026-12-09T02:30:10.684Z', total: 118, taxAmount: 18, netAmount: 100,
    currencyCode: 'USD', exchangeRate: 61.25, ncf: 'E320000000001',
    payments: [{ amount: 118, currencyCode: 'DOP' }],
    customerName: 'Excluded from export',
  } as Transaction;
  await dbAdapter.saveDocument('transactions', { ...sale, terminalId: 'CAJA 1' });
  await dbAdapter.saveDocument('transactions', {
    ...sale, id: 'refund-1', displayId: 'NC-1', terminalId: 'CAJA 1', documentType: 'REFUND',
    ncfType: 'E34', ncf: 'E340000000001',
  });
  await dbAdapter.saveDocument('transactions', {
    ...sale, id: 'refund-2', displayId: 'NC-2', terminalId: 'CAJA 1', ncfType: 'B04',
    ncf: 'B0400000001', total: -118, taxAmount: -18, netAmount: -100,
  });

  await service.flushMsMallQueue({ terminalId: 'CAJA 1' });
  assert.equal(requests.length, 2, 'an uncommitted Z must not send');
  await dbAdapter.saveDocument('zReports', report);
  await service.flushMsMallQueue({ terminalId: 'CAJA 1', force: true });
  assert.equal(requests.length, 2, 'manual retry must not bypass a missing ERP confirmation');
  assert.equal((await service.getMsMallStatus()).waitingForErp, 3);
  await service.rememberAppliedMsMallSales([sale.id]);
  await service.flushMsMallQueue({ primaryIdle: () => false });
  assert.equal(requests.length, 2, 'MsMall must yield while the ERP sync is running');
  await service.flushMsMallQueue();
  const failed = await service.getMsMallStatus();
  assert.equal(failed.pending, 1);
  assert.match(failed.error ?? '', /503/);
  const sent = requests.at(-1)!.data;
  assert.match(sent.meta.batch_id, /:close-1$/);
  assert.deepEqual(sent.rows, [{
    documento_numero: 'T-123', documento_tipo: 'ticket',
    fecha_venta: '2026-12-08', hora_venta: '22:30:10.68',
    total_bruto: 118, total_impuesto: 18, total_neto: 100,
    ticket_numero: 'T-123', comprobante: 'E320000000001', moneda: 'USD', tasa_cambio: 61.25,
  }]);
  failUpload = false;
  await service.flushMsMallQueue({ force: true });
  assert.deepEqual(requests.at(-1)!.data, sent);
  assert.equal((await service.getMsMallStatus()).waitingForErp, 2);
  await service.rememberAppliedMsMallSales(['refund-1', 'refund-2']);
  await service.flushMsMallQueue({ force: true });
  const refundRows = requests.at(-1)!.data.rows;
  assert.deepEqual(refundRows.map((row: any) => row.documento_numero), ['NC-1', 'NC-2']);
  for (const [index, row] of refundRows.entries()) {
    assert.equal(row.documento_tipo, 'nota_credito');
    assert.equal(row.comprobante, index === 0 ? 'E340000000001' : 'B0400000001');
    assert.deepEqual([row.total_bruto, row.total_impuesto, row.total_neto], [-118, -18, -100]);
  }
  const completed = await service.getMsMallStatus();
  assert.equal(completed.pending, 0);
  assert.ok(completed.lastSent);
  const previousCount = requests.length;
  await service.flushMsMallQueue();
  assert.equal(requests.length, previousCount);
  const { DurableOutboxRepository } = await import('../services/sync/DurableOutboxRepository');
  const readApplied = new DurableOutboxRepository({
    commitFinancialTransaction: async () => {},
    executeSQL: async (sql: string, params?: any[]) => {
      assert.match(sql, /event_type IN \('SALE_POSTED', 'SALES_CREDIT_NOTE_POSTED'\) AND status = 'APPLIED_ERP'/);
      assert.deepEqual(JSON.parse(params![0]), ['history-1', 'history-refund']);
      assert.deepEqual(params!.slice(1, 5), ['tenant-qa', '123e4567-e89b-42d3-a456-426614174000', 'company-qa', 'store-qa']);
      return [{ columns: ['aggregate_id'], values: [['history-1'], ['history-refund']] }];
    },
  } as any);
  await dbAdapter.saveDocument('transactionHistory', { ...sale, id: 'history-1', displayId: 'T-HISTORY', terminalId: 'CAJA 1' });
  await dbAdapter.saveDocument('transactionHistory', {
    ...sale, id: 'history-refund', displayId: 'NC-HISTORY', documentType: 'REFUND', terminalId: 'CAJA 1',
  });
  await dbAdapter.saveDocument('transactionHistory', {
    ...sale, id: 'missing-amounts', terminalId: 'CAJA 1', taxAmount: undefined, netAmount: undefined,
  });
  await dbAdapter.saveDocument('transactionHistory', { ...sale, id: 'other-cashier', terminalId: 'CAJA 2' });
  await dbAdapter.saveDocument('transactions', { ...sale, id: 'other-day', terminalId: 'CAJA 1', date: '2026-12-09T04:00:00Z' });
  await assert.rejects(service.queueMsMallDateRange('CAJA 1', '2026-02-30', '2026-03-04'), /rango válido/);
  assert.deepEqual(await service.queueMsMallDateRange('CAJA 1', '2026-12-08', '2026-12-08'), { queued: 2, blocked: 1 });
  assert.deepEqual(await service.queueMsMallDateRange('CAJA 1', '2026-12-08', '2026-12-08'), { queued: 0, blocked: 0 });
  await service.flushMsMallQueue({ force: true, refreshErpStatus: ids => readApplied.findErpAppliedSales(ids, {
    tenantId: 'tenant-qa', terminalId: '123e4567-e89b-42d3-a456-426614174000',
    companyId: 'company-qa', storeId: 'store-qa',
  }) });
  assert.deepEqual(requests.at(-1)!.data.rows.map((row: any) => [row.documento_numero, row.documento_tipo]), [
    ['T-HISTORY', 'ticket'], ['NC-HISTORY', 'nota_credito'],
  ]);

  await assert.rejects(service.queueMsMallDateRange('CAJA 1', '2026-12-08', '2026-12-08', 'T-123'), /más de un documento/);
  const manualTicket = { ...sale, id: 'manual-only', displayId: 'T-ONLY', terminalId: 'CAJA 1', date: '2026-12-10T15:00:00Z' };
  await dbAdapter.saveDocument('transactions', manualTicket);
  await dbAdapter.saveDocument('transactions', { ...manualTicket, id: 'manual-neighbor', displayId: 'T-OTHER' });
  await service.rememberAppliedMsMallSales(['manual-neighbor']);
  assert.deepEqual(await service.queueMsMallDateRange('CAJA 1', '2026-12-10', '2026-12-10', ' t-only '), { queued: 1, blocked: 0 });
  const beforeManual = requests.length;
  await service.flushMsMallQueue({ force: true });
  assert.equal(requests.length, beforeManual);
  await service.rememberAppliedMsMallSales(['manual-only']);
  await service.flushMsMallQueue({ force: true });
  assert.deepEqual(requests.at(-1)!.data.rows.map((row: any) => row.documento_numero), ['T-ONLY']);
  assert.deepEqual(await service.queueMsMallDateRange('CAJA 1', '2026-12-10', '2026-12-10', 'T-ONLY'), { queued: 0, blocked: 0 });

  for (const frequency of ['30', '60', '90'] as const) {
    await service.saveMsMallSettings({ ...settings, frequency: 'close' }, '');
    await service.saveMsMallSettings({ ...settings, frequency }, '');
    const { intervalFrom } = JSON.parse(storedCredentials!);
    const invoiceId = `interval-${frequency}`;
    const invoice = { ...sale, id: invoiceId, displayId: `T-I-${frequency}`, terminalId: 'CAJA 1', date: new Date(intervalFrom + 1000).toISOString() };
    await dbAdapter.saveDocument('transactions', invoice);
    const intervalRefundId = `interval-refund-${frequency}`;
    await dbAdapter.saveDocument('transactions', { ...invoice, id: intervalRefundId, displayId: `NC-I-${frequency}`, documentType: 'REFUND' });
    await service.rememberAppliedMsMallSales([invoiceId]);
    const due = intervalFrom + Number(frequency) * 60_000;
    const before = requests.length;
    await dbAdapter.saveDocument('zReports', {
      id: `close-${frequency}`, terminalId: 'CAJA 1', closedAt: invoice.date,
      recoveryMemberIds: { transactions: [invoiceId] },
    });
    await service.flushMsMallQueue({ terminalId: 'CAJA 1', now: due - 1 });
    assert.equal(requests.length, before);
    await service.flushMsMallQueue({ terminalId: 'CAJA 1', now: due });
    assert.ok(requests.length > before);
    assert.deepEqual(requests.at(-1)!.data.rows.map((row: any) => row.documento_numero), [invoice.displayId]);
    const after = requests.length;
    await service.flushMsMallQueue({ terminalId: 'CAJA 1', now: due + 1000 });
    assert.equal(requests.length, after);
    await service.rememberAppliedMsMallSales([intervalRefundId]);
    await service.flushMsMallQueue({ terminalId: 'CAJA 1', now: due + 1000 });
    assert.deepEqual(requests.at(-1)!.data.rows.map((row: any) => [row.documento_numero, row.documento_tipo]), [
      [`NC-I-${frequency}`, 'nota_credito'],
    ]);
  }

  const { bindingId } = JSON.parse(storedCredentials!);
  await dbAdapter.saveDocument('msMallCloseQueue', {
    id: 'legacy-shipment', bindingId, rows: [{ ...sent.rows[0], documento_numero: 'legacy-uuid', hora_venta: '22:30:10' }],
  });
  await service.rememberAppliedMsMallSales(['legacy-uuid']);
  await service.flushMsMallQueue({ force: true });
  assert.equal(requests.at(-1)!.data.rows[0].documento_numero, 'legacy-uuid');

  const { msMallSaleRows } = await import('../services/msmall/saleRows');
  assert.throws(() => msMallSaleRows([{ ...sale, displayId: '' }], 'USD', 'America/Santo_Domingo', []), /número de factura o ticket/);
  const [midnight] = msMallSaleRows([{ ...sale, date: '2026-12-09T03:59:59.999Z' }], 'USD', 'America/Santo_Domingo', []);
  assert.equal(midnight.fecha_venta, '2026-12-09');
  assert.equal(midnight.hora_venta, '00:00:00.00');

  binding.set('clic_erp_sync_store_id', 'other-store');
  await assert.rejects(service.queueMsMallDateRange('CAJA 1', '2026-12-08', '2026-12-08'), /otra vinculación/);
  assert.equal((await service.getMsMallStatus()).sourceChanged, true);
  await assert.rejects(service.saveMsMallSettings(settings, ''), /Client Secret/);
  await service.saveMsMallSettings(settings, 'other-fixture-secret');
  const newScope = await service.queueMsMallDateRange('CAJA 1', '2026-12-08', '2026-12-08');
  assert.ok(newScope.queued >= 2);
  assert.equal((await service.getMsMallStatus()).waitingForErp, newScope.queued);
  binding.set('clic_erp_sync_store_id', 'store-qa');
  await service.saveMsMallSettings({ ...settings, enabled: false }, 'fixture-secret');
  await assert.rejects(service.queueMsMallDateRange('CAJA 1', '2026-12-08', '2026-12-08'), /Activa/);
});
