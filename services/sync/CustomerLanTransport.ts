import type { CustomerMutation } from './CustomerSyncQueue';
import type { Customer } from '../../types';
import { resolveValidatedOperationalApiUrl } from '../../utils/masterOperationalApi';
import { CustomerDuplicateError, type CustomerDuplicatePolicy } from './customerDuplicatePolicy';
import { CUSTOMER_IDENTITY_CONFLICT } from './customerIdentityContract';
import {
    dispatchLegacyLanMutation,
    persistLegacyLanMutationCompletion,
    validateLegacySuccessResponse,
} from './LegacyLanMutationTransport';

export interface CustomerLanContext {
    terminalId: string;
    deviceId: string;
    policy: CustomerDuplicatePolicy;
    editing: boolean;
}

export async function writeLanCustomer(
    phase: 'reserve' | 'commit',
    customer: Customer,
    context: CustomerLanContext,
    mutation?: CustomerMutation,
) {
    const endpoint = await resolveValidatedOperationalApiUrl(phase === 'reserve'
        ? '/api/customers/reservations' : '/api/customers/mutations');
    const result = await dispatchLegacyLanMutation<any>({
        url: endpoint,
        idempotentReplaySafe: true,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Id': context.deviceId },
        body: JSON.stringify({
            customer, mutation: mutation && {
                id: mutation.id, customerId: mutation.customerId, terminalId: mutation.terminalId,
                createdAt: mutation.createdAt, updatedAt: mutation.updatedAt,
            }, editing: context.editing, terminalId: context.terminalId,
            customer_duplicate_policy: context.policy,
        }),
        timeoutMs: 5000,
        operation: 'CUSTOMER_UPSERT',
        safePreSideEffectStatuses: [409],
        validateResponse: data => {
            validateLegacySuccessResponse(data);
            if (phase === 'reserve' ? data.reserved !== true
                : !mutation || data.mutationId !== mutation.id || data.customer?.id !== customer.id || !Array.isArray(data.customers)) {
                throw new Error('CUSTOMERS_ACK_REQUIRED');
            }
        },
    });
    const reference = `CustomerLanTransport:${phase}:${customer.id}`;
    if (result.response.status === 409) {
        await result.completeAfterDurableCommit(reference, () =>
            persistLegacyLanMutationCompletion(result.correlationId, reference, 409));
        if (result.data?.code === 'CUSTOMER_DUPLICATE') {
            const ids = Array.isArray(result.data.customerIds)
                ? result.data.customerIds.filter((id: unknown): id is string => typeof id === 'string') : [];
            throw Object.assign(new CustomerDuplicateError(ids), { code: CUSTOMER_IDENTITY_CONFLICT });
        }
        // Another in-flight reservation is temporary. Scope mismatch requires operator review.
        if (['CUSTOMER_SCOPE_MISMATCH', 'CUSTOMER_MUTATION_MISMATCH'].includes(result.data?.code)) {
            throw new Error(`409 ${result.data.code}`);
        }
        throw new Error('La ficha está siendo validada en la Caja Master. Intente nuevamente.');
    }
    if (!result.response.ok) throw new Error(`Master respondió HTTP ${result.response.status}`);
    if (phase === 'reserve') {
        await result.completeAfterDurableCommit(reference, () =>
            persistLegacyLanMutationCompletion(result.correlationId, reference, result.response.status));
        return;
    }
    return { completeCustomerLan: () => result.completeAfterDurableCommit(reference, () =>
        persistLegacyLanMutationCompletion(result.correlationId, reference, result.response.status)) };
}
