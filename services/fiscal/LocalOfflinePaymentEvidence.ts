import type { PaymentEntry } from '../../types';
import { paymentEntryIsCxCCredit } from '../../utils/creditRules';
import { recoverableOfflineCash } from './OfflineManualCashPayment';
import type { FiscalWorkflowCheckoutV2 } from './FiscalWorkflowV2Types';

const localMethods = new Set<PaymentEntry['method']>(['CASH', 'CARD', 'QR', 'OTHER']);
const externalField = /^(gateway|paymentIntent|payment_intent|integration|reference|transactionReference|authorizationCode|authCode|provider)/i;
const paymentId = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:payment:)\d{1,3}$/i;
const currencyCode = /^[A-Z]{3}$/;

export function isOrdinaryLocalTender(payment: PaymentEntry): boolean {
   if (!payment || !localMethods.has(payment.method) || paymentEntryIsCxCCredit(payment) || payment.creditOverrideApproved
       || payment.payment_method !== undefined && payment.payment_method !== payment.method
       || Object.entries(payment).some(([key, value]) => value !== undefined && value !== null && externalField.test(key))) return false;
   const currency = payment.currencyCode ?? payment.currency_code ?? 'DOP';
   const rate = payment.exchangeRate ?? payment.exchange_rate ?? 1;
   const applied = payment.amountApplied ?? payment.appliedAmount ?? payment.applied_amount ?? payment.amount;
   const change = payment.changeAmount ?? payment.change_amount ?? 0;
   const changeCurrency = payment.changeCurrencyCode ?? payment.change_currency_code;
   return Boolean(paymentId.test(payment.id)
      && (typeof payment.timestamp === 'string' || payment.timestamp instanceof Date)
      && Number.isFinite(new Date(payment.timestamp).getTime())
      && (payment.methodId === undefined || typeof payment.methodId === 'string' && payment.methodId.trim() === payment.methodId && payment.methodId.length <= 160)
      && [payment.methodLabel, payment.methodIcon].every(value => value === undefined || typeof value === 'string' && value.length <= 160)
      && currencyCode.test(currency) && (payment.currency_code === undefined || payment.currency_code === currency)
      && (changeCurrency === undefined || currencyCode.test(changeCurrency))
      && (payment.change_currency_code === undefined || payment.change_currency_code === changeCurrency)
      && Number.isFinite(rate) && rate > 0 && (payment.exchange_rate === undefined || payment.exchange_rate === rate)
      && Number.isFinite(payment.amount) && payment.amount > 0
      && (payment.amountOriginal === undefined || Number.isFinite(payment.amountOriginal) && payment.amountOriginal > 0)
      && Number.isFinite(applied) && applied >= 0
      && [payment.appliedAmount, payment.applied_amount].every(value => value === undefined || value === applied)
      && Number.isFinite(change) && change >= 0 && (payment.change_amount === undefined || payment.change_amount === change));
}

/** Preserve only local settlement terms. Recover the original payment identities and never infer them from markers. */
export function localTenderSnapshot(payments: readonly PaymentEntry[]): PaymentEntry[] | null {
   if (!Array.isArray(payments) || !payments.length || payments.length > 20
       || !payments.every(isOrdinaryLocalTender) || new Set(payments.map(payment => payment.id.toLowerCase())).size !== payments.length
       || new Set(payments.map(payment => paymentId.exec(payment.id)![1].toLowerCase())).size !== 1) return null;
   return payments.map(payment => ({
      id: payment.id,
      method: payment.method,
      methodId: payment.methodId,
      methodLabel: payment.methodLabel?.trim() || undefined,
      methodIcon: payment.methodIcon?.trim() || undefined,
      amount: payment.amount,
      timestamp: new Date(payment.timestamp).toISOString(),
      currencyCode: payment.currencyCode ?? payment.currency_code ?? 'DOP',
      exchangeRate: payment.exchangeRate ?? payment.exchange_rate ?? 1,
      amountOriginal: payment.amountOriginal ?? payment.amount,
      amountApplied: payment.amountApplied ?? payment.appliedAmount ?? payment.applied_amount ?? payment.amount,
      changeAmount: payment.changeAmount ?? payment.change_amount ?? 0,
      changeCurrencyCode: payment.changeCurrencyCode ?? payment.change_currency_code,
   }));
}

export function sameLocalTenderSnapshot(expected: readonly PaymentEntry[], actual: readonly PaymentEntry[]): boolean {
   const first = localTenderSnapshot(expected);
   const second = localTenderSnapshot(actual);
   return Boolean(first && second && JSON.stringify(first) === JSON.stringify(second));
}

export function hasSameLocalCheckoutIdentity(expected: FiscalWorkflowCheckoutV2, actual: FiscalWorkflowCheckoutV2): boolean {
   return Boolean(expected.allocation && !expected.permit && !actual.permit
      && !expected.fiscalSaleContext && !actual.fiscalSaleContext
      && expected.checkoutId === actual.checkoutId && expected.operationId === actual.operationId
      && expected.transactionId === actual.transactionId && expected.scopeKey === actual.scopeKey
      && expected.cartIdentity === actual.cartIdentity && expected.offlineBindingHash === actual.offlineBindingHash
      && JSON.stringify(expected.allocation) === JSON.stringify(actual.allocation)
      && JSON.stringify(expected.allocationIssuance) === JSON.stringify(actual.allocationIssuance));
}

export function recoverableLocalTenders(
   checkout: FiscalWorkflowCheckoutV2 | null,
   scopeKey: string,
   cartIdentity: string,
): PaymentEntry[] | null {
   if (!checkout?.localConfirmedPayments && !checkout?.localTenderDraft) {
      const cash = recoverableOfflineCash(checkout, scopeKey, cartIdentity);
      return cash ? [cash] : null;
   }
   if (checkout.scopeKey !== scopeKey || checkout.cartIdentity !== cartIdentity
      || checkout.permit !== null || !checkout.allocation || checkout.fiscalSaleContext
      || !['E31', 'E32'].includes(checkout.allocation.ncfType)) return null;
   if (checkout.phase === 'PREPARED' && !checkout.paymentIds.length && !checkout.localConfirmedPayments && checkout.localTenderDraft) {
      return localTenderSnapshot(checkout.localTenderDraft);
   }
   if (checkout.phase !== 'EFFECT_POSSIBLE' || checkout.localTenderDraft || !checkout.localConfirmedPayments) return null;
   const snapshot = localTenderSnapshot(checkout.localConfirmedPayments);
   return snapshot?.length === checkout.paymentIds.length
      && snapshot.every((payment, index) => payment.id === checkout.paymentIds[index]) ? snapshot : null;
}
