import assert from 'node:assert/strict';
import test from 'node:test';
import type { Customer, Transaction } from '../types';
import { assertCustomerNumberAcknowledgement, buildCustomerMutationEnvelope, customerNumberIdentity, withCustomerNumberSnapshot } from '../services/sync/customerIdentityContract';
import { buildPaymentPostedPayload, buildSalePostedPayload } from '../services/sync/SalePostedContract';
import { buildErpSalePayload } from '../services/sync/erpOutboundPayloads';

const customer: Customer = {
    id: 'customer-local-uuid', name: 'Cliente de prueba', customer_code: 'CLI-040000',
    master_number_range_id: 'range-uuid', master_number_value: 40000,
    source_terminal_id: 'terminal-uuid', created_source: 'POS',
};
const sale = (): Transaction => ({
    id: 'TXN-1', customerId: customer.id, customerName: customer.name,
    customerSnapshot: { name: customer.name, taxId: '123' },
    date: '2026-09-02T18:00:00Z', total: 100, netAmount: 100, taxAmount: 0,
    items: [{ id: 'item', quantity: 1, price: 100, totalAmount: 100 }],
    payments: [{ id: 'payment', method: 'CASH', amount: 100 }],
    documentType: 'TICKET' as const,
} as Transaction);

test('freezes the assigned range code into both sale and payment events', () => {
    const original = sale();
    const frozen = withCustomerNumberSnapshot(original, customer);
    assert.deepEqual(original, sale(), 'does not mutate caller data');
    for (const event of [buildSalePostedPayload(frozen), buildPaymentPostedPayload(frozen)]) {
        assert.equal(event?.summary.customer_id, customer.id);
        assert.equal(event?.summary.customer_code, 'CLI-040000');
        assert.equal(event?.summary.customer.master_number_range_id, 'range-uuid');
        assert.equal(event?.summary.customer.master_number_value, 40000);
    }
    const legacy = buildErpSalePayload(frozen as any);
    assert.equal(legacy.customer_code, 'CLI-040000');
    assert.equal(legacy.customer?.master_number_value, 40000);
});

test('does not use UUID as code, enrich another customer, or renumber a frozen snapshot', () => {
    assert.equal(customerNumberIdentity({ id: 'UUID' }).customer_code, undefined);
    const transaction = sale();
    assert.equal(withCustomerNumberSnapshot(transaction, { ...customer, id: 'other' }), transaction);
    const frozen = withCustomerNumberSnapshot(transaction, customer);
    assert.equal(withCustomerNumberSnapshot(frozen, { ...customer, customer_code: 'CLI-040001' }), frozen);
    assert.equal(buildSalePostedPayload(transaction).summary.customer_code, undefined);
});

test('customer mutation sends the persistent event ID and the same range code on retry', () => {
    const mutation = { id: 'master-number-customer-local-uuid', customerId: customer.id,
        customer: { ...customer, taxId: '123', creditDays: 30, creditLimit: 100 },
        terminalId: 'terminal-uuid', operation: 'UPSERT', createdAt: '2026-09-02T18:00:00Z' };
    const payload = buildCustomerMutationEnvelope(mutation);
    assert.equal(payload.event_id, mutation.id);
    assert.equal(payload.source_customer_id, customer.id);
    assert.equal(payload.customer?.customer_code, 'CLI-040000');
    assert.equal(payload.customer?.tax_id, '123');
    assert.equal(payload.customer?.credit_days, 30);
    assert.deepEqual(buildCustomerMutationEnvelope(mutation), payload);
});

test('customer mutation reuses the original POS identity after an ERP snapshot changes its id', () => {
    const payload = buildCustomerMutationEnvelope({
        id: 'mutation-2', customerId: 'erp-customer-uuid', terminalId: 'terminal-1', operation: 'UPSERT',
        createdAt: '2026-09-12T12:00:00.000Z',
        customer: { id: 'erp-customer-uuid', source_customer_id: 'original-pos-uuid', name: 'Caridad Olivo' },
    });
    assert.equal(payload.source_customer_id, 'original-pos-uuid');
});

test('number acknowledgement follows the original POS identity after a snapshot', () => {
    const snapshotCustomer = {
        ...customer,
        id: 'erp-customer-uuid',
        source_customer_id: 'customer-local-uuid',
    };
    assert.doesNotThrow(() => assertCustomerNumberAcknowledgement({ results: [{
        status: 'APPLIED',
        source_customer_id: 'customer-local-uuid',
        erp_customer_id: 'erp-customer-uuid',
        customer_code: 'CLI-040000',
    }] }, snapshotCustomer));
});

