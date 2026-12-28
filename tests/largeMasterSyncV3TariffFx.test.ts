import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import type { CartItem, Transaction, V3TariffConversion, V3TariffFxQuote } from '../types';
import {
  inventoryPresentationRevision, presentationFormatSnapshot, validateInventoryPresentation,
  type InventoryPresentationMaster, type PresentationFormat,
} from '../services/inventoryPresentations/contract';
import { repriceV3Cart } from '../services/sync/LargeMasterSyncV3CartTariff';
import { validateV3FrozenFiscalAmounts } from '../services/sync/LargeMasterSyncV3FinancialCommit';
import {
  assertStandaloneV3TariffFxLines, assertV3TariffConversion, convertV3TariffPrice, readV3TariffFxQuote,
} from '../services/sync/LargeMasterSyncV3TariffFx';
import { normalizeTransactionForSync } from '../services/sync/sourceIdentity';

const quote: V3TariffFxQuote = { currency: 'USD', baseCurrency: 'DOP', rate: 59.75, source: 'company' };
const conversion: V3TariffConversion = { ...quote, sourceUnitPrice: 2, sourceCommercialPrice: 2 };
const authority = {
  syncId: 'catalogue', syncVersion: 17, tariffId: 'DOP', taxIncluded: false, inventoryVersion: 1, inventoryCursor: '1',
};
const pack: PresentationFormat = {
  schemaVersion: 1, id: 'pack', variantId: null, name: 'Paquete', abbreviation: 'PQ', factor: 12, barcode: '000012',
  active: true, isBase: false, allowSale: true, allowPurchase: false, defaultSale: false, defaultPurchase: false,
  sortOrder: 1, prices: [{ tariffId: 'USD', price: 5 }],
};
const line = {
  id: 'agua', cartId: 'line', type: 'PRODUCT', quantity: 1, price: 85, originalPrice: 85,
  tariffs: [{ tariffId: 'DOP', price: 85 }], v3SaleAuthority: authority,
} as CartItem;

test('validated quote is USD → DOP only and rounds once at the unit price', () => {
  assert.equal(convertV3TariffPrice(2.01, quote), 120.1);
  assert.deepEqual(readV3TariffFxQuote({ currency: 'USD', fxQuote: quote }), quote);
  assert.equal(readV3TariffFxQuote({ currency: 'DOP' }), undefined);
  assert.equal(readV3TariffFxQuote({ currency: 'EUR' }), undefined);
  assert.throws(() => readV3TariffFxQuote({ currency: 'EUR', fxQuote: quote }), /SYNC_V3_TARIFF_CURRENCY_UNSUPPORTED/);
  for (const fxQuote of [undefined, { ...quote, rate: 0 }, { ...quote, rate: 1 }, { ...quote, rate: NaN },
    { ...quote, rate: '59.75' }, { ...quote, baseCurrency: 'EUR' }, { ...quote, source: 'tender' }, { ...quote, tenderRate: 60 }]) {
    assert.throws(() => readV3TariffFxQuote({ currency: 'USD', fxQuote }), /SYNC_V3_TARIFF_FX_REQUIRED/);
  }
});

test('explicit USD pack and inherited pack use the same raw presentation proof and round in DOP', async () => {
  const item = {
    product: { ...line, tariffConversion: conversion, price: 119.5, tariffs: [{ tariffId: 'USD', price: 2 }] },
    authority: { ...authority, tariffId: 'USD' }, taxes: [],
  };
  const cases: Array<[PresentationFormat, number, number]> = [[pack, 5, 298.75], [{ ...pack, prices: [] }, 24, 1434]];
  for (const [format, usd, dop] of cases) {
    const body = {
      schemaVersion: 1, contextRevision: null, itemId: line.id, sku: 'BEB-003', name: 'Agua',
      inventoryQuantityUnit: 'BASE', formats: [format],
      basePrices: [{ tariffId: 'DOP', price: 85, taxIncluded: false }, { tariffId: 'USD', price: 2, taxIncluded: false }],
    } satisfies Omit<InventoryPresentationMaster, 'masterRevision'>;
    const master = { ...body, masterRevision: await inventoryPresentationRevision(body) };
    const original = { ...line, inventoryPresentation: {
      schemaVersion: 1, itemId: line.id, variantId: null, format: presentationFormatSnapshot(format),
      commercialQuantity: 1, baseQuantity: 12, tariffId: 'DOP', masterRevision: master.masterRevision,
    } } satisfies CartItem;
    const [converted] = await repriceV3Cart([original], 'USD', async () => item, { [master.masterRevision]: master });
    assert.equal(converted.price, dop);
    assert.deepEqual(converted.tariffConversion, { ...conversion, sourceCommercialPrice: usd });
    const formatted = { ...converted, inventoryPresentation: converted.inventoryPresentation };
    assert.equal((await validateInventoryPresentation(formatted, master)).baseQuantity, 12);
    await assert.rejects(() => validateInventoryPresentation({ ...formatted, originalPrice: usd }, master), /SYNC_V3_TARIFF_FX_PRICE_INVALID/);
    await assert.rejects(() => validateInventoryPresentation({
      ...formatted, tariffConversion: { ...conversion, sourceCommercialPrice: 1 },
    }, master), /SYNC_V3_TARIFF_FX_PRICE_INVALID/);
    const [returnedToDop] = await repriceV3Cart([converted], 'DOP', async () => ({
      product: line, authority, taxes: [],
    }), { [master.masterRevision]: master });
    assert.equal(returnedToDop.price, 1020);
    assert.equal(returnedToDop.tariffConversion, undefined);
    assert.deepEqual(returnedToDop.tariffs, line.tariffs);
  }
});

