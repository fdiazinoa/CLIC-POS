import type {
  BusinessConfig, Permission, Transaction, ZSalesReportId, ZSalesReportOptions, ZSalesReportRow, ZSalesReports,
} from '../types';
import { getTerminalSnapshotSellers } from './terminalSnapshotSellers';

export const Z_SALES_REPORTS = [
  { id: 'SELLER_SUMMARY', label: 'Resumen por vendedor', permission: 'POS_Z_VIEW_SELLER' },
  { id: 'HOURLY_SALES', label: 'Ventas por hora', permission: 'POS_Z_VIEW_HOUR' },
  { id: 'ITEM_SUMMARY', label: 'Ventas por artículo', permission: 'POS_Z_VIEW_ITEM' },
  { id: 'DEPARTMENT_SUMMARY', label: 'Ventas por departamento', permission: 'POS_Z_VIEW_DEPARTMENT' },
  { id: 'SECTION_SUMMARY', label: 'Ventas por sección', permission: 'POS_Z_VIEW_SECTION' },
  { id: 'BRAND_SUMMARY', label: 'Ventas por marca', permission: 'POS_Z_VIEW_BRAND' },
] as const satisfies ReadonlyArray<{ id: ZSalesReportId; label: string; permission: Permission }>;

export const normalizeZSalesReportOptions = (input: unknown): ZSalesReportOptions => {
  const options: ZSalesReportOptions = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return options;
  for (const { id } of Z_SALES_REPORTS) {
    const value = (input as ZSalesReportOptions)[id];
    if (value?.enabled === true) options[id] = { enabled: true, print: value.print === true };
  }
  return options;
};

const display = (value?: string) =>
  typeof value === 'string' && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value.trim()) ? value.trim() : '';
const finite = (n: unknown) => Number.isFinite(Number(n)) ? Number(n) : 0;

export const buildZSalesReports = (
  transactions: Transaction[],
  config: BusinessConfig,
  users: ReadonlyArray<{ id: string; name?: string }> = [],
): ZSalesReports => {
  const departments = new Map(config.departments?.map(entry => [entry.id, entry.name]));
  const sections = new Map(config.sections?.map(entry => [entry.id, entry.name]));
  const brands = new Map(config.brands?.map(entry => [entry.id, entry.name]));
  const userNames = new Map(users.map(user => [user.id, user.name]));
  const sellersByTerminal = new Map<string, Map<string, string>>();
  const terminalIds = new Map<string, string>();
  for (const terminal of config.terminals || []) {
    for (const alias of [terminal.id, terminal.config?.erpTerminalId, terminal.config?.erpBinding?.terminalId]) {
      if (alias) terminalIds.set(alias, terminal.id);
    }
  }
  const getSeller = (terminalId: string, sellerId: string) => {
    if (userNames.get(sellerId)) return userNames.get(sellerId);
    const localId = terminalIds.get(terminalId);
    if (!localId) return undefined;
    if (!sellersByTerminal.has(terminalId)) {
      sellersByTerminal.set(terminalId, new Map(getTerminalSnapshotSellers(config, localId).map(s => [s.id, s.name])));
    }
    return sellersByTerminal.get(terminalId)?.get(sellerId);
  };

  // Keep integer cents until output and count a ticket only once in each group.
  type Bucket = ZSalesReportRow & { lastTicket: number };
  const groups = new Map(Z_SALES_REPORTS.map(({ id }) => [id, new Map<string, Bucket>()]));
  let total = 0;
  transactions.forEach((ticket, index) => {
    const refund = ticket.documentType === 'REFUND' || ticket.ncfType === 'B04';
    if (!refund && ticket.documentType === 'VOID') return;
    const amount = Math.round(finite(ticket.total) * 100);
    const cents = refund ? -Math.abs(amount) : amount;
    total += cents;
    const hour = new Date(ticket.date).getHours();
    const hourLabel = Number.isNaN(hour) ? 'Sin hora' : String(hour).padStart(2, '0') + ':00';
    const lines = ticket.items?.length ? ticket.items : [undefined];
    const values = lines.map(item => {
      const direction = refund || finite(item?.quantity) < 0 || item?.isReturnLine ? -1 : 1;
      const quantity = Math.abs(finite(item?.quantity));
      const price = finite(item?.totalAmount ?? (finite(item?.price) * quantity - finite(item?.discountAmount)));
      return { quantity: direction * quantity, amount: direction * Math.round(Math.abs(price) * 100) };
    });
    const adjustment = cents - values.reduce((sum, value) => sum + value.amount, 0);
    const weightTotal = values.reduce((sum, value) => sum + Math.abs(value.amount), 0);
    let cumulative = 0;
    let allocated = 0;
    lines.forEach((item, lineIndex) => {
      // Preserve the sign of mixed sale/return lines. Allocate only the global
      // difference, rounding cumulative shares to reconcile to the final cent.
      const { amount, quantity } = values[lineIndex];
      cumulative += Math.abs(amount);
      const share = weightTotal ? cumulative / weightTotal : (lineIndex + 1) / lines.length;
      const next = Math.round(adjustment * share);
      const lineCents = amount + next - allocated;
      allocated = next;
      const add = (id: ZSalesReportId, key: string, label: string, code?: string) => {
        const group = groups.get(id)!;
        const row = group.get(key) ?? {
          label, ...(code ? { code } : {}), transactionCount: 0, quantity: 0, netSales: 0, percentage: 0, lastTicket: -1,
        };
        if (row.lastTicket !== index) row.transactionCount++;
        row.lastTicket = index;
        row.quantity += quantity;
        row.netSales += lineCents;
        group.set(key, row);
      };
      const sellerId = item?.salespersonId || ticket.userId;
      const seller = display(sellerId === ticket.userId ? ticket.userName : '') || display(getSeller(ticket.terminalId, sellerId));
      add('SELLER_SUMMARY', seller ? sellerId : '', seller || 'Sin vendedor');
      add('HOURLY_SALES', hourLabel, hourLabel);
      const code = display(item?.sku) || display(item?.externalCode) || display(item?.external_code) || display(item?.variantSku);
      add('ITEM_SUMMARY', item?.id || item?.variantId || code || item?.name || '', display(item?.name) || 'Sin artículo', code);
      const department = display(departments.get(item?.departmentId));
      const section = display(sections.get(item?.sectionId));
      const brand = display(brands.get(item?.brandId));
      add('DEPARTMENT_SUMMARY', department ? item.departmentId : '', department || 'Sin departamento');
      add('SECTION_SUMMARY', section ? item.sectionId : '', section || 'Sin sección');
      add('BRAND_SUMMARY', brand ? item.brandId : '', brand || 'Sin marca');
    });
  });

  const result: ZSalesReports = {};
  for (const [id, group] of groups) {
    result[id] = Array.from(group.values(), ({ lastTicket, ...row }) => ({
      ...row, quantity: Number(row.quantity.toFixed(6)), netSales: row.netSales / 100,
      percentage: total ? Number((row.netSales * 100 / total).toFixed(2)) : 0,
    })).sort((a, b) => (id === 'HOURLY_SALES' ? 0 : b.netSales - a.netSales) || a.label.localeCompare(b.label));
  }
  return result;
};
