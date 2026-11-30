import type { Transaction } from '../../types';
import { assertFiscalWorkflowCheckoutReplay } from './FiscalWorkflowCheckoutReplay';
import { fiscalWorkflowScopeKey, type FiscalWorkflowCheckoutV2, type FiscalWorkflowScope } from './FiscalWorkflowV2Types';

type LocalCheckoutReader = (scope: FiscalWorkflowScope, checkoutId: string) => Promise<FiscalWorkflowCheckoutV2 | null>;

type OrdinaryOfflineAttempt = {
 checkout: FiscalWorkflowCheckoutV2;
 scope: FiscalWorkflowScope;
 cartIdentity: string;
};

async function readMatchingAttempt({ checkout, scope, cartIdentity }: OrdinaryOfflineAttempt, read: LocalCheckoutReader) {
 if (!checkout.allocation || !['E31', 'E32'].includes(checkout.allocation.ncfType) || checkout.permit
  || checkout.fiscalSaleContext || checkout.scopeKey !== fiscalWorkflowScopeKey(scope) || checkout.cartIdentity !== cartIdentity) return null;
 const durable = await read(scope, checkout.checkoutId);
 if (!durable || durable.checkoutId !== checkout.checkoutId || durable.transactionId !== checkout.transactionId
  || durable.operationId !== checkout.operationId || durable.scopeKey !== checkout.scopeKey || durable.cartIdentity !== checkout.cartIdentity
  || durable.fiscalSaleContext || durable.permit || JSON.stringify(durable.allocation) !== JSON.stringify(checkout.allocation)
  || JSON.stringify(durable.allocationIssuance) !== JSON.stringify(checkout.allocationIssuance)) return null;
 return durable;
}

export async function retirePreparedOrdinaryFiscalAttempt(attempt: OrdinaryOfflineAttempt, read: LocalCheckoutReader,
 retire: (checkout: FiscalWorkflowCheckoutV2) => Promise<void>): Promise<boolean> {
 const { checkout } = attempt;
 if (checkout.phase !== 'PREPARED' || checkout.paymentIds.length) return false;
 const durable = await readMatchingAttempt(attempt, read);
 if (durable?.phase !== 'PREPARED' || JSON.stringify(durable) !== JSON.stringify(checkout)) return false;
 // The native writer rechecks this exact snapshot and related effects before releasing the number.
 await retire(durable);
 return true;
}

export async function recoverCommittedOrdinaryFiscalAttempt(attempt: OrdinaryOfflineAttempt, paymentIds: string[], read: LocalCheckoutReader,
 readReceipt: (transactionId: string) => Promise<Transaction | null>): Promise<{ checkout: FiscalWorkflowCheckoutV2; transaction: Transaction } | null> {
 if (!paymentIds.length) return null;
 const checkout = await readMatchingAttempt(attempt, read);
 if (!checkout || !['COMMITTED', 'ACKNOWLEDGED'].includes(checkout.phase)
  || JSON.stringify([...checkout.paymentIds].sort()) !== JSON.stringify([...attempt.checkout.paymentIds].sort())) return null;
 const transaction = await readReceipt(checkout.transactionId);
 if (!transaction || transaction.documentType !== 'TICKET') return null;
 assertFiscalWorkflowCheckoutReplay(checkout, transaction, attempt.cartIdentity, attempt.scope, paymentIds);
 return { checkout, transaction };
}
