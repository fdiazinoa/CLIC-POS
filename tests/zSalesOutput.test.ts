import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BusinessConfig, RoleDefinition, Transaction, User, ZReport } from '../types';
import { Z_SALES_REPORTS } from '../utils/zSalesReports';
import { allowedZSales, canRepeatZ, posReportsZAccess, withoutZSales, zSalesOutput, zSalesRole } from '../utils/zSalesOutput';
import { generateZReportReceipt } from '../services/printer/templates/ZReportReceipt';
import { buildEscPosZReportPayload } from '../services/printer/EscPosFormatter';
import { buildZReportEmailContractReport } from '../services/email/zReportEmailService';

const session = (print = true, blindClose = false) => ({
  blindClose, zSalesReports: Object.fromEntries(Z_SALES_REPORTS.map(({ id }) => [id, { enabled: true, print }])),
});
const configFor = (settings: object) => ({
  companyInfo: { name: 'Test' }, currencySymbol: 'RD$',
  terminals: [{ id: 'T1', config: { erpTerminalId: 'ERP1', workflow: { session: settings } } }],
  sections: [{ id: 'section', name: 'Cuidado <Piel>' }],
}) as unknown as BusinessConfig;
const config = configFor(session());
const role: RoleDefinition = { id: 'R1', name: 'Custom', permissions: Z_SALES_REPORTS.map(s => s.permission) };
const viewer = { config, terminalId: 'T1', role };
const report = {
  id: 'z1', terminalId: 'T1', sequenceNumber: 'Z0001', openedAt: '2026-12-14T10:00:00Z', closedAt: '2026-12-14T12:00:00Z',
  closedByUserId: 'u1', closedByUserName: 'Operador', baseCurrency: 'DOP', totalsByMethod: { CASH: 100 },
  cashExpected: { DOP: 100 }, cashCounted: { DOP: 100 }, cashDiscrepancy: { DOP: 0 },
  cashSales: 100, cashIn: 0, cashOut: 0, transactionCount: 1, notes: '',
  enabledSections: ['SELLER_SUMMARY', 'ITEM_SUMMARY', 'HOURLY_SALES', 'TAX_SUMMARY', 'CURRENCY_BREAKDOWN'],
  reportDetails: {
    sellerSummary: [{ userId: 'u1', userName: 'LEGACY_SELLER', transactionCount: 1, netSales: 100 }],
    itemSummary: [{ productId: 'product', productName: 'LEGACY_ITEM', quantity: 1, netSales: 100 }],
    hourlySales: [{ hour: 10, label: 'LEGACY_HOUR', transactionCount: 1, netSales: 100 }],
    taxSummary: [],
  },
  recoveryMemberIds: { transactions: ['a'], cashMovements: [], collections: [] },
} as ZReport;
const ticket = { id: 'a', zReportId: 'z1', terminalId: 'ERP1', date: report.openedAt, total: 100,
  userId: 'u1', userName: 'Vendedor', items: [{ id: 'product', name: 'Jabon', quantity: 1, price: 100, sectionId: 'section' }] } as Transaction;

test('all six require current explicit permission and exact enabled terminal, printing is independent', () => {
  assert.equal(allowedZSales(viewer, 'view', report).length, 6);
  assert.deepEqual(allowedZSales({ ...viewer, config: configFor({}) }, 'preview'), []);
  assert.deepEqual(allowedZSales({ ...viewer, terminalId: 'other' }, 'print'), []);
  assert.deepEqual(allowedZSales(viewer, 'view', { ...report, terminalId: 'T2' }), []);
  assert.deepEqual(allowedZSales({ ...viewer, role: { ...role, permissions: ['ALL'] } }, 'print'), []);
  assert.deepEqual(allowedZSales({ ...viewer, role: { ...role, isActive: false } }, 'preview'), []);
  assert.deepEqual(allowedZSales({ ...viewer, config: configFor(session(true, true)) }, 'preview'), []);
  assert.equal(zSalesRole({ id: 'u1', role: role.id, isActive: false } as User, [role]), undefined);
  for (const { permission, label } of Z_SALES_REPORTS) {
    const single = { ...viewer, role: { ...role, permissions: [permission] } };
    assert.deepEqual(zSalesOutput(single, 'print', [ticket], report).map(s => s.label), [label]);
    const viewOnly = { ...single, config: configFor(session(false)) };
    assert.equal(zSalesOutput(viewOnly, 'view', [ticket], report).length, 1);
    assert.deepEqual(zSalesOutput(viewOnly, 'print', [ticket], report), []);
  }
});

