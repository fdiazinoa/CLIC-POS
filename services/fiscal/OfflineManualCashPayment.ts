import type { PaymentEntry } from '../../types';
import type { FiscalWorkflowCheckoutV2, OfflineFiscalPaymentEvidence } from './FiscalWorkflowV2Types';

export function isRecoverableManualCash(payment: PaymentEntry | undefined, expectedId?: string): payment is PaymentEntry {
   return Boolean(payment && (!expectedId || payment.id === expectedId)
      && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:payment:0$/i.test(payment.id)
      && payment.method === 'CASH' && (payment.payment_method === undefined || payment.payment_method === 'CASH')
      && payment.currencyCode === 'DOP' && (payment.currency_code === undefined || payment.currency_code === 'DOP')
      && Number.isFinite(payment.amount) && payment.amount > 0 && payment.exchangeRate === 1
      && (payment.exchange_rate === undefined || payment.exchange_rate === 1)
      && Number.isFinite(new Date(payment.timestamp).getTime()) && !payment.creditOverrideApproved
      && !payment.paymentIntentId && !Object.entries(payment).some(([key, value]) => key.startsWith('gateway') && value !== undefined));
}

export function offlineManualCashEvidence(payment: PaymentEntry, baseCurrency: string): OfflineFiscalPaymentEvidence | undefined {
   return baseCurrency === 'DOP' && isRecoverableManualCash(payment) ? { manualCashDop: true, payment } : undefined;
}

export function recoverableOfflineCash(
   checkout: FiscalWorkflowCheckoutV2 | null,
   scopeKey: string,
   cartIdentity: string,
): PaymentEntry | null {
   const payment = checkout?.manualCashPayment;
   if (!checkout || !payment || checkout.phase !== 'EFFECT_POSSIBLE'
      || checkout.scopeKey !== scopeKey || checkout.cartIdentity !== cartIdentity
      || checkout.permit !== null || !checkout.allocation || checkout.fiscalSaleContext
      || !['E31', 'E32'].includes(checkout.allocation.ncfType)
      || checkout.paymentIds.length !== 1 || !isRecoverableManualCash(payment, checkout.paymentIds[0])) return null;
   return payment;
}

/** A checkout marker identifies an attempt. Only its native writer can decide if it has effects. */
export function offlineMarkerOnlyPaymentId(checkout: FiscalWorkflowCheckoutV2): string | undefined {
   if (checkout.phase !== 'EFFECT_POSSIBLE' || !checkout.allocation || checkout.permit !== null
      || checkout.manualCashPayment !== undefined || checkout.localConfirmedPayments !== undefined || checkout.fiscalSaleContext || !Array.isArray(checkout.paymentIds)
      || !['E31', 'E32'].includes(checkout.allocation.ncfType) || checkout.paymentIds.length !== 1) return undefined;
   const [id] = checkout.paymentIds;
   return typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}:payment:0$/.test(id) ? id : undefined;
}
