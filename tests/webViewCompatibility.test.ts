import assert from 'node:assert/strict';
import test from 'node:test';
import { installWebViewCompatibility } from '../utils/webViewCompatibility';

const methods = [
    [String.prototype, 'replaceAll'],
    [Object, 'hasOwn'],
    [Array.prototype, 'at'],
    [globalThis, 'structuredClone'],
    [globalThis.crypto, 'randomUUID'],
] as const;

test('preserves the native implementations on a current WebView', async () => {
    const native = methods.map(([target, method]) => Reflect.get(target, method));

    await installWebViewCompatibility();

    assert.deepEqual(methods.map(([target, method]) => Reflect.get(target, method)), native);
});

test('installs the missing WebView 83 APIs before evaluating fiscal SQL', async (context) => {
    for (const [target, method] of methods) {
        const descriptor = Object.getOwnPropertyDescriptor(target, method);
        context.after(() => {
            if (descriptor) Object.defineProperty(target, method, descriptor);
            else Reflect.deleteProperty(target, method);
        });
        Object.defineProperty(target, method, {
            configurable: true,
            writable: true,
            value: undefined,
        });
    }

    await installWebViewCompatibility();

    const { OFFLINE_FISCAL_ABANDON_WRITER_SCHEMA } = await import('../services/db/FiscalWorkflowRetirementStore');
    assert.match(OFFLINE_FISCAL_ABANDON_WRITER_SCHEMA, /offline_abandoned_documents_insert_v2/);
    assert.match(OFFLINE_FISCAL_ABANDON_WRITER_SCHEMA, /pos_offline_fiscal_abandoned_v1/);
    assert.match(OFFLINE_FISCAL_ABANDON_WRITER_SCHEMA, /OFFLINE_FISCAL_ABANDONED/);
    assert.doesNotMatch(OFFLINE_FISCAL_ABANDON_WRITER_SCHEMA, /pos_fiscal_checkout_retirements_v1/);
    assert.equal('a.a'.replaceAll('.', '$&!'), 'a.!a');
    assert.equal(Object.hasOwn(Object.create({ inherited: true }), 'inherited'), false);
    assert.equal(Object.hasOwn(Object.create(null), 'toString'), false);
    assert.equal([1, 2].at(-1), 2);
    assert.equal([1, 2].at(2), undefined);
    assert.match(crypto.randomUUID(), /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);

    const original = { date: new Date(1234), optional: undefined, bytes: new Uint8Array([8, 3]), self: null };
    original.self = original;
    const copy = structuredClone(original);
    assert.notEqual(copy, original);
    assert.equal(copy.self, copy);
    assert.equal(copy.date.getTime(), 1234);
    assert.equal(Object.hasOwn(copy, 'optional'), true);
    assert.deepEqual(copy.bytes, original.bytes);
    assert.notEqual(copy.bytes.buffer, original.bytes.buffer);
    assert.throws(() => structuredClone({ callback() {} }), { name: 'DataCloneError' });
});