test('archived tickets require matching close, terminal and exact complete membership', () => {
  for (const rows of [[], [ticket, ticket], [{ ...ticket, id: 'other' }], [{ ...ticket, terminalId: 'T2' }],
    [{ ...ticket, zReportId: 'other', zReportSequence: report.sequenceNumber }]]) {
    assert.ok(zSalesOutput(viewer, 'print', rows, report).every(s => s.rows === null));
  }
  const archived = zSalesOutput(viewer, 'view', [ticket, { ...ticket, zReportId: 'z2', total: 800 }], report);
  assert.ok(archived.every(s => s.rows?.[0].netSales === 100));
});

test('both receipt formats use current projection, legacy options cannot bypass it or leak to email', () => {
  const receipt = withoutZSales(report);
  assert.deepEqual(receipt.enabledSections, ['TAX_SUMMARY', 'CURRENCY_BREAKDOWN']);
  assert.equal(report.enabledSections?.length, 5);
  assert.doesNotMatch(JSON.stringify(buildZReportEmailContractReport(receipt, config)), /LEGACY/);
  const sales = zSalesOutput({ ...viewer, role: { ...role, permissions: ['POS_Z_VIEW_SECTION'] } }, 'print', [ticket], report);
  const html = generateZReportReceipt(receipt, [], config, sales);
  const esc = Buffer.from(buildEscPosZReportPayload(receipt, [], config, sales)!, 'base64').toString('latin1');
  assert.match(html, /Cuidado &lt;Piel&gt;/);
  assert.match(esc, /Cuidado/);
  for (const output of [html, esc]) assert.doesNotMatch(output, /LEGACY|Jabon|Vendedor/);
});


test('a refreshed user assignment governs every projection and reprint, even with a stale login', () => {
  const login = { id: 'u1', role: role.id, isActive: true } as User;
  const full: RoleDefinition = { ...role, permissions: [...role.permissions, 'POS_REPEAT_Z_REPORT'] };
  assert.equal(canRepeatZ({ ...role, permissions: ['POS_CLOSE_Z'] }), false);
  assert.equal(canRepeatZ(zSalesRole(login, [full], [login])), true);
  assert.equal(canRepeatZ(zSalesRole(login, [role], [login])), false);
  for (const users of [[], [{ ...login, isActive: false }], [{ ...login, roleId: 'reassigned' }], [login, login]]) {
    const liveRole = zSalesRole(login, [full, { ...full, id: 'reassigned' }], users);
    assert.equal(canRepeatZ(liveRole), false);
    const refreshed = { ...viewer, role: liveRole };
    assert.deepEqual(zSalesOutput(refreshed, 'preview', [ticket]), []);
    assert.deepEqual(zSalesOutput(refreshed, 'view', [ticket], report), []);
    assert.deepEqual(zSalesOutput(refreshed, 'print', [ticket]), []);
    assert.deepEqual(zSalesOutput(refreshed, 'print', [ticket], report), []);
  }
});

test('unresolved and other active terminals cannot borrow T1 policy even if T1 is first', () => {
  const multi = { ...config, terminals: [...config.terminals, {
    id: 'T2', config: { erpTerminalId: 'ERP2', workflow: { session: {} } },
  }] } as BusinessConfig;
  for (const terminalId of [undefined, 'T2', 'ERP2']) {
    const scoped = { ...viewer, config: multi, terminalId };
    assert.deepEqual(zSalesOutput(scoped, 'preview', [ticket]), []);
    assert.deepEqual(zSalesOutput(scoped, 'view', [ticket], report), []);
    assert.deepEqual(zSalesOutput(scoped, 'print', [ticket]), []);
    assert.deepEqual(zSalesOutput(scoped, 'print', [ticket], report), []);
  }
  assert.ok(zSalesOutput(viewer, 'print', [{ ...ticket, terminalId: undefined }], report).every(s => s.rows === null));
});


test('Ajustes exige informes y cierre para consultar el historial y además repetir para imprimir', () => {
  const keys: RoleDefinition['permissions'] = ['REPORTS_VIEW_SALES', 'POS_CLOSE_Z', 'POS_REPEAT_Z_REPORT'];
  for (let mask = 0; mask < 8; mask++) {
    const permissions = keys.filter((_, index) => (mask & (1 << index)) !== 0);
    assert.deepEqual(posReportsZAccess({ ...role, permissions }), {
      canViewZ: (mask & 3) === 3, canReprintZ: mask === 7,
    }, permissions.join(', '));
  }
  const all: RoleDefinition = { ...role, permissions: ['ALL'] };
  assert.deepEqual(posReportsZAccess(all), { canViewZ: true, canReprintZ: true });
  assert.deepEqual(posReportsZAccess({ ...all, isActive: false }), { canViewZ: false, canReprintZ: false });
  assert.deepEqual(posReportsZAccess(undefined), { canViewZ: false, canReprintZ: false });
});
