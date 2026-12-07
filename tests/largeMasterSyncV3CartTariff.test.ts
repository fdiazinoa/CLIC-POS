import assert from 'node:assert/strict';
import test from 'node:test';
import type { CartItem } from '../types';
import { presentationFormatSnapshot, type InventoryPresentationMaster } from '../services/inventoryPresentations/contract';
import type { V3OperationalProduct } from '../services/sync/LargeMasterSyncV3OperationalCatalog';
import { repriceV3Cart } from '../services/sync/LargeMasterSyncV3CartTariff';

const current = {
  id: 'agua', cartId: 'one', quantity: 2, price: 100, originalPrice: 100,
  v3SaleAuthority: { tariffId: 'general', binding: 'registered', warehouseId: 'warehouse' },
} as CartItem;
const mayorista = {
  product: { id: 'agua', price: 80, taxable: true, appliedTaxIds: ['VAT'] },
  authority: { tariffId: 'mayorista', taxIncluded: true },
} as V3OperationalProduct;

test('reprices ordinary lines from the selected tariff without changing their identity or quantity', async () => {
  const lines = [current, { ...current, cartId: 'two' }];
  let reads = 0;
  const next = await repriceV3Cart(lines, 'mayorista', async () => { reads++; return mayorista; }, {});
  assert.equal(reads, 1);
  assert.deepEqual(next.map(line => [line.cartId, line.quantity, line.price, line.originalPrice]), [['one', 2, 80, 80], ['two', 2, 80, 80]]);
  assert.deepEqual(next[0].v3SaleAuthority, { tariffId: 'mayorista', taxIncluded: true, binding: 'registered', warehouseId: 'warehouse' });
  assert.equal(current.price, 100);
});

test('reprices a pack while preserving its format and base inventory quantity', async () => {
  const format: InventoryPresentationMaster['formats'][number] = {
    schemaVersion: 1, id: 'pack', variantId: null, factor: 12, name: 'Pack', abbreviation: 'PACK', barcode: '',
    active: true, isBase: false, allowSale: true, allowPurchase: true, defaultSale: false, defaultPurchase: false,
    sortOrder: 1, prices: [{ tariffId: 'mayorista', price: 200 }],
  };
  const master = {
    formats: [format], basePrices: [{ tariffId: 'mayorista', price: 80, taxIncluded: true }],
  } as InventoryPresentationMaster;
  const line: CartItem = { ...current, price: 240, originalPrice: 240, inventoryPresentation: {
    schemaVersion: 1, itemId: 'agua', variantId: null, format: presentationFormatSnapshot(format),
    baseQuantity: 24, commercialQuantity: 2, masterRevision: 'master', tariffId: 'general',
  } };
  const [repriced] = await repriceV3Cart([line], 'mayorista', async () => mayorista, { master });
  assert.equal(repriced.price, 200);
  assert.deepEqual(repriced.inventoryPresentation, { ...line.inventoryPresentation, tariffId: 'mayorista' });
});

test('a missing price leaves every original line and its tariff intact', async () => {
  const lines = [current, { ...current, id: 'missing', cartId: 'two' }];
  const before = structuredClone(lines);
  await assert.rejects(repriceV3Cart(lines, 'mayorista', async id => id === 'agua' ? mayorista : null, {}),
    /SYNC_V3_TARIFF_PRICE_REQUIRED/);
  assert.deepEqual(lines, before);
});

test('retained reservations and manually overridden prices are not rewritten', async () => {
  for (const line of [{ ...current, v3ReservationId: 'reserved' }, { ...current, price: 45 }]) {
    await assert.rejects(repriceV3Cart([line], 'mayorista', async () => assert.fail('Protected price lookup'), {}),
      /SYNC_V3_TARIFF_CHANGE_PROTECTED_CART/);
  }
});
