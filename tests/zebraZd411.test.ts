import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { BusinessConfig, LabelTemplate, PrinterDevice } from '../types';
import { db } from '../utils/db';
import { printLabelsFromTemplate } from '../utils/labelPrinter';
import { nativePrintBridge, type NativeEscPosPayload } from '../services/printer/NativePrintBridge';
import { offlinePrintQueueService, type OfflinePrintQueueItem } from '../services/printer/OfflinePrintQueueService';
import { PrintOutputError } from '../services/printer/PrintFeedback';
import { PrintRouterService } from '../services/printer/PrintRouterService';
import { buildZebraZd411HardwareTestPayload, buildZebraZd411LabelPayload, isZebraZd411UsbLabel } from '../services/printer/ZebraZd411';

const zebra: PrinterDevice = {
  id: 'usb:2655:123:2007', name: 'Zebra Technologies ZTC ZD411-203dpi ZPL',
  address: '/dev/bus/usb/002/007', connection: 'USB', type: 'LABEL', status: 'CONNECTED',
};
const other: PrinterDevice = {
  id: 'another-usb', name: 'Tickera', address: '/dev/bus/usb/002/008', connection: 'USB', type: 'TICKET', status: 'CONNECTED',
};
const config = { availablePrinters: [zebra, other], terminals: [], currencySymbol: 'RD$' } as BusinessConfig;
const fieldHex = (text: string) => [...Buffer.from(text)].map(byte => '_' + byte.toString(16).padStart(2, '0').toUpperCase()).join('');
const decode = (base64: string) => Buffer.from(base64, 'base64').toString('ascii');
const template: LabelTemplate = {
  id: 'art', name: 'Artículo', category: 'ARTICLE', widthMm: 40, heightMm: 25,
  elements: [
    { id: 'name', type: 'TEXT', dataSource: 'PRODUCT_NAME', x: 2, y: 2, width: 36, height: 6, content: '' },
    { id: 'barcode', type: 'BARCODE', dataSource: 'PRODUCT_SKU', x: 2, y: 9, width: 31, height: 9, content: '' },
    { id: 'price', type: 'TEXT', dataSource: 'PRODUCT_PRICE', x: 15, y: 19, width: 18, height: 5, content: '$99.00' },
  ],
};
const record = { productId: 'a', productName: 'Café ^XZ ~JA _5E', sku: '8884329118550', copies: 3 };

test('detects only the Zebra ZD411 203 dpi USB label profile', () => {
  assert.equal(isZebraZd411UsbLabel(zebra), true);
  assert.equal(isZebraZd411UsbLabel({ ...zebra, connection: 'NETWORK' }), false);
  assert.equal(isZebraZd411UsbLabel({ ...zebra, type: 'TICKET' }), false);
  assert.equal(isZebraZd411UsbLabel({ ...zebra, name: 'ZD411-300dpi ZPL' }), false);
  assert.equal(isZebraZd411UsbLabel({ ...zebra, name: 'ZD421-203dpi ZPL' }), false);
  assert.equal(isZebraZd411UsbLabel({ ...zebra, name: 'ZD411-203dpi EPL' }), false);
});

test('hardware test is one 40x25 mm ZPL label and does not change persistent settings', () => {
  const zpl = decode(buildZebraZd411HardwareTestPayload());
  assert.match(zpl, /^\^XA\^CI28\^PW320\^LL200/);
  assert.match(zpl, /\^PQ1\^XZ$/);
  assert.ok(zpl.includes('^FH_^FD' + fieldHex('Prueba CLIC POS')));
  assert.doesNotMatch(zpl, /\^JUS|~JC|~JA/);
});

test('replaces all ASCII controls with spaces without modifying Unicode or printable bytes', () => {
  const controls = String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i), 127);
  const row = { ...record, productName: 'Café' + controls + '~ñ' };
  const zpl = decode(buildZebraZd411LabelPayload(template, [row], (element, data) =>
    element.type === 'BARCODE' ? data.sku : data.productName));
  assert.ok(zpl.includes('^FH_^FD' + fieldHex('Café' + ' '.repeat(33) + '~ñ') + '^FS'));
});

test('encodes UTF-8 and ZPL delimiters as field data and rejects dimensions beyond the ZD411 print width', () => {
  const zpl = decode(buildZebraZd411LabelPayload(template, [record], (element, row) =>
    element.type === 'BARCODE' ? row.sku : row.productName));
  assert.ok(zpl.includes('^FH_^FD' + fieldHex(record.productName)));
  assert.ok(zpl.includes(fieldHex('>;888432911855>60')));
  assert.match(zpl, /\^BCN,72,N,N,N/);
  assert.match(zpl, /\^PQ3\^XZ$/);
  assert.equal(zpl.match(/\^XZ/g)?.length, 1);
  assert.doesNotMatch(zpl, /~JA/);
  assert.throws(() => buildZebraZd411LabelPayload({ ...template, widthMm: 60 }, [record], () => ''), /56 mm/);
  assert.throws(() => buildZebraZd411LabelPayload(template, [{ ...record, copies: 1.3 }], () => ''), /Cantidad/);
});

