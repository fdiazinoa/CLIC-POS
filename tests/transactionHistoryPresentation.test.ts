import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeHistoryById, resolveHistoryDiscountTotal, resolveHistoryTerminalName } from '../utils/transactionHistoryPresentation';

test('resolves a friendly terminal name from ERP and local aliases', () => {
  const terminals = [{
    id: 'T1',
    name: 'Caja local',
    config: {
      terminalName: 'Caja 003',
      stationNumber: 'POS-003',
      erpBinding: { terminalId: '9ffc6771-7845-4976-afd3-20cebc3cc6e8' }
    }
  }] as any;

  assert.equal(
    resolveHistoryTerminalName(
      { terminalId: '9ffc6771-7845-4976-afd3-20cebc3cc6e8' },
      terminals
    ),
    'Caja 003'
  );
  assert.equal(
    resolveHistoryTerminalName(
      { terminalId: 'old-terminal', terminalName: 'Caja Terraza' },
      []
    ),
    'Caja Terraza'
  );
});

test('uses persisted discount amount and supports legacy line discounts', () => {
  assert.equal(resolveHistoryDiscountTotal({ discountAmount: 25, items: [] }), 25);
  assert.equal(resolveHistoryDiscountTotal({
    items: [{ price: 80, originalPrice: 100, quantity: 2 }]
  } as any), 40);
});

const active = { id: 'tx1', displayId: 'T1', date: '2026-12-13T23:35:36Z', total: 118.67 } as import('../types').Transaction;
const archived = { ...active, zReportId: 'report1', zReportSequence: 'Z6000015' };

test('a retained V3 row keeps the archived Z across storage and live history merges', () => {
  const stored = mergeHistoryById([archived, active]);
  const grid = mergeHistoryById([...stored.values(), active]);
  assert.equal(grid.size, 1);
  assert.deepEqual(grid.get(active.id), archived);
  assert.equal(active.zReportId, undefined);
});

test('a newer partial refund retains its state and the original close in either order', () => {
  const refund = { ...active, status: 'PARTIAL_REFUND' as const, updatedAt: '2026-12-14T04:00:00Z' };
  for (const rows of [[archived, refund], [refund, archived]]) {
    assert.deepEqual(mergeHistoryById(rows).get(active.id), { ...archived, ...refund });
  }
});

test('matching folios with different IDs never inherit a close', () => {
  const open = { ...active, id: 'tx2' };
  assert.equal(mergeHistoryById([archived, open]).get(open.id), open);
});

test('only a matching report ID may supply a missing sequence', () => {
  const current = { ...active, zReportId: 'report2' };
  assert.equal(mergeHistoryById([archived, current]).get(active.id), current);
  assert.deepEqual(mergeHistoryById([archived, { ...active, zReportId: 'report1' }]).get(active.id), archived);
});
