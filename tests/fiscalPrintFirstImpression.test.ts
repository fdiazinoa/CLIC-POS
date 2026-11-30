import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  canPrintUnsignedMSellerSaleTicket,
  DEFAULT_FISCAL_PRINT_WAIT_MS,
  MAX_FISCAL_PRINT_WAIT_MS,
  resolveFiscalPrintBudget,
  resolveFiscalPrintReadiness,
} from '../services/fiscal/FiscalPrintEvidence';
import { fiscalStatusSourceChecksum } from '../services/fiscal/FiscalStatusProof';

/** Signed ERP workflow state for a sale that only gets its signature after the first polls. */
async function workflowFixture(retainedSale = false, ncfType: 'E31' | 'E32' = 'E31') {
  const binding = JSON.stringify(['tenant', 'terminal', 'device', 'https://erp.invalid', 'https://erp.invalid']);
  const ncf = ncfType + '0000001021';
  const tx: any = {
    id: 'original', displayId: 'TCK-1021', date: '2026-10-16T03:30:00Z', terminalId: 'terminal', ncf, electronicNcf: ncf,
    ncfType, customerSnapshot: { name: 'Comprador', taxId: '101010101' }, currency: 'DOP', fiscalEnvironment: 0,
    fiscalProvider: 'MSELLER', fiscalSyncStatus: 'PENDING', v3Binding: binding,
    v3InventoryBaseline: JSON.stringify([binding, 'S', 1, 1, 'C']),
    items: [{ id: 'P', cartId: 'P', name: 'Water', quantity: 1, price: 352, netAmount: 352, taxAmount: 0, totalAmount: 352, v3SaleAuthority: { binding } }],
    payments: [{ method: 'CASH', amount: 352 }], total: 352, netAmount: 352, taxAmount: 0,
    ...(retainedSale ? { fiscalWorkflowCheckoutId: 'permit', status: 'COMPLETED', documentType: 'TICKET' } : {}),
    fiscalIssuance: { issuerRnc: '130090752', tenantId: 'tenant', companyId: 'company', terminalId: 'terminal' },
  };
  const envelope = { transaction: JSON.parse(JSON.stringify(tx)) };
  const scope = { tenantId: 'tenant', companyId: 'company', storeId: 'store', terminalId: 'terminal', deviceId: 'device' };
  const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  const { sha256Utf8 } = await import('../services/sync/LargeMasterSyncV3Client');
  const state: any = {
    schemaVersion: 2, source: 'ERP_POS_FISCAL_WORKFLOW_V2', mode: 'WORKFLOW', transactionId: tx.id, workflowId: 'permit', permitId: 'permit',
    scope, issuerRnc: '130090752', environment: 0, ncf: tx.ncf, ncfType, currency: 'DOP', exchangeRate: 1, total: 352,
    saleEventId: 'event', originalSourceEnvelope: envelope,
    originalDigestV2: await sha256Utf8(JSON.stringify(canonical({ schemaVersion: 2, source: 'POS_ORIGINAL_ENVELOPE_V2', scope, saleEventId: 'event', payload: envelope }))),
    checksumV1: await fiscalStatusSourceChecksum(tx), observationVersion: 3, draftRevision: 1,
    decision: 'ACCEPTED_CONDITIONAL', state: 'ACCEPTED_CONDITIONAL', buyer: { name: 'Comprador fiscal efectivo', taxId: '101010101' },
    canCorrect: false, observedAt: '2026-10-18T03:31:00Z', history: [],
    signature: {
      schemaVersion: 1,
      qrUrl: ncfType === 'E32'
        ? `https://fc.dgii.gov.do/testecf/ConsultaTimbreFC?RncEmisor=130090752&ENCF=${ncf}&MontoTotal=352.00&CodigoSeguridad=NVrTbH`
        : `https://ecf.dgii.gov.do/testecf/ConsultaTimbre?RncEmisor=130090752&RncComprador=101010101&ENCF=${ncf}&FechaEmision=15-10-2026&MontoTotal=352.00&FechaFirma=15-10-2026%2023%3A30%3A53&CodigoSeguridad=NVrTbH`,
      securityCode: 'NVrTbH', signedAt: '15-10-2026 23:30:53',
    },
  };
  return { tx, state };
}

