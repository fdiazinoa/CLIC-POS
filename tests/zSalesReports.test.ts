import assert from 'node:assert/strict';
import test from 'node:test';
import { AVAILABLE_PERMISSIONS, DEFAULT_ROLES, getInitialConfig } from '../constants';
import type { BusinessConfig, Transaction } from '../types';
import { calculateZReportStats } from '../utils/analytics';
import { applyTerminalConfigSnapshot } from '../utils/terminalConfigSnapshot';
import { buildZSalesReports, normalizeZSalesReportOptions, Z_SALES_REPORTS } from '../utils/zSalesReports';

const catalog = {
  departments: [{ id: 'd', name: 'Alimentos' }],
  sections: [{ id: 's', name: 'Frutas' }],
  brands: [{ id: 'b', name: 'Local' }],
  terminals: [{ id: 'T1', config: { erpSnapshot: { masters: { sellers: [{ id: 'S1', name: 'Ana' }] } } } }],
} as unknown as BusinessConfig;

const sale = {
  id: '1', terminalId: 'T1', userId: 'U1', userName: 'Caja', total: 10, date: '2026-12-14T08:45:00',
  items: ['S1', 'S2', 'S1'].map((salespersonId, i) => ({
    id: 'item' + i, sku: 'sku' + i, name: 'Fruta ' + i, quantity: 1, price: 4, salespersonId,
    departmentId: 'd', sectionId: 's', brandId: 'b',
  })),
} as unknown as Transaction;

test('seis permisos individuales sin concesión predeterminada ni activación por valores no booleanos', () => {
  assert.equal(new Set(Z_SALES_REPORTS.map(s => s.permission)).size, 6);
  for (const { permission } of Z_SALES_REPORTS) {
    assert.equal(AVAILABLE_PERMISSIONS.filter(p => p.key === permission).length, 1);
    assert.equal(DEFAULT_ROLES.some(role => role.permissions.includes(permission)), false);
  }
  assert.deepEqual(normalizeZSalesReportOptions(undefined), {});
  assert.deepEqual(normalizeZSalesReportOptions({
    UNKNOWN: { enabled: true }, ITEM_SUMMARY: { enabled: 'true' },
    SECTION_SUMMARY: { enabled: false, print: true }, BRAND_SUMMARY: { enabled: true, print: 1 },
  }), { BRAND_SUMMARY: { enabled: true, print: false } });
});

test('vendedores por línea y sección de catálogo conservan el total con ajuste global y centavos', () => {
  const rows = buildZSalesReports([sale], catalog, [{ id: 'S2', name: 'Luis' }]);
  assert.deepEqual(rows.SELLER_SUMMARY, [
    { label: 'Ana', transactionCount: 1, quantity: 2, netSales: 6.66, percentage: 66.6 },
    { label: 'Luis', transactionCount: 1, quantity: 1, netSales: 3.34, percentage: 33.4 },
  ]);
  assert.equal(rows.SECTION_SUMMARY[0].label, 'Frutas');
  assert.equal(rows.SECTION_SUMMARY[0].transactionCount, 1);
  assert.equal(rows.DEPARTMENT_SUMMARY[0].label, 'Alimentos');
  assert.equal(rows.BRAND_SUMMARY[0].label, 'Local');
  assert.equal(rows.ITEM_SUMMARY[0].code, 'sku1');
  assert.equal(rows.HOURLY_SALES[0].label, '08:00');
});

test('los seis importes concilian con el Z con B04, devolución, anulación y líneas ausentes', () => {
  const tx: Transaction[] = [
    { ...sale, status: 'REFUNDED' },
    { ...sale, id: '2', total: -1.25, documentType: 'REFUND' },
    { ...sale, id: '3', total: 2.5, ncfType: 'B04' },
    { ...sale, id: '4', documentType: 'VOID' },
    { ...sale, id: '5', total: 1.05, items: [], date: 'unknown' },
  ];
  const expected = calculateZReportStats(tx).netSales;
  const rows = buildZSalesReports(tx, catalog);
  assert.equal(Math.round(expected * 100), 730);
  for (const { id } of Z_SALES_REPORTS) {
    assert.equal(rows[id].reduce((sum, row) => sum + Math.round(row.netSales * 100), 0), Math.round(expected * 100));
  }
  assert.equal(rows.SECTION_SUMMARY.find(row => row.label === 'Sin sección')?.netSales, 1.05);
  assert.equal(rows.SELLER_SUMMARY.find(row => row.label === 'Caja')?.netSales, 1.05);
  assert.equal(rows.HOURLY_SALES[0].quantity, -3);
  const zero = buildZSalesReports([sale, { ...sale, documentType: 'REFUND' }], catalog);
  assert.equal(zero.BRAND_SUMMARY[0].percentage, 0);
});

test('sincronización ERP conserva el permiso de terminal en actualización parcial, lo revoca y no lo copia a otra caja', () => {
  const terminalId = 'T1';
  const policy = { SECTION_SUMMARY: { enabled: true, print: false } };
  const apply = (config: BusinessConfig, id: string, patch: Record<string, unknown>) =>
    applyTerminalConfigSnapshot(config, { terminalId: id, incomingSnapshot: { terminal_id: id, config: patch } }).config;
  const get = (config: BusinessConfig, id: string) => config.terminals.find(t => t.id === id)?.config.workflow.session.zSalesReports;
  const synced = apply(getInitialConfig('Supermercado' as any), terminalId, { session: { zSalesReports: policy } });
  assert.deepEqual(get(synced, terminalId), policy);
  const offline = JSON.parse(JSON.stringify(synced));
  assert.deepEqual(get(apply(offline, terminalId, { operational: {} }), terminalId), policy);
  const foreign = applyTerminalConfigSnapshot(offline, {
    terminalId, incomingSnapshot: { terminal_id: 'T2', config: { session: { zSalesReports: policy } } },
  }).config;
  assert.deepEqual(get(foreign, terminalId) ?? {}, {});
  const foreignCache = applyTerminalConfigSnapshot(offline, {
    terminalId, cachedSnapshot: { terminal_id: 'T2', resolved: { identity: { id: 'T2' } }, config: { session: { zSalesReports: policy } } },
  }).config;
  assert.deepEqual(get(foreignCache, terminalId) ?? {}, {});
  assert.deepEqual(get(apply(offline, 'T2', { operational: {} }), 'T2') ?? {}, {});
  assert.deepEqual(get(apply(offline, terminalId, { session: { zSalesReports: {} } }), terminalId), {});
  assert.deepEqual(get(apply(offline, terminalId, { session: {} }), terminalId) ?? {}, {});
});

test('cambios mixtos mantienen líneas negativas y agrupan referencias huérfanas sin exponer UUID', () => {
  const uuid = 'decafbad-cafe-4000-9000-000000000001';
  const rows = buildZSalesReports([{
    ...sale, total: 6,
    items: [
      { ...sale.items[0], price: 10, salespersonId: 'a', sectionId: 'old1', brandId: 'old1', sku: uuid },
      { ...sale.items[1], price: 4, quantity: -1, isReturnLine: true, salespersonId: 'b', sectionId: 'old2', brandId: 'old2' },
    ],
  }], catalog);
  assert.equal(rows.ITEM_SUMMARY[1].netSales, -4);
  assert.equal(rows.ITEM_SUMMARY[1].quantity, -1);
  assert.equal(rows.SECTION_SUMMARY.length, 1);
  assert.equal(rows.BRAND_SUMMARY.length, 1);
  assert.equal(rows.SELLER_SUMMARY.length, 1);
  assert.equal(JSON.stringify(rows).includes(uuid), false);
});
