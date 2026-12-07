import { formatQuantity } from '../utils/quantityPresentation';
import React from 'react';
import { TicketTotalStatusRow } from './POSStatusIndicators';

interface Props {
  symbol: string;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  units: number;
  quantityDecimals?: number;
  points: number;
  tariffName?: string;
  status?: React.ReactNode;
}

export default function SupermarketTicketSummary({ symbol, subtotal, discount, tax, total, units, points, tariffName, status, quantityDecimals = 3 }: Props) {
  const money = (value: number) => symbol + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return <section className="supermarket-footer-summary" aria-label="Resumen del ticket">
    <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
      <div className="flex flex-wrap gap-2">
        <div className="rounded-lg bg-blue-100 px-3 py-2 text-blue-900">
          <span className="text-xl font-black tabular-nums">{formatQuantity(units, quantityDecimals)}</span>
          <span className="ml-2 text-xs font-bold">{units === 1 ? 'unidad' : 'unidades'}</span>
        </div>
        {points > 0 && <div className="rounded-lg bg-purple-100 px-3 py-2 text-purple-800 text-sm font-bold">Ganarás <strong className="text-lg tabular-nums">{points}</strong> puntos</div>}
      </div>
      {tariffName && <p role="status" className="ml-auto max-w-full break-words rounded-lg bg-purple-50 px-3 py-2 text-right text-xs font-bold text-purple-800">Tarifa: {tariffName}</p>}
    </div>
    <dl className="supermarket-summary-breakdown text-xs text-slate-600">
      <div><dt className="font-bold">Subtotal</dt><dd className="text-sm font-bold text-slate-700 tabular-nums">{money(subtotal)}</dd></div>
      {discount > 0 && <div className="text-red-600"><dt className="font-bold">Descuento</dt><dd className="text-sm font-bold tabular-nums">-{money(discount)}</dd></div>}
      <div><dt className="font-bold">Impuestos</dt><dd className="text-sm font-bold text-slate-700 tabular-nums">{money(tax)}</dd></div>
    </dl>
    <TicketTotalStatusRow className="border-t border-slate-200 mt-3 pt-3" status={status}>
      <div className="min-w-0">
      <p className="text-xs text-slate-500 font-bold uppercase tracking-wider">Total a pagar</p>
      <p className="supermarket-payable font-black text-slate-900 tabular-nums mt-1">{money(total)}</p>
      </div>
    </TicketTotalStatusRow>
  </section>;
}
