import assert from 'node:assert/strict';
import test from 'node:test';
import type { BusinessConfig, PaymentIntegrationDefinition } from '../types';
import { IngenicoAzulWebApiError, ingenicoAzulWebApiService } from '../services/payments/IngenicoAzulWebApiService';
import { closeIngenicoBatch, ingenicoIntegrationsForClose } from '../services/payments/ZReportIngenicoSettlement';

const ingenico = {
    id: 'azul-1', name: 'AZUL Ingenico', provider: 'INGENICO_AZUL_WEBAPI', isEnabled: true,
    baseUrl: 'http://127.0.0.1:9001', timeoutMs: 65000,
} as PaymentIntegrationDefinition;

test('el cierre selecciona el Ingenico asignado y evita duplicar el cierre del mismo endpoint', () => {
    const config = {
        integrations: [
            ingenico,
            { ...ingenico, id: 'duplicate', baseUrl: 'http://localhost:9001/' },
            { ...ingenico, id: 'other', baseUrl: 'http://10.0.0.10:9001' },
        ],
        paymentMethods: [ingenico.id, 'duplicate'].map(integrationId => ({
            isEnabled: true, type: 'CARD', integrationMode: 'INTEGRATED', integrationId,
        })),
    } as BusinessConfig;
    assert.deepEqual(ingenicoIntegrationsForClose(config, []).map(integration => integration.id), [ingenico.id]);
});

test('el lote devuelve una coletilla, un rechazo o un estado por verificar sin propagar errores al Z', async t => {
    const mock = t.mock.method(ingenicoAzulWebApiService, 'closeTotals', async (integration: PaymentIntegrationDefinition) => {
        assert.equal(integration.timeoutMs, 10000);
        return { approved: true, receiptMerchant: 'Cierre de lote', batchNumber: '007', terminalId: 'T1', responseFields: {} };
    });
    const closed = await closeIngenicoBatch(ingenico);
    assert.equal(closed.status, 'CLOSED');
    assert.equal(closed.batchNumber, '007');
    assert.equal(closed.voucherText, 'Cierre de lote');

    mock.mock.mockImplementationOnce(async () => {
        throw new IngenicoAzulWebApiError({
            action: 'CLOSE_TOTALS', message: 'Rechazado',
            normalized: { approved: false, responseCode: '05' } as any,
        });
    });
    assert.equal((await closeIngenicoBatch(ingenico)).status, 'REJECTED');

    mock.mock.mockImplementationOnce(async () => { throw new Error('Timeout'); });
    assert.equal((await closeIngenicoBatch(ingenico)).status, 'UNKNOWN');
});