test('la primera impresión espera la firma tardía y la devuelve aunque DGII siga pendiente', async () => {
  const { fiscalWorkflowV2Client } = await import('../services/fiscal/FiscalWorkflowV2Client');
  const f = await workflowFixture();
  f.state.decision = 'PENDING';
  f.state.state = 'SIGNED_PENDING';
  const before = JSON.stringify(f.tx);
  const oldCached = fiscalWorkflowV2Client.cached, oldConsult = fiscalWorkflowV2Client.consult, oldEnabled = fiscalWorkflowV2Client.enabled;
  let ready = false;
  const startedAt = Date.now();
  const signatureArrivesAfterMs = 200;
  fiscalWorkflowV2Client.enabled = () => true;
  fiscalWorkflowV2Client.cached = async () => ready ? f.state : null;
  fiscalWorkflowV2Client.consult = async () => {
    if (Date.now() - startedAt >= signatureArrivesAfterMs) ready = true;
    return ready ? f.state : { ...f.state, signature: undefined, decision: 'PENDING', state: 'PENDING' };
  };
  try {
    const display = await resolveFiscalPrintReadiness(f.tx, { timeoutMs: 10000 });
    assert.ok(display, 'la primera impresión debe capturar la firma que no llegó en la primera consulta');
    assert.match(display.qrUrl, /ConsultaTimbre/);
    assert.equal(display.certifiedNcf, 'E310000001021');
    assert.equal(display.dgiiAccepted, false);
    assert.equal(JSON.stringify(f.tx), before, 'la venta retenida nunca se reescribe por imprimir');
  } finally {
    fiscalWorkflowV2Client.cached = oldCached; fiscalWorkflowV2Client.consult = oldConsult; fiscalWorkflowV2Client.enabled = oldEnabled;
  }
});

test('un timeout corto cae a la impresión genérica sin retener ni mutar la venta', async () => {
  const { fiscalWorkflowV2Client } = await import('../services/fiscal/FiscalWorkflowV2Client');
  const f = await workflowFixture();
  const before = JSON.stringify(f.tx);
  const oldCached = fiscalWorkflowV2Client.cached, oldConsult = fiscalWorkflowV2Client.consult, oldEnabled = fiscalWorkflowV2Client.enabled;
  fiscalWorkflowV2Client.enabled = () => true;
  fiscalWorkflowV2Client.cached = async () => null;
  fiscalWorkflowV2Client.consult = async () => ({ ...f.state, signature: undefined, decision: 'PENDING', state: 'PENDING' });
  try {
    const start = Date.now();
    assert.equal(await resolveFiscalPrintReadiness(f.tx, { timeoutMs: 150 }), undefined);
    assert.ok(Date.now() - start < 1500);
    assert.equal(JSON.stringify(f.tx), before);
  } finally {
    fiscalWorkflowV2Client.cached = oldCached; fiscalWorkflowV2Client.consult = oldConsult; fiscalWorkflowV2Client.enabled = oldEnabled;
  }
});

test('el presupuesto de espera mantiene default 8 s, amplía hasta 60 s y nunca es negativo', () => {
  assert.equal(DEFAULT_FISCAL_PRINT_WAIT_MS, 8000);
  assert.equal(MAX_FISCAL_PRINT_WAIT_MS, 60000);
  assert.equal(resolveFiscalPrintBudget(), 8000, 'reimpresión sin opciones conserva 8 s');
  assert.equal(resolveFiscalPrintBudget(undefined), 8000);
  assert.equal(resolveFiscalPrintBudget(30000), 30000, 'el tope admite presupuestos ampliados');
  assert.equal(resolveFiscalPrintBudget(10000), 10000, 'primera impresión espera hasta 10 s');
  assert.equal(resolveFiscalPrintBudget(15000), 15000);
  assert.equal(resolveFiscalPrintBudget(90000), 60000, 'tope duro configurable');
  assert.equal(resolveFiscalPrintBudget(0), 0);
  assert.equal(resolveFiscalPrintBudget(-5), 0);
  assert.equal(resolveFiscalPrintBudget(Number.NaN), 8000);
});