test('range progress requires a successful ACK with the exact customer code', () => {
    const result = { status: 'APPLIED', source_customer_id: customer.id, erp_customer_id: 'erp-uuid', customer_code: 'CLI-040000' };
    assert.doesNotThrow(() => assertCustomerNumberAcknowledgement({ results: [result] }, customer));
    assert.doesNotThrow(() => assertCustomerNumberAcknowledgement({ results: [{ ...result, status: 'DUPLICATE' }] }, customer));
    for (const response of [null, {}, { results: [{ ...result, customer_code: 'POS-ABC' }] },
        { results: [{ ...result, source_customer_id: 'other' }] },
        { results: [{ ...result, status: 'DUPLICATE', error_code: 'CONFLICT' }] }]) {
        assert.throws(() => assertCustomerNumberAcknowledgement(response, customer), /CUSTOMER_CODE_ACK_MISMATCH/);
    }
});

test('customer transport retains rejected events on HTTP 422 and in HTTP 207, and only accepts a matching ACK', async () => {
    const { ApiSyncAdapter } = await import('../services/sync/ApiSyncAdapter');
    const { saveSyncProfile, resolveSyncTarget } = await import('../services/sync/SyncProfile');
    const map = new Map<string, string>();
    const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => map.set(key, value),
        removeItem: (key: string) => map.delete(key),
    } });
    try {
        saveSyncProfile({
            contractedProduct: 'POS_ERP', cloudChannel: 'ERP_ACTIVE', posRuntime: 'MASTER',
            dataMaster: 'ERP', contractSource: 'ERP_REGISTER', erpReadyForSales: true,
            erpBaseUrl: 'https://erp.invalid', erpTerminalId: '9ffc6771-7845-4976-afd3-20cebc3cc6e8',
        } as Parameters<typeof saveSyncProfile>[0]);
        assert.equal(resolveSyncTarget().kind, 'ERP_ACTIVE');
        const adapter = new ApiSyncAdapter() as any;
        adapter.authenticateOperationalTarget = async () => ({
            baseUrl: 'https://erp.invalid/api/sync', token: 'test', terminalId: 'terminal-uuid', useLocalTarget: false,
        });
        adapter.buildOperationalPostBody = (_target: unknown, data: unknown) => data;
        adapter.buildOperationalHeaders = () => ({});
        adapter.getLocalDeviceHeaders = () => ({});
        adapter.resolveCapacitorPlatform = () => 'web';
        const sent: string[] = [];
        let status = 422;
        const failed = { status: 'FAILED', source_customer_id: customer.id,
            error_code: 'CUSTOMER_IDENTITY_CONFLICT', error_message: 'Correo o documento ya registrado' };
        let results: Record<string, unknown>[] = [failed];
        adapter.fetchWithRetry = async (url: string, request: RequestInit) => {
            assert.equal(url, 'https://erp.invalid/api/sync/customers/upsert');
            sent.push(String(request.body));
            return Response.json({ success: status < 400, results }, { status });
        };
        const mutation = {
            id: 'EVENT', customerId: customer.id, operation: 'UPSERT', customer,
            terminalId: 'terminal-uuid', createdAt: '2026-12-02T12:00Z',
        };
        const conflict = { code: 'CUSTOMER_IDENTITY_CONFLICT' };
        await assert.rejects(adapter.pushCustomerMutation(mutation), conflict);
        await assert.rejects(adapter.pushCustomerMutation(mutation), conflict);
        assert.equal(sent[0], sent[1]);
        const applied = { status: 'APPLIED', event_id: mutation.id, source_customer_id: customer.id,
            erp_customer_id: 'erp-uuid', customer_code: customer.customer_code };
        status = 207;
        results = [failed, { ...applied, source_customer_id: 'unrelated-success' }];
        await assert.rejects(adapter.pushCustomerMutation(mutation), conflict);
        results = [{ ...failed, source_customer_id: 'unrelated-failure' }, applied];
        await assert.doesNotReject(adapter.pushCustomerMutation(mutation));
        results = [{ ...applied, erp_customer_id: '' }];
        await assert.rejects(adapter.pushCustomerMutation(mutation), /CUSTOMER_ACK_INVALID/);
        results = [{ ...applied, customer_code: 'CLI-WRONG' }];
        await assert.rejects(adapter.pushCustomerMutation(mutation), /CUSTOMER_CODE_ACK_MISMATCH/);
        results = [{ ...applied, status: 'DUPLICATE' }];
        await assert.doesNotReject(adapter.pushCustomerMutation(mutation));
        assert.ok(sent.every(row => row === sent[0]));
    } finally {
        if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
        else Reflect.deleteProperty(globalThis, 'localStorage');
    }
});
