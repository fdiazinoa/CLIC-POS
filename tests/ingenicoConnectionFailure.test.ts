import assert from 'node:assert/strict';
import test from 'node:test';
import type { PaymentIntegrationDefinition } from '../types';
import { IngenicoAzulWebApiError, ingenicoAzulWebApiService } from '../services/payments/IngenicoAzulWebApiService';

const integration = {
    id: 'ingenico', name: 'AZUL', provider: 'INGENICO_AZUL_WEBAPI', isEnabled: true,
    baseUrl: 'http://127.0.0.1:9001', timeoutMs: 1000,
} as PaymentIntegrationDefinition;

test('Ingenico clasifica únicamente el fallo previo al envío como cobro no enviado', async t => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { value: { setTimeout, clearTimeout }, configurable: true });
    t.after(() => {
        if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
        else Reflect.deleteProperty(globalThis, 'window');
    });
    const reply = {
        TransactionOverallStatus: '01',
        HostResponse: "[Errno 113] Connect call failed ('10.0.0.175', 2024)",
        TerminalResponse: '',
    };
    const request = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(reply), { status: 500 }));
    await assert.rejects(ingenicoAzulWebApiService.sale(integration, { amount: 128 }), error =>
        error instanceof IngenicoAzulWebApiError && error.normalized?.approved === false
        && error.normalized.responseCode === 'DEVICE_CONNECT_FAILED');

    for (const body of [
        { ...reply, HostResponse: 'Connection reset after sending sale' },
        { ...reply, HostResponse: 'Timeout while reading terminal response' },
        { ...reply, TerminalResponse: 'APPROVED' },
        { ...reply, HostAuthorizationCode: '123456' },
        {},
    ]) {
        request.mock.mockImplementationOnce(async () => new Response(JSON.stringify(body), { status: 500 }));
        await assert.rejects(ingenicoAzulWebApiService.sale(integration, { amount: 128 }), error =>
            error instanceof Error && !(error instanceof IngenicoAzulWebApiError) && /HTTP 500/.test(error.message));
    }
    await assert.rejects(ingenicoAzulWebApiService.closeTotals(integration), error =>
        error instanceof Error && !(error instanceof IngenicoAzulWebApiError) && /HTTP 500/.test(error.message));
});
