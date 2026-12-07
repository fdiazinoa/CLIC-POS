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
