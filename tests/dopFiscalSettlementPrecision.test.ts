import assert from 'node:assert/strict';
import test from 'node:test';
import { assertDopFiscalSettlement } from '../services/fiscal/DopFiscalSettlement';

const cartTotal = 100.57 + 18.10;
const settlementError = /FISCAL_WORKFLOW_SETTLEMENT_INVALID/;

test('settles the observed single-item cart total with an exact DOP tender', () => {
    const source = {
        currency: 'DOP',
        total: cartTotal,
        payments: [{ method: 'CASH', amount: 118.67 }],
    };
    const snapshot = structuredClone(source);

    assert.doesNotThrow(() => assertDopFiscalSettlement(source));
    assert.deepEqual(source, snapshot);
});

test('compares credit, applied amounts and settlement aliases in cents', () => {
    assert.doesNotThrow(() => assertDopFiscalSettlement({
        currency: 'DOP',
        total: cartTotal,
        pendingBalance: 0.10 + 0.20,
        payments: [
            { method: 'CASH', amount: 118.37 },
            { method: 'CREDIT', amount: 0.10 + 0.20, amountApplied: 0.30 },
        ],
        settlementAppliedBase: cartTotal - 0.30,
        settlement_applied_base: 118.37,
    }));
});

test('rejects a one-cent shortfall, sub-cent amounts and conflicting monetary aliases', () => {
    for (const [total, payment] of [
        [cartTotal, { method: 'CASH', amount: 118.66 }],
        [118.671, { method: 'CASH', amount: 118.67 }],
        [cartTotal, { method: 'CASH', amount: 118.671 }],
        [cartTotal, { method: 'CASH', amount: 118.67, amountApplied: 118.67, appliedAmount: 118.66 }],
    ] as const) {
        assert.throws(
            () => assertDopFiscalSettlement({ currency: 'DOP', total, payments: [payment] }),
            settlementError,
        );
    }
});
