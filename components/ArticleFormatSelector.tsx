import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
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
  nativeContext?: string;
  confirming?: boolean;
  confirmationMessage?: string;
  onSelect: (format: ArticleFormat, price: number) => void;
  onClose: () => void;
}

export function nativePresentationRows(props: Pick<Props, 'dto' | 'variantId' | 'tariffId' | 'baseTariffPrice' | 'stockBase' | 'currencySymbol'>) {
  return saleFormats(props.dto, props.variantId).map(format => {
    const price = formatPrice(format, props.tariffId, props.baseTariffPrice);
    const stock = Math.max(0, availability(props.stockBase, format.factor));
    return {
      format,
      price,
      label: `${format.name} (${format.abbreviation})${format.default_sale ? ' · Predeterminada' : ''}`,
      detail: `${props.currencySymbol}${price.toFixed(2)} · ${format.factor} unidades base · Disponibles: ${stock}`,
    };
  });
}

interface NativePresentationContent {
  title: string;
  rows: Array<{ id: string; label: string; detail: string }>;
}

interface NativePresentationPickerPlugin {
  prepare(options: NativePresentationContent): Promise<void>;
  discardPrepared(): Promise<void>;
  show(options: NativePresentationContent & { requestId: string }): Promise<{ optionId?: string }>;
  dismiss(options: { requestId: string }): Promise<void>;
}

const nativePicker = registerPlugin<NativePresentationPickerPlugin>('NativePresentationPicker');
let pickerSequence = 0;

export function nativePresentationContent(props: Parameters<typeof nativePresentationRows>[0] & Pick<Props, 'itemName'>) {
  return {
    title: `${props.itemName} · Presentación`,
    rows: nativePresentationRows(props).map(({ format, label, detail }) => ({ id: format.id, label, detail })),
  };
}

export function usePreparedNativePresentation(content: NativePresentationContent | null) {
  const serialized = content?.rows.length ? JSON.stringify(content) : '';
  useEffect(() => {
    if (Capacitor.getPlatform() !== 'android' || !Capacitor.isPluginAvailable('NativePresentationPicker')) return;
    if (serialized) {
      void nativePicker.prepare(JSON.parse(serialized)).catch(() => {});
      return () => { void nativePicker.discardPrepared().catch(() => {}); };
    }
  }, [serialized]);
}

function NativeArticleFormatSelector(props: Props) {
  const [useWeb, setUseWeb] = useState(false);
  const latest = useRef(props);
  latest.current = props;
  const { title, rows } = nativePresentationContent(props);
  const active = !useWeb && !props.confirming && !props.confirmationMessage && rows.length > 0;
  const { nativeContext } = props;
  const rowsKey = JSON.stringify(rows);

  useLayoutEffect(() => {
    if (!active) return;
    let current = true;
    const requestId = String(++pickerSequence);
    void nativePicker.show({ requestId, title, rows: JSON.parse(rowsKey) }).then(({ optionId }) => {
      if (!current) return;
      if (!optionId) {
        latest.current.onClose();
        return;
      }
      const currentRows = nativePresentationRows(latest.current);
      const shown = JSON.parse(rowsKey) as Array<{ id: string; label: string; detail: string }>;
      const displayed = shown.find(row => row.id === optionId);
      const selected = currentRows.find(row => row.format.id === optionId);
      if (!selected || !displayed || selected.label !== displayed.label || selected.detail !== displayed.detail
          || latest.current.nativeContext !== nativeContext) {
        setUseWeb(true);
        return;
      }
      latest.current.onSelect(selected.format, selected.price);
    }).catch(() => {
      if (current) setUseWeb(true);
    });
    return () => {
      current = false;
      void nativePicker.dismiss({ requestId }).catch(() => {});
    };
  }, [active, nativeContext, rowsKey, title]);

  return active ? <span hidden data-pos-scanner-enabled="false" /> : <WebArticleFormatSelector {...props} />;
}

export default function ArticleFormatSelector(props: Props) {
  const useNativePicker = props.deferFocus && Capacitor.getPlatform() === 'android'
    && Capacitor.isPluginAvailable('NativePresentationPicker');
  return useNativePicker ? <NativeArticleFormatSelector {...props} /> : <WebArticleFormatSelector {...props} />;
}

function WebArticleFormatSelector(props: Props) {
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
    <div className={`pos-light-controls bg-white rounded-2xl p-6 w-full max-w-lg ${props.localPanel ? '[contain:paint] outline outline-2 outline-slate-500' : ''}`}>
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