test('el ticket pasa su presupuesto y exige firma fiscal fuera del ticket sin timbre permitido', () => {
  const printer = readFileSync(new URL('../utils/printer.ts', import.meta.url), 'utf8');
  assert.match(printer, /fiscalWaitMs\?: number/);
  assert.match(printer, /resolveFiscalPrintReadiness\(transaction,\s*\{\s*waitForSignature, useRealtimeHint, timeoutMs: useRealtimeHint \? undefined : options\.fiscalWaitMs/);
  assert.match(printer, /canPrintUnsignedMSellerSaleTicket\(retained\)/);
  assert.match(printer, /if \(!allowUnsignedSaleTicket\) throw new PrintOutputError\('MSELLER_SIGNATURE_REQUIRED'\)/);
  assert.match(printer, /printTicketInternal\(transaction, config, undefined, true\)/);
  assert.match(printer, /unsignedSaleTicket \|\| receiptConfig\?\.showQr/);
  assert.match(printer, /if \(waitForSignature && !isVerifiedFiscalPrintDisplay\(fiscalPrint\)\)/);

  const payment = readFileSync(new URL('../components/PaymentModal.tsx', import.meta.url), 'utf8');
  assert.match(payment, /fiscalWaitMs: 10000/);
  assert.match(payment, /'Generando comprobante fiscal firmado…'/);
  assert.match(payment, /ticket con QR interno se envió a impresión/);
  assert.match(payment, /printTicketPending\.current/);
  assert.match(payment, /if \(accepted && !canStartNewSale\) onClose\(\);/);

  const history = readFileSync(new URL('../components/TicketHistory.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(history, /fiscalWaitMs/, 'las reimpresiones desde historial mantienen el default corto');
});


test('429 imprime el QR interno y una reimpresión explícita puede imprimir el original firmado pendiente', async t => {
  const { fiscalWorkflowV2Client: client } = await import('../services/fiscal/FiscalWorkflowV2Client');
  const { printTicket } = await import('../utils/printer');
  const { dbAdapter } = await import('../services/db');
  const { PrintRouterService } = await import('../services/printer/PrintRouterService');
  const { tx: retained, state } = await workflowFixture(true, 'E32');
  const config: any = {
    currencySymbol: 'RD$', taxRate: 0, taxes: [], receiptConfig: { showQr: false },
    companyInfo: { name: 'Synthetic' }, currencies: [],
  };
  assert.equal(canPrintUnsignedMSellerSaleTicket(retained), true);
  assert.equal(canPrintUnsignedMSellerSaleTicket(undefined), false);
  assert.equal(canPrintUnsignedMSellerSaleTicket({ ...retained, ncfType: 'E34', documentType: 'REFUND' }), false);
  assert.equal(canPrintUnsignedMSellerSaleTicket({ ...retained, status: 'PENDING' }), false);
  assert.equal(canPrintUnsignedMSellerSaleTicket({ ...retained, payments: [{ method: 'CREDIT', amount: 352 }] }), false);
  assert.equal(canPrintUnsignedMSellerSaleTicket({ ...retained, payments: [] }), false);

  let cached = null as typeof state | null;
  const consult = t.mock.method(client, 'consult', async () => ({
    ...state, decision: 'PENDING', state: 'OUTCOME_UNKNOWN', reason: 'FISCAL_WORKFLOW_PROVIDER_HTTP_429', signature: undefined,
  }));
  t.mock.method(client, 'enabled', () => true);
  t.mock.method(client, 'cached', async () => cached);
  t.mock.method(dbAdapter, 'getDocument', async () => retained);
  t.mock.method(dbAdapter, 'getCollection', async () => []);
  const jobs: Array<{ referenceId: string; payload: Buffer }> = [];
  t.mock.method(PrintRouterService, 'routeAndPrintEscPos', async ({ referenceId, escPosBase64 }) => {
    jobs.push({ referenceId, payload: Buffer.from(escPosBase64, 'base64') });
    return true;
  });

  const before = JSON.stringify(retained);
  let unsignedNotices = 0;
  const printing = printTicket(retained, config, undefined, {
    fiscalWaitMs: 80, onUnsignedSaleTicket: () => { unsignedNotices += 1; },
  });
  assert.equal(printTicket(retained, config), printing);
  assert.equal(await printing, true);
  assert.ok(consult.mock.callCount() > 0);
  assert.equal(jobs.length, 1);
  assert.equal(unsignedNotices, 1);
  assert.equal(jobs[0].referenceId, 'original:unsigned-ticket');
  const unsigned = jobs[0].payload.toString('utf8');
  assert.match(unsigned, /FACTURA DE VENTA/);
  assert.match(unsigned, /SIN TIMBRE FISCAL/);
  assert.match(unsigned, /e-NCF reservado: E320000001021/);
  assert.match(unsigned, /352\.00/);
  assert.match(unsigned, /ESCANEA ESTE TICKET/);
  const internalQr = Buffer.concat([Buffer.from([0x31, 0x50, 0x30]), Buffer.from(retained.displayId)]);
  assert.ok(jobs[0].payload.includes(internalQr), 'imprime el QR del ticket aun con showQr desactivado');
  assert.doesNotMatch(unsigned, /CONSTANCIA DE PAGO|ConsultaTimbre|Codigo de seguridad|COMPROBANTE ELECTRONICO FIRMADO/);
  assert.equal(JSON.stringify(retained), before);

  cached = { ...state, decision: 'PENDING', state: 'SIGNED_PENDING' };
  assert.equal(await printTicket(retained, config), true);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[1].referenceId, 'original');
  const signed = jobs[1].payload.toString('utf8');
  assert.match(signed, /E320000001021/);
  assert.match(signed, /Codigo de seguridad: NVrTbH/);
  assert.match(signed, /ConsultaTimbreFC/);
  assert.match(signed, /DGII: Pendiente de confirmacion/);
  assert.doesNotMatch(signed, /SIN TIMBRE FISCAL|e-NCF reservado/);
  assert.equal(JSON.stringify(retained), before);
});

test('la ruta HTML del ticket sin timbre contiene el QR interno y conserva el e-NCF reservado', async t => {
  const { fiscalWorkflowV2Client: client } = await import('../services/fiscal/FiscalWorkflowV2Client');
  const { printTicket } = await import('../utils/printer');
  const { dbAdapter } = await import('../services/db');
  const { nativePrintBridge } = await import('../services/printer/NativePrintBridge');
  const { PrintRouterService } = await import('../services/printer/PrintRouterService');
  const { tx, state } = await workflowFixture(true, 'E32');
  const config: any = {
    currencySymbol: 'RD$', taxRate: 0, taxes: [], receiptConfig: { showQr: false },
    companyInfo: { name: 'Synthetic' }, currencies: [],
  };
  Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  t.mock.method(nativePrintBridge, 'getRuntime', () => 'WEB');
  t.mock.method(client, 'enabled', () => true);
  t.mock.method(client, 'cached', async () => null);
  t.mock.method(client, 'consult', async () => ({
    ...state, decision: 'PENDING', state: 'OUTCOME_UNKNOWN', signature: undefined,
  }));
  t.mock.method(dbAdapter, 'getDocument', async () => tx);
  t.mock.method(dbAdapter, 'getCollection', async () => []);
  t.mock.method(PrintRouterService, 'routeAndPrintEscPos', async () => false);
  const htmlJob = t.mock.method(PrintRouterService, 'routeAndPrintHtml', async () => true);

  assert.equal(await printTicket(tx, config, undefined, { fiscalWaitMs: 80 }), true);
  assert.equal(htmlJob.mock.callCount(), 1);
  const { html, referenceId } = htmlJob.mock.calls[0].arguments[0];
  assert.equal(referenceId, 'original:unsigned-ticket');
  assert.match(html, /FACTURA DE VENTA/);
  assert.match(html, /SIN TIMBRE FISCAL/);
  assert.match(html, /e-NCF reservado: E320000001021/);
  assert.match(html, /<div id="qrcode"><svg/);
  assert.doesNotMatch(html, /CONSTANCIA DE PAGO|fiscal-qrcode|Código de seguridad/);
});
