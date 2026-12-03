import type { BusinessConfig, PaymentIntegrationDefinition, Transaction, ZReport } from '../../types';
import { printGatewayReceipt } from '../../utils/printer';
import { IngenicoAzulWebApiError, ingenicoAzulWebApiService } from './IngenicoAzulWebApiService';

export function pendingIngenicoSettlement(integrationId: string, name: string): NonNullable<ZReport['ingenicoSettlements']>[number] {
    return {
        integrationId, name, status: 'UNKNOWN',
        message: 'Verifica el lote en AZUL antes de reenviar el cierre.',
    };
}

export function ingenicoIntegrationsForClose(config: BusinessConfig, transactions: Transaction[]) {
    const integrationIds = new Set([
        ...(config.paymentMethods || []).filter(method => method.isEnabled && method.type === 'CARD'
            && (method.integrationMode === 'INTEGRATED' || method.integration === 'INGENICO_AZUL_WEBAPI'))
            .map(method => method.integrationId),
        ...transactions.flatMap(transaction => (transaction.payments || []).map(payment => payment.gatewayIntegrationId)),
    ]);
    const endpoints = new Set<string>();
    return (config.integrations || []).filter(integration => {
        if (!integration.isEnabled || integration.provider !== 'INGENICO_AZUL_WEBAPI' || !integrationIds.has(integration.id)) return false;
        const endpoint = (integration.baseUrl || 'http://localhost:9000').trim()
            .replace('://localhost', '://127.0.0.1').replace(/\/+$/, '').toLowerCase();
        if (endpoints.has(endpoint)) return false;
        endpoints.add(endpoint);
        return true;
    });
}

export async function closeIngenicoBatch(integration: PaymentIntegrationDefinition): Promise<NonNullable<ZReport['ingenicoSettlements']>[number]> {
    const identity = { integrationId: integration.id, name: integration.name };
    try {
        const result = await ingenicoAzulWebApiService.closeTotals({
            ...integration,
            timeoutMs: Math.min(integration.timeoutMs || 10000, 10000),
        });
        const batchNumber = result.batchNumber || result.responseFields.BTC;
        const terminalId = result.terminalId || integration.terminalId;
        const voucherText = result.receiptMerchant || result.receiptClient || [
            terminalId && `Terminal ${terminalId}`,
            batchNumber && `Lote ${batchNumber}`,
            result.responseMessage,
        ].filter(Boolean).join('\n');
        return { ...identity, status: 'CLOSED', batchNumber, terminalId, voucherText };
    } catch (error) {
        const rejected = error instanceof IngenicoAzulWebApiError && Boolean(error.normalized?.responseCode);
        return {
            ...identity,
            status: rejected ? 'REJECTED' : 'UNKNOWN',
            message: error instanceof Error ? error.message : 'Sin respuesta de AZUL.',
        };
    }
}

export function printIngenicoSettlement(config: BusinessConfig, report: ZReport, settlement: NonNullable<ZReport['ingenicoSettlements']>[number]) {
    if (settlement.status !== 'CLOSED' || !settlement.voucherText) return Promise.resolve(false);
    return printGatewayReceipt(config, {
        providerLabel: 'AZUL Ingenico',
        copyLabel: `Cierre de lote · Z ${report.sequenceNumber}`,
        voucherText: settlement.voucherText,
        referenceId: `${report.id}-ingenico-${settlement.integrationId}`,
        terminalId: report.terminalId,
    });
}
