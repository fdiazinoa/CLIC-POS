import type { BusinessConfig, RoleDefinition, Transaction, User, ZReport, ZSalesReportRow } from '../types';
import { buildZSalesReports, Z_SALES_REPORTS } from './zSalesReports';

export type ZSalesOutput = { label: string; rows: ZSalesReportRow[] | null }[];
export type ZSalesViewer = {
  config: BusinessConfig;
  terminalId?: string;
  role?: RoleDefinition;
  users?: User[];
};

// The authenticated object can outlive an ERP refresh. Deny until a new
// login if the current user was disabled, removed or assigned another role.
export function zSalesRole(user: User | null | undefined, roles: RoleDefinition[], users: User[] = []) {
  if (!user?.id || user.isActive === false) return;
  const current = users.filter(candidate => candidate.id === user.id);
  if (current.length !== 1 || current[0].isActive === false) return;
  const id = current[0].roleId || current[0].role;
  if (!id || id !== (user.roleId || user.role)) return;
  const matches = roles.filter(role => role.id === id);
  return matches.length === 1 && matches[0].isActive !== false ? matches[0] : undefined;
}

export function canRepeatZ(role?: RoleDefinition) {
  return !!role && role.isActive !== false && Array.isArray(role.permissions)
    && (role.permissions.includes('ALL') || role.permissions.includes('POS_REPEAT_Z_REPORT'));
}

export function posReportsZAccess(role?: RoleDefinition) {
  const canViewZ = !!role && role.isActive !== false && Array.isArray(role.permissions)
    && (role.permissions.includes('ALL')
      || (role.permissions.includes('REPORTS_VIEW_SALES') && role.permissions.includes('POS_CLOSE_Z')));
  return { canViewZ, canReprintZ: canViewZ && canRepeatZ(role) };
}

// A saved Z and its old per-user switches are never an authorization source.
// Keep the native snapshot intact for recovery. Email has no authenticated viewer.
export function withoutZSales(report: ZReport): ZReport {
  const { sellerSummary, hourlySales, itemSummary, ...details } = report.reportDetails || {};
  return {
    ...report,
    enabledSections: report.enabledSections?.filter(id => id === 'TAX_SUMMARY' || id === 'CURRENCY_BREAKDOWN'),
    reportDetails: details,
  };
}

function zSalesTerminal({ config, terminalId }: ZSalesViewer) {
  if (!terminalId) return;
  const matches = config.terminals?.filter(t => t.id === terminalId ||
    t.config?.erpTerminalId === terminalId || t.config?.erpBinding?.terminalId === terminalId);
  return matches?.length === 1 ? matches[0] : undefined;
}

export function allowedZSales(viewer: ZSalesViewer, mode: 'preview' | 'view' | 'print', report?: ZReport) {
  const terminal = zSalesTerminal(viewer);
  const session = terminal?.config?.workflow?.session;
  const { role } = viewer;
  if (!session || !role || role.isActive === false || !Array.isArray(role.permissions)) return [];
  if (mode === 'preview' && session.blindClose) return [];
  if (report && zSalesTerminal({ ...viewer, terminalId: report.terminalId }) !== terminal) return [];
  return Z_SALES_REPORTS.filter(({ id, permission }) => {
    const option = session.zSalesReports?.[id];
    return option?.enabled === true && (mode !== 'print' || option.print === true) &&
      role.permissions.includes(permission);
  });
}

// Only the archived tickets of this exact close may supply a historical annex.
// Never use a display sequence (it can recur on another register) or partial data.
function archivedMembers(report: ZReport, transactions: Transaction[], viewer: ZSalesViewer) {
  const members = report.recoveryMemberIds?.transactions;
  const expected = members && new Set(members);
  const terminal = zSalesTerminal(viewer);
  const rows = transactions.filter(tx => tx.zReportId === report.id &&
    tx.terminalId && zSalesTerminal({ ...viewer, terminalId: tx.terminalId }) === terminal && (!expected || expected.has(tx.id)));
  if (rows.length !== report.transactionCount || new Set(rows.map(tx => tx.id)).size !== rows.length ||
      (expected && expected.size !== rows.length)) return null;
  return rows;
}

export function zSalesOutput(viewer: ZSalesViewer, mode: 'preview' | 'view' | 'print',
  transactions: Transaction[], report?: ZReport): ZSalesOutput {
  const sections = allowedZSales(viewer, mode, report);
  if (!sections.length) return [];
  try {
    const rows = report ? archivedMembers(report, transactions, viewer) : transactions;
    const summaries = rows && buildZSalesReports(rows, viewer.config, viewer.users);
    return sections.map(({ id, label }) => ({ label, rows: summaries?.[id] ?? null }));
  } catch {
    // An optional annex must never prevent the standard close or receipt.
    return sections.map(({ label }) => ({ label, rows: null }));
  }
}

export const salesRowLabel = (row: ZSalesReportRow) =>
  [row.code, row.label].filter(Boolean).join(' ').replace(/\p{Cc}/gu, ' ');
export const salesRowStats = (row: ZSalesReportRow) =>
  `${row.transactionCount} doc. · ${row.quantity} ud. · ${row.percentage.toFixed(2)}%`;
export const salesEmptyText = (rows: ZSalesReportRow[] | null) =>
  rows ? 'Sin ventas registradas.' : 'Anexo no disponible. Faltan datos del cierre.';