test('standalone USD checkout rejects unauthorised prices and retains exact raw price and DOP original', () => {
  const converted = {
    ...line, price: 119.5, originalPrice: 119.5, tariffConversion: conversion,
    tariffs: [{ tariffId: 'USD', price: 2 }], v3SaleAuthority: { ...authority, tariffId: 'USD' },
  };
  assert.doesNotThrow(() => assertStandaloneV3TariffFxLines([converted]));
  assert.throws(() => assertStandaloneV3TariffFxLines([line]), /SYNC_V3_TARIFF_FX_REQUIRED/);
  assert.throws(() => assertStandaloneV3TariffFxLines([{ ...converted, price: 100 }]), /SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED/);
  assert.throws(() => assertStandaloneV3TariffFxLines([{ ...converted, adjustmentSource: 'PROMOTION' }]), /SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED/);
  assert.throws(() => assertStandaloneV3TariffFxLines([{ ...converted, adjustmentSource: 'TARIFF' }]), /SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED/);
  assert.throws(() => assertStandaloneV3TariffFxLines([{ ...converted, quantity: NaN }]), /SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED/);
  assert.throws(() => assertStandaloneV3TariffFxLines([{ ...converted, discountAmount: NaN }]), /SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED/);
  assert.throws(() => assertV3TariffConversion({ ...converted, tariffs: [{ tariffId: 'USD', price: 3 }] }, conversion, 'USD'), /SYNC_V3_TARIFF_FX_PRICE_INVALID/);
  assert.throws(() => assertV3TariffConversion(converted, { ...conversion, rate: 60 }, 'USD'), /SYNC_V3_TARIFF_FX_PRICE_INVALID/);
  const normalized = normalizeTransactionForSync({
    id: 'TEST-USD-FX', items: [converted], payments: [], currency: 'DOP', exchangeRate: 1,
  } as Transaction);
  assert.equal(normalized.items[0].originalPrice, 119.5);
  assert.deepEqual(normalized.items[0].tariffConversion, conversion);
  assert.deepEqual(normalized.items[0].tariffs, converted.tariffs);
  assert.equal(normalized.currency, 'DOP');
  assert.equal(normalized.exchangeRate, 1);
});

test('checkout rejects a retained FX line if the current V3 boundary disappears', async () => {
  const source = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('const assertNewCheckoutFiscalAuthority =');
  const end = source.indexOf('const validatePaymentModalAuthority =', start);
  const ast = ts.createSourceFile('POSInterface.tsx', source.slice(start, end), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = (ast.statements[0] as ts.VariableStatement).declarationList.declarations[0];
  assert.equal(declaration.name.getText(ast), 'assertNewCheckoutFiscalAuthority');
  const { outputText } = ts.transpileModule(`return ${declaration.initializer!.getText(ast)};`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  const checkout = new Function('processedCart', 'v3Operational', outputText)([{ ...line, tariffConversion: conversion }], undefined);
  await assert.rejects(() => checkout(), /SYNC_V3_TARIFF_FX_REQUIRED/);
});

test('the financial writer only accepts the supported direct DOP document for an FX line', () => {
  const document = {
    documentType: 'TICKET', currency: 'DOP', exchangeRate: 1,
    items: [{ ...line, price: 119.5, originalPrice: 119.5, tariffConversion: conversion }],
    total: 141.01, netAmount: 119.5, taxAmount: 21.51,
  } satisfies Partial<Transaction>;
  assert.doesNotThrow(() => validateV3FrozenFiscalAmounts(document));
  for (const unsupported of [
    { currency: 'USD' }, { exchangeRate: 59.75 }, { discountAmount: 1 },
    { restaurantTableId: 'table' }, { voluntaryTipAmount: 1 },
  ]) {
    assert.throws(() => validateV3FrozenFiscalAmounts({ ...document, ...unsupported }), /SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED/);
  }
});
