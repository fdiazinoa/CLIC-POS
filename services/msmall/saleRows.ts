import type { Transaction } from '../../types';

export const msMallOptionalFields = {
  comprobante: 'Comprobante',
  moneda: 'Moneda',
  tasa_cambio: 'Tasa',
} as const;

export type MsMallOptionalField = keyof typeof msMallOptionalFields;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type DocumentKind = Pick<Transaction, 'documentType' | 'ncfType'>;

const isMsMallRefund = (tx: DocumentKind) =>
  tx.documentType === 'REFUND' || tx.ncfType === 'B04' || tx.ncfType === 'E34';

export const isMsMallSale = (tx: DocumentKind) =>
  tx.documentType === 'TICKET' || !tx.documentType || tx.documentType === 'REFUND';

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
      const ticketNumber = tx.displayId?.trim();
      if (!ticketNumber || ticketNumber === tx.id || uuid.test(ticketNumber)) {
        throw new Error('El documento no tiene un número de factura o ticket para enviar.');
      }
      const issuedAt = new Date(tx.date);
      const rounded = new Date(Math.round(issuedAt.getTime() / 10) * 10);
      const parts = Object.fromEntries(formatter.formatToParts(rounded).map(part => [part.type, part.value]));
      const hundredths = String(rounded.getUTCMilliseconds() / 10).padStart(2, '0');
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
      const refund = isMsMallRefund(tx);
      const exportAmount = (value: number) => {
        const rounded = Math.round((refund ? Math.abs(value) : value) * 100) / 100;
        return refund && rounded !== 0 ? -rounded : rounded;
      };
      return [{
        documento_numero: tx.id,
        documento_tipo: refund ? 'nota_credito' : 'ticket',
        fecha_venta: `${parts.year}-${parts.month}-${parts.day}`,
        hora_venta: `${parts.hour}:${parts.minute}:${parts.second}.${hundredths}`,
        total_bruto: exportAmount(tx.total),
        total_impuesto: exportAmount(tax),
        total_neto: exportAmount(net),
        ticket_numero: ticketNumber,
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
