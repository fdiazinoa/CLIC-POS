import { BusinessConfig, CartItem, Transaction } from '../types';

type HistoryTerminal = BusinessConfig['terminals'][number] & {
  name?: string;
};

const normalize = (value: unknown): string => String(value || '').trim();
const normalizeKey = (value: unknown): string => normalize(value).toLowerCase();

const terminalAliases = (terminal: HistoryTerminal): string[] => [
  terminal.id,
  terminal.name,
  terminal.config?.terminalName,
  terminal.config?.stationNumber,
  terminal.config?.erpTerminalId,
  terminal.config?.erpBinding?.terminalId,
  terminal.config?.erpBinding?.terminalName,
  (terminal.config as any)?.terminalId,
  (terminal.config as any)?.localTerminalId,
].map(normalize).filter(Boolean);

export const resolveHistoryTerminalName = (
  transaction: Pick<Transaction, 'terminalId' | 'terminalName'>,
  terminals: HistoryTerminal[] = []
): string => resolveTerminalDisplayName(transaction.terminalId, terminals, transaction.terminalName);

export const resolveTerminalDisplayName = (
  terminalId: unknown,
  terminals: HistoryTerminal[] = [],
  persistedTerminalName?: unknown,
): string => {
  const persistedName = normalize(persistedTerminalName);
  if (persistedName) return persistedName;
  const requested = normalizeKey(terminalId);
  const match = terminals.find(terminal =>
    terminalAliases(terminal).some(alias => normalizeKey(alias) === requested)
  );
  if (!match) return normalize(terminalId) || 'N/D';

  return [
    match.config?.terminalName,
    match.config?.erpBinding?.terminalName,
    match.name,
    match.config?.stationNumber,
  ].map(normalize).find(Boolean) || normalize(terminalId) || 'N/D';
};

const resolveLineDiscount = (item: CartItem): number => {
  if (item.adjustmentSource === 'MANUAL_PRICE_OVERRIDE') return 0;
  const quantity = Math.abs(Number(item.quantity || 0));
  const originalPrice = Number((item as any).originalPrice);
  const price = Number(item.price || 0);
  if (!Number.isFinite(originalPrice) || originalPrice <= price) return 0;
  return (originalPrice - price) * quantity;
};

export const resolveHistoryDiscountTotal = (
  transaction: Pick<Transaction, 'discountAmount' | 'items'>
): number => {
  const persisted = Number(transaction.discountAmount || 0);
  if (Number.isFinite(persisted) && persisted > 0) return persisted;
  return (transaction.items || []).reduce((total, item) => total + resolveLineDiscount(item), 0);
};

const historyTime = (tx: Transaction) =>
  Math.max(Date.parse(tx.updatedAt || '') || 0, Date.parse(tx.date) || 0);

// SQLite retains the V3 source after closing. Keep the latest business state
// (including refunds) and carry the archived Z only across identical IDs.
export function mergeHistoryById(rows: Transaction[]): Map<string, Transaction> {
  const result = new Map<string, Transaction>();
  for (const tx of rows) {
    if (!tx?.id) continue;
    const previous = result.get(tx.id);
    if (!previous) {
      result.set(tx.id, tx);
      continue;
    }
    const [latest, other] = historyTime(tx) >= historyTime(previous) ? [tx, previous] : [previous, tx];
    const sameReport = latest.zReportId && latest.zReportId === other.zReportId;
    if (!latest.zReportId && !latest.zReportSequence && (other.zReportId || other.zReportSequence)) {
      result.set(tx.id, { ...latest, zReportId: other.zReportId, zReportSequence: other.zReportSequence });
    } else if (sameReport && !latest.zReportSequence && other.zReportSequence) {
      result.set(tx.id, { ...latest, zReportSequence: other.zReportSequence });
    } else {
      result.set(tx.id, latest);
    }
  }
  return result;
}
