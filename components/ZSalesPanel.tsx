import React, { useEffect, useState } from 'react';
import type { Transaction, ZReport } from '../types';
import { db } from '../utils/db';
import { allowedZSales, salesEmptyText, salesRowLabel, zSalesOutput, type ZSalesViewer } from '../utils/zSalesOutput';

type Props = ZSalesViewer & {
  transactions?: Transaction[];
  report?: ZReport;
  currency: string;
};

// Load archived lines only when a permitted operator expands an annex.
function ZSalesPanel({ transactions, report, currency, ...viewer }: Props) {
  const [selected, setSelected] = useState('');
  const [history, setHistory] = useState<Transaction[]>();
  const mode = report ? 'view' : 'preview';
  const sections = allowedZSales(viewer, mode, report);
  const expanded = sections.some(section => section.label === selected);
  useEffect(() => {
    if (!expanded || transactions || !report || history) return;
    let cancelled = false;
    db.get('transactionHistory').then(rows => {
      if (!cancelled) setHistory(Array.isArray(rows) ? rows as Transaction[] : []);
    }).catch(() => { if (!cancelled) setHistory([]); });
    return () => { cancelled = true; };
  }, [expanded, transactions, report, history]);
  const source = transactions || history;
  const { config, users, role, terminalId } = viewer;
  const summaries = React.useMemo(() => expanded && source
    ? zSalesOutput({ config, users, role, terminalId }, mode, source, report)
    : [], [config, users, role, terminalId, expanded, mode, source, report]);
  if (!sections.length) return null;
  const detail = summaries.find(s => s.label === selected);
  return <section className="rounded-2xl border border-gray-200 bg-white p-4 md:col-span-2">
    <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-gray-500">Reportes de ventas del cierre Z</h3>
    <div className="flex flex-wrap gap-2">
      {sections.map(({ label }) => <button type="button" key={label} aria-expanded={label === selected}
        className={`rounded-xl px-3 py-2 text-sm font-bold ${label === selected ? 'bg-blue-700 text-white' : 'bg-blue-50 text-blue-800'}`}
        onClick={() => setSelected(selected === label ? '' : label)}>{label}</button>)}
    </div>
    {expanded && !source && <p role="status">Cargando ventas…</p>}
    {detail && <div className="mt-3 max-h-80 overflow-auto text-sm">
      {!detail.rows?.length ? <p>{salesEmptyText(detail.rows)}</p> :
        <table className="w-full text-right tabular-nums">
          <thead className="sticky top-0 bg-slate-50"><tr>
            <th className="p-2 text-left">{detail.label}</th><th className="p-2">Docs.</th><th className="p-2">Uds.</th>
            <th className="p-2">Venta neta ({currency})</th><th className="p-2">%</th>
          </tr></thead>
          <tbody>{detail.rows.map((row, index) => <tr key={index} className="border-t border-gray-100">
            <td className="p-2 text-left">{salesRowLabel(row)}</td><td className="p-2">{row.transactionCount}</td>
            <td className="p-2">{row.quantity}</td><td className="p-2">{row.netSales.toFixed(2)}</td>
            <td className="p-2">{row.percentage.toFixed(2)}%</td>
          </tr>)}</tbody>
        </table>}
    </div>}
  </section>;
}

// The close dashboard filters into a fresh array on every keypad input.
export default React.memo(ZSalesPanel, (before, after) =>
  before.config === after.config && before.role === after.role && before.users === after.users &&
  before.currency === after.currency && before.report === after.report && before.terminalId === after.terminalId &&
  (before.transactions === after.transactions || (before.transactions?.length === after.transactions?.length &&
    !!before.transactions?.every((row, index) => row === after.transactions?.[index]))));
