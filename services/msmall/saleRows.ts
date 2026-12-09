import type { Transaction } from '../../types';

export const msMallOptionalFields = {
  comprobante: 'Comprobante',
  moneda: 'Moneda',
  tasa_cambio: 'Tasa',
} as const;

export type MsMallOptionalField = keyof typeof msMallOptionalFields;

export const isMsMallSale = (tx: Pick<Transaction, 'documentType' | 'ncfType'>) =>
  (tx.documentType === 'TICKET' || !tx.documentType) && tx.ncfType !== 'B04';

export function msMallSaleRows(
  transactions: Pick<Transaction, 'id' | 'date' | 'total' | 'displayId' | 'documentType' | 'ncf' | 'electronicNcf' |
    'currency' | 'currencyCode' | 'exchangeRate' | 'taxAmount' | 'netAmount' | 'ncfType'>[],
  baseCurrency: string | undefined,
  timeZone: string,
  fields: readonly MsMallOptionalField[],
  onInvalid?: (transactionId: string, reason: string) => void,
) {
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  return transactions.filter(isMsMallSale).flatMap(tx => {
    try {
      const parts = Object.fromEntries(formatter.formatToParts(new Date(tx.date)).map(part => [part.type, part.value]));
      const currency = tx.currencyCode || tx.currency || baseCurrency;
      const rate = tx.exchangeRate ?? (currency && (currency === baseCurrency || tx.currency === 'DOP') ? 1 : undefined);
      const tax = tx.taxAmount ?? (tx.netAmount === undefined ? undefined : tx.total - tx.netAmount);
      const net = tx.netAmount ?? (tax === undefined ? undefined : tx.total - tax);
      if (!Number.isFinite(tx.total) || tax === undefined || !Number.isFinite(tax) || net === undefined || !Number.isFinite(net)) {
        throw new Error('Hay una factura del lote sin importes completos.');
      }
      if ((fields.includes('moneda') && !currency) ||
          (fields.includes('tasa_cambio') && (rate === undefined || !Number.isFinite(rate) || rate <= 0))) {
        throw new Error('Hay una factura del lote sin moneda o tasa de emisión.');
      }
      return [{
        documento_numero: tx.id,
        documento_tipo: 'ticket',
        fecha_venta: `${parts.year}-${parts.month}-${parts.day}`,
        hora_venta: `${parts.hour}:${parts.minute}:${parts.second}`,
        total_bruto: Math.round(tx.total * 100) / 100,
        total_impuesto: Math.round(tax * 100) / 100,
        total_neto: Math.round(net * 100) / 100,
        ticket_numero: tx.displayId || tx.id,
        ...(fields.includes('comprobante') && (tx.electronicNcf || tx.ncf) ? { comprobante: tx.electronicNcf || tx.ncf } : {}),
        ...(fields.includes('moneda') ? { moneda: currency } : {}),
        ...(fields.includes('tasa_cambio') ? { tasa_cambio: rate } : {}),
      }];
    } catch (error) {
      if (!onInvalid) throw error;
      onInvalid(tx.id, error instanceof RangeError ? 'Fecha de emisión inválida.' : (error as Error).message);
      return [];
    }
  });
}
