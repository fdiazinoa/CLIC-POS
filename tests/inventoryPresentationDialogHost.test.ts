import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createInventoryPresentationPicker } from '../components/InventoryPresentationDialogHost';
import type { Product } from '../types';

test('the presentation host receives one synchronous update on opening and closing', () => {
  const picker = createInventoryPresentationPicker();
  const agua = { id: 'agua', name: 'Agua' } as Product;
  const observed: unknown[] = [];
  const unsubscribe = picker.subscribe(() => observed.push(picker.getSnapshot()));

  assert.equal(picker.getSnapshot(), null);
  picker.set(agua, true);
  assert.deepEqual(observed, [{ product: agua, deferFocus: true }]);
  picker.set(null);
  picker.set(null);
  assert.deepEqual(observed, [{ product: agua, deferFocus: true }, null]);
  unsubscribe();
  picker.set(agua);
  assert.equal(observed.length, 2);
});

test('the touch picker blocks the viewport while painting only its panel', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { default: ArticleFormatSelector } = await import('../components/ArticleFormatSelector');
  type SelectorProps = import('react').ComponentProps<typeof ArticleFormatSelector>;
  const props: SelectorProps = {
    itemName: 'Agua',
    dto: { formats: [] } as unknown as SelectorProps['dto'],
    variantId: null,
    tariffId: 'general',
    baseTariffPrice: 1,
    stockBase: 1,
    currencySymbol: 'RD$',
    onSelect() {},
    onClose() {},
  };
  const standard = renderToStaticMarkup(createElement(ArticleFormatSelector, props));
  const local = renderToStaticMarkup(createElement(ArticleFormatSelector, { ...props, localPanel: true }));
  assert.match(standard, /bg-black\/60/);
  assert.doesNotMatch(local, /bg-black\/60|pointer-events-none/);
  assert.match(local, /fixed inset-0/);
  assert.match(local, /role="dialog" aria-modal="true"/);
  assert.match(local, /\[contain:paint\]/);
});

test('native rows use the sale order and describe the same price and base units as the web picker', async () => {
  const { nativePresentationRows } = await import('../components/ArticleFormatSelector');
  type RowProps = Parameters<typeof nativePresentationRows>[0];
  const unit = { id: 'unit', name: 'Unidad', abbreviation: 'UND', factor: 1, variantId: null,
    active: true, allow_sale: true, default_sale: false, sort_order: 0, prices: [{ tariffId: 'general', price: 100 }] };
  const pack = { ...unit, id: 'pack', name: 'Pack', abbreviation: 'PACK', factor: 12,
    default_sale: true, prices: [{ tariffId: 'general', price: 250 }] };
  const rows = nativePresentationRows({
    dto: { formats: [unit, pack, { ...unit, id: 'disabled', allow_sale: false }] } as RowProps['dto'],
    variantId: null, tariffId: 'general', baseTariffPrice: 100, stockBase: 26, currencySymbol: 'RD$',
  });
  assert.deepEqual(rows.map(row => row.format.id), ['pack', 'unit']);
  assert.match(rows[0].label, /Pack \(PACK\)/);
  assert.match(rows[0].detail, /RD\$250\.00 · 12 unidades base · Disponibles: 2/);
  assert.match(rows[1].detail, /RD\$100\.00 · 1 unidades base · Disponibles: 26/);
});


test('Tickets opens its web picker only from an explicit search result click', () => {
  const pos = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
  const searchStart = pos.indexOf('/* RETAIL MODE SEARCH BAR */');
  const resultClick = pos.indexOf('handleProductClick(product, matchingRetailPreview, isCurrent)', searchStart);
  assert.ok(searchStart >= 0 && resultClick > searchStart);
  const search = pos.slice(searchStart, pos.indexOf('</button>', resultClick));
  assert.match(search, /onChange=\{\(e\) => handleCatalogSearchInput\(e.target.value\)\}/);
  assert.match(search, /onClick=\{\(\) => \{[\s\S]+?handleProductClick\(product, matchingRetailPreview, isCurrent\)/);
  assert.doesNotMatch(search, /onPointer(?:Down|Up)/);
  assert.doesNotMatch(pos, /usePreparedNativePresentation/);
  assert.match(pos, /<InventoryPresentationDialogHost[\s\S]+?confirming=\{confirmingPresentation\}/);
  assert.doesNotMatch(pos, /deferFocus=\{/);
});