test('label modal uses exact ZPL target, omits sample price, preserves zero and protects authorized price', async t => {
  const sent: Array<{ id: string; zpl: string }> = [];
  const route = t.mock.method(PrintRouterService, 'routeAndPrintZpl', async (_config: BusinessConfig, id: string, raw: string) => {
    sent.push({ id, zpl: decode(raw) });
  });
  const esc = t.mock.method(PrintRouterService, 'routeAndPrintEscPos', async () => { throw Error('unexpected ESC/POS'); });
  const html = t.mock.method(PrintRouterService, 'routeAndPrintHtml', async () => { throw Error('unexpected HTML'); });
  const queued = t.mock.method(offlinePrintQueueService, 'enqueueJob', async payload => ({ ...payload }) as OfflinePrintQueueItem);

  assert.equal((await printLabelsFromTemplate({ config, template, records: [record] })).method, 'silent');
  assert.equal(sent[0].id, zebra.id);
  assert.ok(!sent[0].zpl.includes(fieldHex('$99.00')));
  await printLabelsFromTemplate({ config, template, records: [{ ...record, price: 0 }] });
  assert.ok(sent[1].zpl.includes(fieldHex('RD$0.00')));

  const protectedTemplate: LabelTemplate = { ...template, elements: template.elements.map(element => element.id === 'price'
    ? { ...element, dataSource: 'PRODUCT_LABEL_PRICE' } : element) };
  const protectedRecord = { ...record, labelPrice: { amountCents: 1234, currencyCode: 'USD' } };
  assert.equal((await printLabelsFromTemplate({ config, template: protectedTemplate, records: [protectedRecord] })).printed, true);
  assert.ok(sent[2].zpl.includes(fieldHex('US$12.34')));
  let authorityChecks = 0;
  const stale = await printLabelsFromTemplate({ config, template: protectedTemplate, records: [protectedRecord],
    assertPriceAuthority: async () => { if (++authorityChecks === 2) throw Error('stale'); } });
  assert.equal(stale.priceAuthorityChanged, true);
  assert.equal(sent.length, 3);

  route.mock.mockImplementation(async () => { throw new PrintOutputError('ZPL_USB_UNAVAILABLE'); });
  assert.equal((await printLabelsFromTemplate({ config, template: protectedTemplate, records: [protectedRecord] })).method, 'none');
  assert.equal((await printLabelsFromTemplate({ config, template, records: [record] })).method, 'queued');
  const job = queued.mock.calls[0].arguments[0];
  assert.equal(job.printerId, zebra.id);
  assert.ok(job.zplBase64);
  assert.equal(job.escPosBase64, undefined);
  assert.equal(job.html, undefined);

  route.mock.mockImplementation(async () => { throw new PrintOutputError('ZPL_USB_WRITE_UNCERTAIN'); });
  assert.match((await printLabelsFromTemplate({ config, template, records: [record] })).message, /Comprueba si salió/);
  assert.equal(queued.mock.callCount(), 1);
  assert.equal(esc.mock.callCount(), 0);
  assert.equal(html.mock.callCount(), 0);
});

test('legacy label formats stop at a ZD411 and an exact ZPL target cannot fall back to another USB printer', async t => {
  const calls: NativeEscPosPayload[] = [];
  const raw = t.mock.method(nativePrintBridge, 'printZpl', async (options: NativeEscPosPayload) => { calls.push(options); });
  await assert.rejects(PrintRouterService.routeAndPrintEscPos({ config, role: 'LABEL', escPosBase64: 'AAAA' }), { code: 'ZPL_REGENERATE_LABEL' });
  await assert.rejects(PrintRouterService.routeAndPrintHtml({ config, role: 'LABEL', html: '<b>A</b>' }), { code: 'ZPL_REGENERATE_LABEL' });
  await assert.rejects(PrintRouterService.routeAndPrintZpl({ ...config, availablePrinters: [other] }, zebra.id, 'AAAA'), { code: 'ZPL_USB_UNAVAILABLE' });
  assert.equal(raw.mock.callCount(), 0);
  await PrintRouterService.routeAndPrintZpl(config, zebra.id, 'AAAA');
  assert.deepEqual(calls, [{ dataBase64: 'AAAA', printerId: zebra.id, printerAddress: zebra.address, connection: 'USB', role: 'LABEL' }]);
});

