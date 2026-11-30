import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, Script } from 'node:vm';
import ts from 'typescript';
import type { PaymentEntry, Transaction } from '../types';
import type { FiscalWorkflowCheckoutV2 } from '../services/fiscal/FiscalWorkflowV2Types';
import { offlineManualCashEvidence, recoverableOfflineCash } from '../services/fiscal/OfflineManualCashPayment';
import { sameRetainedManualCash } from '../services/db/OfflineFiscalAllocationRetirementStore';
import { freezeNewV3PaymentTimestamps } from '../services/sync/NewV3PaymentTimestamps';
import { normalizeTransactionForSync } from '../services/sync/sourceIdentity';
import { buildPaymentSettlementSummary, buildTransactionSettlementFields } from '../utils/paymentSettlement';

const enteredCash: PaymentEntry = {
  id: '81d7b6a1-64da-46f8-a865-12601c102bb1:payment:0', method: 'CASH', methodId: 'cash',
  amount: 150, currencyCode: 'DOP', amountOriginal: 150, exchangeRate: 1, timestamp: '2026-11-29T15:00:00.000Z',
};
const tender = buildPaymentSettlementSummary([enteredCash], 100).payments[0];
const scope = 'the-local-full-scope';
const cart = '{"items":[{"cartId":"sale-line"}],"customerId":null,"fiscalType":"E32"}';
const checkout = {
  scopeKey: scope, cartIdentity: cart, phase: 'EFFECT_POSSIBLE', permit: null,
  allocation: { ncfType: 'E32', ncf: 'E320000000551' }, paymentIds: [tender.id], manualCashPayment: tender,
} as FiscalWorkflowCheckoutV2;

test('only exact durable ordinary DOP cash is offered to the original cart and keeps its change', () => {
  const recovered = recoverableOfflineCash(JSON.parse(JSON.stringify(checkout)), scope, cart);
  assert.equal(recovered?.id, tender.id);
  assert.equal(recovered?.timestamp, tender.timestamp);
  assert.equal(recovered?.amountApplied, 100);
  assert.equal(recovered?.changeAmount, 50);
  assert.equal(checkout.allocation?.ncf, 'E320000000551');
  assert.equal(recoverableOfflineCash(checkout, 'other-scope', cart), null);
  assert.equal(recoverableOfflineCash(checkout, scope, 'other-cart'), null);
  assert.equal(recoverableOfflineCash({ ...checkout, manualCashPayment: undefined }, scope, cart), null);
  assert.equal(recoverableOfflineCash({ ...checkout, phase: 'PREPARED' }, scope, cart), null);
  assert.equal(recoverableOfflineCash({ ...checkout, paymentIds: ['other'] }, scope, cart), null);
  assert.equal(recoverableOfflineCash({ ...checkout, paymentIds: [tender.id, 'extra'] }, scope, cart), null);
  assert.equal(offlineManualCashEvidence({ ...tender, paymentIntentId: 'integrated' }, 'DOP'), undefined);
  assert.equal(offlineManualCashEvidence({ ...tender, gatewayStatus: 'APPROVED' }, 'DOP'), undefined);
  assert.equal(offlineManualCashEvidence({ ...tender, currencyCode: 'USD' }, 'DOP'), undefined);
  assert.equal(offlineManualCashEvidence({ ...tender, timestamp: 'invalid' }, 'DOP'), undefined);
});

test('normalized POS cash survives the native sale guard with its original ID, amount, change and time', () => {
  for (const total of [165.20, 115.20]) {
    const entered = { ...enteredCash, amount: 165.20, amountOriginal: 165.20, timestamp: new Date(enteredCash.timestamp) };
    const persistedTender = JSON.parse(JSON.stringify(buildPaymentSettlementSummary([entered], total, 'DOP').payments[0]));
    const draft = { id: 'local-sale', documentType: 'TICKET', items: [], total,
      ...buildTransactionSettlementFields([entered], total, 'DOP') } as Transaction;
    const canonical = freezeNewV3PaymentTimestamps(normalizeTransactionForSync(draft), draft.payments).payments[0];
    assert.equal(Object.hasOwn(canonical, 'gatewayProvider'), true);
    assert.equal(canonical.gatewayProvider, undefined);
    assert.equal(canonical.id, persistedTender.id);
    assert.equal(canonical.amountApplied, total);
    assert.equal(canonical.changeAmount, Math.round((165.20 - total) * 100) / 100);
    assert.equal(canonical.timestamp, persistedTender.timestamp);
    assert.equal(sameRetainedManualCash(persistedTender, canonical), true);
    assert.equal(sameRetainedManualCash(persistedTender, { ...canonical, gatewayStatus: 'APPROVED' }), false);
    assert.equal(sameRetainedManualCash(persistedTender, { ...canonical, gatewayProcessedAmount: 0 }), false);
    assert.equal(sameRetainedManualCash(persistedTender, { ...canonical, gatewayReference: '' }), false);
    assert.equal(sameRetainedManualCash(persistedTender, { ...canonical, amountApplied: total - 1 }), false);
  }
});

