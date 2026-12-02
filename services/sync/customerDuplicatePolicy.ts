import type { Customer } from '../../types';

export interface CustomerDuplicatePolicy {
    rnc: boolean;
    cedula: boolean;
    phone: boolean;
}

export interface CustomerDuplicateScope {
    policy: CustomerDuplicatePolicy;
    companyId?: string;
    tenantId?: string;
}

export function normalizeCustomerDuplicatePolicy(value: unknown): CustomerDuplicatePolicy {
    const input = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
    return {
        rnc: typeof input.rnc === 'boolean' ? input.rnc : true,
        cedula: typeof input.cedula === 'boolean' ? input.cedula : true,
        phone: typeof input.phone === 'boolean' ? input.phone : false,
    };
}

export const customerFiscalKey = (value: unknown) =>
    typeof value === 'string' ? value.replace(/[^A-Za-z0-9]/g, '').toUpperCase() : '';
const phoneKey = (value: unknown) =>
    typeof value === 'string' ? value.replace(/[^0-9]/g, '') : '';

export function customerIsInScope(customer: Customer, scope: CustomerDuplicateScope): boolean {
    const companyId = customer.company_id || customer.companyId;
    const tenantId = customer.tenant_id || customer.tenantId;
    return (!companyId || companyId === scope.companyId) && (!tenantId || tenantId === scope.tenantId);
}

export function findCustomerDuplicates(
    customers: Customer[],
    customer: Customer,
    scope: CustomerDuplicateScope,
    editingId?: string,
): string[] {
    const document = customerFiscalKey(customer.taxId ?? customer.rnc_cedula ?? customer.tax_id);
    // Other fiscal documents keep the ERP's unconditional historical check.
    const checkDocument = document && (/^[0-9]{9}$/.test(document) ? scope.policy.rnc
        : /^[0-9]{11}$/.test(document) ? scope.policy.cedula : true);
    const phone = scope.policy.phone ? phoneKey(customer.phone) : '';
    if (!checkDocument && !phone) return [];
    const sourceId = editingId ? customer.source_customer_id || customer.sourceCustomerId || editingId : undefined;
    return [...new Set(customers.filter(candidate => {
        const candidateSourceId = candidate.source_customer_id || candidate.sourceCustomerId || candidate.id;
        return candidate.id && candidate.id !== editingId && candidateSourceId !== sourceId && !candidate.isTemporary
            && customerIsInScope(candidate, scope)
            && ((checkDocument && document === customerFiscalKey(candidate.taxId ?? candidate.rnc_cedula ?? candidate.tax_id))
                || (phone && phone === phoneKey(candidate.phone)));
    }).map(candidate => candidate.id))];
}

export class CustomerDuplicateError extends Error {
    constructor(readonly customerIds: string[]) {
        super(customerIds.length === 1
            ? 'Ya existe un cliente con ese documento o celular.'
            : 'El documento o celular coincide con varias fichas. Revise el conflicto antes de guardar.');
    }
}

export function assertCustomerUnique(
    customers: Customer[], customer: Customer, scope: CustomerDuplicateScope, editingId?: string,
): void {
    const matches = findCustomerDuplicates(customers, customer, scope, editingId);
    if (matches.length) throw new CustomerDuplicateError(matches);
}
