import React, { useEffect, useRef } from 'react';
import type { ArticleFormat, ArticleFormatsDTO } from '../services/articleFormats/contract';
import { availability, formatPrice, saleFormats } from '../services/articleFormats/domain';

interface Props {
  itemName: string;
  dto: ArticleFormatsDTO;
  variantId: string | null;
  tariffId: string;
  baseTariffPrice: number;
  stockBase: number;
  currencySymbol: string;
  deferFocus?: boolean;
  localPanel?: boolean;
  confirming?: boolean;
  confirmationMessage?: string;
  onSelect: (format: ArticleFormat, price: number) => void;
  onClose: () => void;
}

export default function ArticleFormatSelector(props: Props) {
  const formats = saleFormats(props.dto,props.variantId);
  const dialog = useRef<HTMLDivElement>(null);
  const defaultButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!props.deferFocus) return;
    let focusFrame: number | undefined;
    const paintFrame = requestAnimationFrame(() => {
      focusFrame = requestAnimationFrame(() => {
        const root = dialog.current;
        if (root && !root.contains(root.ownerDocument.activeElement)) {
          (defaultButton.current ?? root).focus({ preventScroll: true });
        }
      });
    });
    return () => {
      cancelAnimationFrame(paintFrame);
      if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
    };
  }, [props.deferFocus]);
  // The touch picker blocks the whole viewport but only needs to paint the panel.
  // Keeping the surrounding sales surface undimmed avoids a fullscreen alpha blend.
  return <div
    ref={dialog}
    tabIndex={props.deferFocus ? -1 : undefined}
    className={`fixed inset-0 z-[110] flex items-center justify-center p-4 ${props.localPanel ? '' : 'bg-black/60'}`}
    role="dialog"
    aria-modal="true"
    aria-label="Presentación de venta"
  >
    <div className={`bg-white rounded-2xl p-6 w-full max-w-lg ${props.localPanel ? '[contain:paint] outline outline-2 outline-slate-500' : ''}`}>
      <div className="flex justify-between items-center mb-4"><h2 className="font-bold text-lg">{props.itemName} · Presentación</h2>
        <button onClick={props.onClose} aria-label="Cerrar">✕</button></div>
      {formats.length === 0 && <p>No hay presentaciones habilitadas para esta variante.</p>}
      {props.confirming && <p role="status" className="mb-3 text-sm text-gray-600">Verificando presentación…</p>}
      {props.confirmationMessage && <p role="status" className="mb-3 text-sm text-amber-800">{props.confirmationMessage}</p>}
      <div className="space-y-2">{formats.map(format => {
        const price = formatPrice(format,props.tariffId,props.baseTariffPrice);
        return <button key={format.id} ref={format.default_sale ? defaultButton : undefined} autoFocus={format.default_sale && !props.deferFocus} disabled={props.confirming} onClick={() => props.onSelect(format,price)} className="w-full text-left border rounded-xl p-3 hover:bg-blue-50">
          <span className="font-bold">{format.name} ({format.abbreviation})</span>
          {format.default_sale && <span className="ml-2 text-xs text-blue-600">Predeterminada</span>}
          <div>{props.currencySymbol}{price.toFixed(2)} · {format.factor} unidades base</div>
          <div className="text-sm text-gray-500">Disponibles: {Math.max(0,availability(props.stockBase,format.factor))}</div>
        </button>;
      })}</div>
    </div>
  </div>;
}
