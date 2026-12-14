import type { Collection } from '../types';

// The same local store may also contain catalog collections.
export function isCashCollectionDocument(value: unknown): value is Collection {
    const row = value as Partial<Collection> | null;
    return typeof row?.id === 'string' && !!row.id.trim()
        && typeof row.customerId === 'string' && !!row.customerId.trim()
        && Number.isFinite(row.totalAmount) && Array.isArray(row.allocations);
}

export function selectZCollections(rows: Collection[], enabled: boolean, replacementId?: string) {
    if (!enabled) return rows;
    const ids = new Set<string>();
    return rows.filter(row => {
        if (!isCashCollectionDocument(row) || (row.zReportId && row.zReportId !== replacementId)
            || ids.has(row.id)) return false;
        ids.add(row.id);
        return true;
    });
}

export function collectionCashByCurrency(rows: Collection[], baseCurrency: string) {
    const cash: Record<string, number> = Object.create(null);
    for (const row of rows) {
        // Booking advances remain separate from accounts-receivable payments.
        if (row.method !== 'CASH' || row.bookingActivityId) continue;
        const currency = row.currencyCode?.trim().toUpperCase() || baseCurrency;
        const rate = currency === baseCurrency ? 1 : row.exchangeRate;
        const amount = row.receivedAmountOriginal ?? (rate && rate > 0 ? row.totalAmount / rate : NaN);
        if (!Number.isFinite(amount) || amount <= 0) return null;
        cash[currency] = Math.round(((cash[currency] || 0) + amount + Number.EPSILON) * 100) / 100;
    }
    return cash;
}

// Keep cash from sales, change and movements separate from debt repayments.
export function expectedDrawerCash(sales: Record<string, number>, cashIn: Record<string, number>,
    cashOut: Record<string, number>, receipts: Record<string, number>) {
    const currencies = new Set([sales, cashIn, cashOut, receipts].flatMap(amounts => Object.keys(amounts)));
    const expected: Record<string, number> = {};
    currencies.forEach(code => {
        expected[code] = (sales[code] || 0) + (cashIn[code] || 0) - (cashOut[code] || 0) + (receipts[code] || 0);
    });
    return expected;
}
