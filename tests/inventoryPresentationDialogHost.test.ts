import assert from 'node:assert/strict';
import test from 'node:test';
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
