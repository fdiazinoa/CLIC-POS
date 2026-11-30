import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import type { DatabaseAdapter } from '../services/db/DatabaseAdapter';
import { DURABLE_OUTBOX_SCHEMA_SQL } from '../services/sync/DurableOutboxSchema';
import { PaymentIntentService } from '../services/payments/PaymentIntentService';
import { FISCAL_WORKFLOW_V2_SCHEMA } from '../services/db/FiscalWorkflowV2Store';
import { isUnknownCardOutcomeStatus } from '../utils/cardOutcomeException';

class MemoryAdapter implements DatabaseAdapter {
    readonly adapterType = 'local' as const;
    readonly sqlite = new Database(':memory:');

    constructor() {
        this.sqlite.exec(`
            CREATE TABLE documents (
                collection_name TEXT NOT NULL, doc_id TEXT NOT NULL, data TEXT NOT NULL, updatedAt TEXT NOT NULL,
                PRIMARY KEY (collection_name, doc_id)
            );
            ${DURABLE_OUTBOX_SCHEMA_SQL}
            ${FISCAL_WORKFLOW_V2_SCHEMA}
        `);
    }

    async connect() {}
    async disconnect() { this.sqlite.close(); }
    async getCollection<T>() { return [] as T[]; }
    async saveCollection<T>() {}
    async saveDocument<T extends { id: string }>() {}
    async bulkUpsert<T extends { id: string }>() {}
    async bulkUpdateProducts() {}
    async getDocument<T>() { return null as T | null; }
    async deleteDocument() {}

    async executeSQL(query: string, params: any[] = []): Promise<any> {
        const statement = this.sqlite.prepare(query);
        if (statement.reader) {
            const rows = statement.all(...params) as Record<string, any>[];
            const columns = rows[0] ? Object.keys(rows[0]) : statement.columns().map(column => column.name);
            return [{ columns, values: rows.map(row => columns.map(column => row[column])) }];
        }
        const result = statement.run(...params);
        return { changes: { changes: result.changes } };
    }
}

const input = { paymentId: 'ns:payment:0', provider: 'AZUL', integrationId: 'azul-main', amount: 100, currencyCode: 'DOP' };

test('an unanswered fiscal card reuses the original fenced intent and cannot authorize again', async () => {
    const adapter = new MemoryAdapter();
    try {
        const service = new PaymentIntentService(adapter, () => true);
        const futureCheckout = { checkoutId: 'checkout-1', transactionId: 'transaction-1' };
        adapter.sqlite.prepare(`INSERT INTO pos_fiscal_checkouts_v2
          (checkout_id, transaction_id, scope_key, cart_identity, checkout_json, phase) VALUES (?, ?, ?, ?, ?, 'EFFECT_POSSIBLE')`)
            .run(futureCheckout.checkoutId, futureCheckout.transactionId, 'scope', 'cart', JSON.stringify({ paymentIds: [input.paymentId] }));
        adapter.sqlite.prepare('INSERT INTO pos_fiscal_checkout_current_v2 (scope_key, checkout_id) VALUES (?,?)')
            .run('scope', futureCheckout.checkoutId);

        const attemptInput = { ...input, futureCheckout };
        const original = await service.create(attemptInput);
        await service.markAuthorizing(original!.intentId, false, futureCheckout);
        for (const status of ['AUTHORIZING', 'UNKNOWN', 'RECONCILIATION_REQUIRED']) {
            adapter.sqlite.prepare('UPDATE payment_intents_v2 SET status=?').run(status);
            const retained = await service.create(attemptInput);
            assert.equal(retained?.intentId, original?.intentId);
            assert.equal(retained?.status, status);
            assert.equal(isUnknownCardOutcomeStatus(retained?.status), true);
            await assert.rejects(service.markAuthorizing(original!.intentId, false, futureCheckout), /PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
        }
        await assert.rejects(service.create({ ...attemptInput, amount: 99 }), /PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
        await assert.rejects(service.create({ ...attemptInput, futureCheckout: { ...futureCheckout, checkoutId: 'another' } }), /PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
        adapter.sqlite.prepare('DELETE FROM pos_fiscal_checkout_current_v2').run();
        await assert.rejects(service.create(attemptInput), /PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
        assert.deepEqual(adapter.sqlite.prepare('SELECT status, count(*) AS count FROM payment_intents_v2').get(), { status: 'RECONCILIATION_REQUIRED', count: 1 });
    } finally {
        await adapter.disconnect();
    }
});

test('a card the terminal never answered cannot be sent twice: the retry asks for the voucher', async () => {
    const adapter = new MemoryAdapter();
    try {
        const service = new PaymentIntentService(adapter, () => true);
        const first = await service.create(input);
        // The persisted status always comes back, even for a plain (non-retained) sale.
        assert.equal(first?.status, 'CREATED');
        await service.markAuthorizing(first!.intentId);
        await service.markFailed(first!.intentId, { declined: false, error: 'timeout after terminal approval' });
        const repeated = await service.create(input);
        assert.equal(repeated?.intentId, first!.intentId);
        assert.equal(repeated?.status, 'RECONCILIATION_REQUIRED');
        assert.equal(isUnknownCardOutcomeStatus(repeated?.status), true, 'the box must stop and confirm with the voucher');
        // The database itself refuses the second authorization while the outcome is unknown.
        await assert.rejects(service.markAuthorizing(first!.intentId), /PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
    } finally {
        await adapter.disconnect();
    }
});

test('an explicit decline stays retryable and an approval is reused', async () => {
    const adapter = new MemoryAdapter();
    try {
        const service = new PaymentIntentService(adapter, () => true);
        const intent = await service.create(input);
        await service.markAuthorizing(intent!.intentId);
        await service.markFailed(intent!.intentId, { declined: true, error: 'FONDOS INSUFICIENTES', responseCode: '51' });
        const afterDecline = await service.create(input);
        assert.equal(afterDecline?.status, 'DECLINED');
        assert.equal(isUnknownCardOutcomeStatus(afterDecline?.status), false);
        // The cashier may try again with another card: a declined tender is a real answer.
        await service.markAuthorizing(intent!.intentId);
        await service.markAuthorized(intent!.intentId, { providerReference: 'REF-1', authorizationCode: 'AUT-1', responseCode: '00' });
        const afterApproval = await service.create(input);
        assert.equal(afterApproval?.status, 'AUTHORIZED');
        assert.equal(afterApproval?.providerReference, 'REF-1');
        // An approved charge is reused, never authorized again.
        await assert.rejects(service.markAuthorizing(intent!.intentId), /PAYMENT_INTENT_RECONCILIATION_REQUIRED/);
    } finally {
        await adapter.disconnect();
    }
});
