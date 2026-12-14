import test from 'node:test';
import assert from 'node:assert/strict';
import type { Collection } from '../types';
import { collectionCashByCurrency, expectedDrawerCash, selectZCollections } from '../utils/zReportCollections';
import { calculateZReportStats } from '../utils/analytics';

const receipt: Collection = { id: 'RC-1', displayId: 'RC-101', terminalId: 'T1', method: 'CASH',
    userId: 'U', userName: 'operator', customerId: 'C', customerName: 'customer', date: '2026-12-13T00:00:00Z',
    totalAmount: 3000, allocations: [], syncStatus: 'PENDING' };

test('recovered and new cash receipts contribute once to drawer totals, separately from sales', () => {
    const old = { ...receipt, _posRecovery: { snapshotId: 'z0' } };
    const current = { ...receipt, id: 'RC-2', totalAmount: 1000 };
    const selection = selectZCollections([old, old, current], true);
    const cash = collectionCashByCurrency(selection, 'DOP')!;
    const sales = { DOP: 35000 - 2000 };
    const cashIn = { DOP: 5000 + 3000 };
    assert.deepEqual(expectedDrawerCash(sales, cashIn, { DOP: 1500 }, cash), { DOP: 43500 });
    assert.equal(sales.DOP, 33000);
    assert.equal(cashIn.DOP, 8000);
    const stats = calculateZReportStats([], selection);
    assert.equal(stats.grossSales, 0);
    assert.equal(stats.collectionsTotal, 4000);
});

test('a currency with only cash receipts requires declaration in the amount physically received', () => {
    const entries = [{ ...receipt, currencyCode: 'USD', receivedAmountOriginal: 50, exchangeRate: 60 },
        { ...receipt, id: 'RC-2', currencyCode: 'USD', exchangeRate: 60, totalAmount: 600 }];
    assert.deepEqual(expectedDrawerCash({}, {}, {}, collectionCashByCurrency(entries, 'DOP')!), { USD: 60 });
    assert.equal(collectionCashByCurrency([{ ...receipt, currencyCode: 'USD' }], 'DOP'), null);
});

test('catalog, closed receipts, other payment methods and booking advances cannot increase CxC cash', () => {
    const rows = [{ id: 'catalog' } as Collection, { ...receipt, zReportId: 'Z-1' },
        { ...receipt, id: 'card', method: 'CARD' as const },
        { ...receipt, id: 'booking', bookingActivityId: 'booking-1' }];
    const filtered = selectZCollections(rows, true);
    assert.deepEqual(filtered.map(c => c.id), ['card', 'booking']);
    assert.deepEqual(expectedDrawerCash({}, {}, {}, collectionCashByCurrency(filtered, 'DOP')!), {});
    assert.equal(selectZCollections(rows, false), rows);
});