test('ZPL queue retries only proven pre-send failures and never replays an interrupted or uncertain write', async t => {
  const queue = new Map<string, OfflinePrintQueueItem>();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: Object.assign(new EventTarget(), { setTimeout }),
  });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  t.mock.method(db, 'get', async () => [...queue.values()]);
  t.mock.method(db, 'saveDocument', async (_collection: string, item: OfflinePrintQueueItem) => { queue.set(item.id, item); });
  t.mock.method(db, 'deleteDocument', async (_collection: string, id: string) => { queue.delete(id); });
  const raw = t.mock.method(nativePrintBridge, 'printZpl', async () => { throw new PrintOutputError('ZPL_USB_WRITE_UNCERTAIN'); });
  const job = await offlinePrintQueueService.enqueueJob({ role: 'LABEL', printerId: zebra.id, zplBase64: 'AAAA' });
  const interrupted = { ...job, id: 'interrupted', status: 'SYNCING' } as const;
  queue.set(interrupted.id, interrupted);
  await offlinePrintQueueService.processPendingQueue({ ...config, availablePrinters: [other] });
  assert.equal(queue.get(job.id)?.status, 'ERROR');
  assert.equal(queue.get(interrupted.id)?.status, 'UNCONFIRMED');
  assert.equal(raw.mock.callCount(), 0);
  await offlinePrintQueueService.processPendingQueue(config);
  assert.equal(queue.get(job.id)?.status, 'UNCONFIRMED');
  await offlinePrintQueueService.processPendingQueue(config);
  assert.equal(raw.mock.callCount(), 1);
});

test('ZPL queue never reprints after a completed send when cleanup or notification fails', async t => {
  const queue = new Map<string, OfflinePrintQueueItem>();
  const windowBefore = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const events = new EventTarget();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(events, { setTimeout }) });
  t.after(() => {
    if (windowBefore) Object.defineProperty(globalThis, 'window', windowBefore);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  t.mock.method(db, 'get', async () => [...queue.values()]);
  t.mock.method(db, 'saveDocument', async (_collection: string, item: OfflinePrintQueueItem) => { queue.set(item.id, item); });
  const remove = t.mock.method(db, 'deleteDocument', async (_collection: string, _id: string) => { throw Error('commit failed'); });
  const raw = t.mock.method(nativePrintBridge, 'printZpl', async () => {});
  const job = await offlinePrintQueueService.enqueueJob({ role: 'LABEL', printerId: zebra.id, zplBase64: 'AAAA' });
  assert.equal((await offlinePrintQueueService.processPendingQueue(config)).failed, 1);
  assert.equal(queue.get(job.id)?.status, 'UNCONFIRMED');
  assert.match(queue.get(job.id)?.lastError || '', /envió a la Zebra/);
  await offlinePrintQueueService.processPendingQueue(config);
  assert.equal(raw.mock.callCount(), 1);

  remove.mock.mockImplementation(async (_collection: string, id: string) => { queue.delete(id); });
  const next = await offlinePrintQueueService.enqueueJob({ role: 'LABEL', printerId: zebra.id, zplBase64: 'AAAA' });
  t.mock.method(events, 'dispatchEvent', () => { throw Error('notification failed'); });
  t.mock.method(console, 'warn', () => {});
  assert.equal((await offlinePrintQueueService.processPendingQueue(config)).processed, 1);
  assert.equal(queue.has(next.id), false);
  await offlinePrintQueueService.processPendingQueue(config);
  assert.equal(raw.mock.callCount(), 2);
});

test('Android exposes a dedicated asynchronous ZPL path and never reaches its USB fallback lookup', () => {
  const source = readFileSync('native-stubs/android/ClicPOSNativePrinterBridge.kt', 'utf8');
  const method = source.slice(source.indexOf('    fun printZpl('), source.indexOf('    fun printHtml('));
  assert.match(method, /singleOrNull[\s\S]*vendorId == 0x0a5f[\s\S]*usbDeviceId\(candidate\) == printerId && usbDeviceAddress\(candidate\) == address/);
  assert.doesNotMatch(method, /firstOrNull|findUsbDevice|routeEscPosPrint/);
  assert.match(method, /openUsbTransfer[\s\S]*ZPL_USB_UNAVAILABLE[\s\S]*writeUsbBytes[\s\S]*printed = false[\s\S]*ZPL_USB_WRITE_UNCERTAIN/);
  assert.match(source, /"printZpl" -> printZpl\(payloadJson\)/);
});
