import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { getInitialConfig } from '../constants';
import { applyTerminalConfigSnapshot, extractTerminalConfigSnapshot } from '../utils/terminalConfigSnapshot';
import { IndexedDBAdapter } from '../services/db/adapters/IndexedDBAdapter';
import { findCustomerDuplicates, normalizeCustomerDuplicatePolicy, customerFiscalKey, CustomerDuplicateError } from '../services/sync/customerDuplicatePolicy';
import type { Customer } from '../types';

Object.assign(globalThis, {
    window: { setTimeout, clearTimeout },
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
});

const defaults = { rnc: true, cedula: true, phone: false };
const scope = { policy: defaults, companyId: 'company', tenantId: 'tenant' };
const customer = (id: string, info: Partial<Customer> = {}): Customer => ({ id, name: id, ...info });

test('acepta booleanos estrictos, conserva el prefijo de celular y normaliza documentos ASCII', () => {
    assert.deepEqual(normalizeCustomerDuplicatePolicy(null), defaults);
    assert.deepEqual(normalizeCustomerDuplicatePolicy({ rnc: 'false', cedula: false, phone: 1 }),
        { rnc: true, cedula: false, phone: false });
    assert.equal(customerFiscalKey(' éß- aZ/123 '), 'AZ123');
    const catalog = [
        customer('rnc', { taxId: '1-01-12345-6', phone: '809.555.0100' }),
        customer('cedula', { taxId: '001-1234567-8', phone: '+1 809.555.0100' }),
        customer('foreign', { taxId: 'xx-101', companyId: 'another' }),
        customer('tenant', { taxId: '101123456', tenantId: 'another' }),
        customer('other', { taxId: 'xy-201' }),
        customer('empty', { taxId: '---', phone: '+' }),
    ];
    const phoneOn = { ...scope, policy: { ...defaults, phone: true } };
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { taxId: '101123456' }), scope), ['rnc']);
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { taxId: '00112345678' }), scope), ['cedula']);
    const disabled = { ...scope, policy: { rnc: false, cedula: false, phone: false } };
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { taxId: '00112345678' }), disabled), []);
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { taxId: '101123456' }), disabled), []);
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { phone: '809-555-0100' }), scope), []);
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { phone: '809-555-0100' }), phoneOn), ['rnc']);
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { phone: '1 809-555-0100', taxId: '101123456' }), phoneOn),
        ['rnc', 'cedula']);
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { phone: '1 809-555-0100', taxId: '00112345678' }), phoneOn), ['cedula']);
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { taxId: 'xx101' }), phoneOn), []);
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { taxId: 'xy201' }), disabled), ['other']);
    assert.deepEqual(findCustomerDuplicates(catalog, customer('new', { taxId: '---', phone: '+' }), phoneOn), []);
    assert.deepEqual(findCustomerDuplicates(catalog, catalog[0], phoneOn, 'rnc'), []);
    assert.deepEqual(findCustomerDuplicates(catalog, { ...catalog[0], id: 'projected', source_customer_id: 'rnc' }, phoneOn, 'projected'), []);
    assert.deepEqual(findCustomerDuplicates([...catalog, customer('second-rnc', { taxId: '101123456' })],
        customer('new', { taxId: '101123456' }), scope), ['rnc', 'second-rnc']);
});

test('proyecta la política de initial-config y bootstrap V3 y la reemplaza al cambiar de terminal', () => {
    let config = getInitialConfig('Supermercado' as any);
    const terminalId = config.terminals[0].id;
    const apply = (body: unknown, id = terminalId, selective = false) => {
        config = applyTerminalConfigSnapshot(config, {
            terminalId: id, incomingSnapshot: extractTerminalConfigSnapshot(body),
            customerDuplicatePolicyAuthoritative: !selective,
        }).config;
        return config.terminals.find(terminal => terminal.id === id)?.config.customer_duplicate_policy;
    };
    const legacy = { terminal_config: { terminal_id: terminalId, config: { customer_duplicate_policy: { phone: true } } } };
    assert.deepEqual(apply(legacy), { ...defaults, phone: true });
    const v3 = { bootstrapProtocol: 'v3', terminal_config: { terminal_id: terminalId, config: {
        customer_duplicate_policy: { rnc: false, cedula: 'false' },
    } } };
    assert.deepEqual(apply(v3), { ...defaults, rnc: false });
    assert.deepEqual(apply({ terminal_config: { terminal_id: terminalId } }, terminalId, true), { ...defaults, rnc: false });
    const other = { terminal_config: { terminal_id: 'second', config: {} } };
    assert.deepEqual(apply(other, 'second'), defaults);
    assert.deepEqual(apply({ terminal_config: { terminal_id: 'rebound', config: {}, resolved: {
        identity: { terminal_id: 'rebound' },
    } } }, terminalId), defaults);
});

test('IndexedDB serializa dos altas y conserva cursor, ficha y outbox ante un conflicto de edición', async () => {
    const adapter = new IndexedDBAdapter();
    await adapter.connect();
    try {
        const terminal = 'terminal';
        await adapter.upsertMasterNumberRanges([{
            id: 'range-customer-idb', entityType: 'CUSTOMER', prefix: 'CLI', startNumber: 1, endNumber: 10,
            nextNumber: 1, lastIssuedNumber: null, lastReportedNumber: null, progressPending: false, padding: 3, status: 'ACTIVE',
            updatedAt: '2026-12-02T12:00:00Z', terminalId: terminal,
        }]);
        const add = (id: string, taxId: string) => adapter.commitNumberedMasterCreation({
            entityType: 'CUSTOMER', collectionName: 'customers', document: customer(id, { taxId }),
            sourceTerminalId: terminal, customerDuplicateScope: scope,
        });
        const results = await Promise.allSettled([add('c1', '101123456'), add('c2', '1-01-12345-6')]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        const failure = results.find(result => result.status === 'rejected');
        assert.ok(failure?.reason instanceof CustomerDuplicateError);
        assert.equal((await adapter.getMasterNumberRanges())[0].nextNumber, 2);
        const [existing] = await adapter.getCollection<Customer>('customers');
        const other = (await add('other', '00112345678')).document as Customer;
        const now = '2026-12-02T12:00:00Z';
        const change = (updated: Customer) => adapter.commitCustomerEdit({ customer: updated, scope, mutation: {
            id: 'edit', customerId: updated.id, customer: updated, terminalId: terminal, operation: 'UPSERT',
            createdAt: now, updatedAt: now, syncStatus: 'PENDING',
        } });
        await assert.rejects(change({ ...other, taxId: existing.taxId }), CustomerDuplicateError);
        assert.equal(await adapter.getDocument('customerMutations', 'edit'), null);
        assert.equal((await adapter.getDocument<Customer>('customers', other.id))?.taxId, other.taxId);
        await change({ ...other, taxId: '001-1234567-8' });
        assert.ok(await adapter.getDocument('customerMutations', 'edit'));
    } finally {
        await adapter.disconnect();
    }
});