function actualModal(options: { retained?: boolean; cashReceived?: boolean; invalidSettlement?: boolean; recoverReceipt?: boolean }) {
  const source = readFileSync(new URL('../components/PaymentModal.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('   const handleFinalize =');
  const end = source.indexOf('\n   const resumeFinalizeRef', start);
  const events: string[] = [];
  const effects: unknown[] = [];
  const items = [{ v3SaleAuthority: {}, price: 100 }];
  const noop = () => {};
  const transaction = { id: 'preserved', ncf: checkout.allocation?.ncf, payments: [tender] };
  const context = createContext({
    Error, console: { error: noop }, recordCheckoutDiagnostic: noop, items, total: 100,
    payments: options.retained ? [tender] : [], finalizationMountedRef: { current: true },
    finalizationSubmissionRef: { current: false }, finalizationProgressRef: { current: null },
    finalizationContextRef: { current: { items } }, yieldInteractionPaint: async () => {},
    isFinalizing: false, isProcessingGateway: false, isSuccessScreen: false, canFinalize: true,
    canFinalizeWithTypedAmount: !options.retained, paymentOperationId: undefined,
    retainedOfflineCash: options.retained ? tender : null, isCreditActionBlocked: false,
    beginPosInteraction: () => ({ stages: {} }), expectInteractionRender: noop, setFinalizeError: noop,
    setSuccessNotice: noop, setIsFinalizing: noop, markInteractionStateUpdate: noop, setGatewayProgress: noop,
    markInteractionStage: noop, activePaymentMethod: { type: 'CASH' }, activeIsCxCCredit: false,
    isOnline: false, isMaster: true, buildPaymentEntry: () => { events.push('typed cash'); return enteredCash; },
    typedAmountInSelectedCurrency: 150, sumCreditPaymentsBase: () => 0,
    clicConfirm: async () => { events.push('cash decision'); return options.cashReceived; },
    baseCurrency: { code: 'DOP' }, isRefund: false, config: {}, configuredFiscalBaseCurrency: () => 'DOP',
    effectiveTotalToPay: 100, voluntaryTip: 0, recoverCommittedReceipt: async () => {
      events.push('receipt lookup'); return options.recoverReceipt ? transaction : null;
    },
    assertDopFiscalSettlement: () => {
      events.push('validate settlement');
      if (options.invalidSettlement) throw Error('INVALID_SETTLEMENT');
    },
    beforePaymentEffects: async (_paymentIds: string[], _methods: string[], _tip: number, validate: Function) => {
      const valid = await validate(options.retained ? [tender] : undefined, options.retained);
      if (!valid) return null;
      events.push('reserve');
      return Object.assign(noop, {
        futureCheckout: { checkoutId: 'original' }, recoveryPayments: options.retained ? [tender] : undefined,
        recordPaymentEffect: async (id: string, evidence: unknown) => { effects.push([id, evidence]); events.push('local payment effect'); },
      });
    },
    buildPaymentSettlementSummary, offlineManualCashEvidence, setPayments: noop,
    measureInteractionStage: (_trace: unknown, _start: string, _end: string, effect: Function) => effect(),
    authorizePendingGatewayPayments: async (payments: PaymentEntry[]) => { events.push('usual payment preparation'); return payments; },
    window: { setTimeout: () => 1, clearTimeout: noop }, workflowPaymentFenceRef: { current: null },
    setCompletedTransaction: noop, setIsSuccessScreen: noop, configPrint: undefined, customer: undefined,
    isInstallmentPayment: false, isCardOutcomeUnknownError: () => false, describeFiscalCheckoutFailure: () => undefined,
    onConfirm: async (payments: PaymentEntry[]) => { assert.equal(payments[0].id, tender.id); events.push('commit'); return transaction; },
  });
  new Script(ts.transpileModule(`${source.slice(start, end)}\nglobalThis.finalize=handleFinalize;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText).runInContext(context);
  return { finalize: context.finalize as () => Promise<void>, events, effects };
}

test('real modal reads the durable receipt first and validates the entered tender before reserving', async () => {
  const recovered = actualModal({ recoverReceipt: true });
  await recovered.finalize();
  assert.deepEqual(recovered.events, ['receipt lookup']);
  const invalid = actualModal({ invalidSettlement: true });
  await invalid.finalize();
  assert.deepEqual(invalid.events, ['receipt lookup', 'typed cash', 'validate settlement']);
  assert.deepEqual(invalid.effects, []);
  const fresh = actualModal({});
  await fresh.finalize();
  assert.deepEqual(fresh.events, ['receipt lookup', 'typed cash', 'validate settlement', 'reserve', 'usual payment preparation', 'local payment effect', 'commit']);
  assert.equal(JSON.stringify(fresh.effects), JSON.stringify([[tender.id, { manualCashDop: true, payment: tender }]]));
});

test('real modal asks if cash was received and commits only the original normalized payment', async () => {
  const blocked = actualModal({ retained: true, cashReceived: false });
  await blocked.finalize();
  assert.deepEqual(blocked.events, ['receipt lookup', 'cash decision']);
  assert.deepEqual(blocked.effects, []);
  const recovery = actualModal({ retained: true, cashReceived: true });
  await Promise.all([recovery.finalize(), recovery.finalize()]);
  assert.deepEqual(recovery.events, ['receipt lookup', 'cash decision', 'validate settlement', 'reserve', 'local payment effect', 'commit']);
  assert.equal(JSON.stringify(recovery.effects), JSON.stringify([[tender.id, { manualCashDop: true, payment: tender }]]));
});
