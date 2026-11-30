import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { returnOperatorMessage, returnPreparationTimingMessage } from '../services/fiscal/FiscalReturnV1';
import { describeV3Error } from '../utils/v3ErrorMessages';

test('la NC parcial de una línea sin impuesto no expone el código técnico', () => {
  const message = returnOperatorMessage(new Error('FISCAL_RETURN_LINE_TAX_ATTRIBUTION_REQUIRED'));
  assert.doesNotMatch(message, /FISCAL_/);
  assert.match(message, /nota de crédito/i);
  assert.match(message, /Reintenta/i);
});

test('los mensajes de devolución no filtran códigos internos al cajero', () => {
  for (const code of ['FISCAL_RETURN_CUSTOMER_REQUIRED','FISCAL_RETURN_PAYMENT_ATTRIBUTION','FISCAL_RETURN_RECOVERY_REQUIRED','FISCAL_RETURN_REQUEST_TIMEOUT']) {
    const message = returnOperatorMessage(new Error(code));
    assert.doesNotMatch(message, /FISCAL_/, code);
    assert.ok(message.length > 20, code);
  }
});

test('cliente final explica la regla real, no un problema de conexión', () => {
  const message = returnOperatorMessage(new Error('FISCAL_RETURN_CONSUMER_FINAL_FULL_CASH_REQUIRED'));
  assert.doesNotMatch(message, /FISCAL_/);
  assert.doesNotMatch(message, /Conecta la caja/i);
  assert.match(message, /cliente final/i);
  assert.match(message, /completa/i);
});
test('un timeout sí habla de la conexión y no filtra el código', () => {
  const message = returnOperatorMessage(new Error('FISCAL_RETURN_REQUEST_TIMEOUT'));
  assert.doesNotMatch(message, /FISCAL_/);
  assert.match(message, /mismo intento/i);
  assert.equal(returnOperatorMessage(new DOMException('aborted', 'AbortError')), message);
});

test('el POS muestra una sola instrucción para el reloj atrasado y distingue un vencimiento real', () => {
  const source = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const diagnostic = source.indexOf("console.warn('[RETURN/E34]'");
  const start = source.lastIndexOf('const message =', diagnostic);
  const end = source.indexOf('\n      }', diagnostic);
  const forwardError = new Function('error', 'console', 'originalTx', 'recordCheckoutDiagnostic', 'returnOperatorMessage', 'returnPreparationTimingMessage',
    ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText);
  const outerStart = source.indexOf("console.warn('[RETURN/OUTER]'");
  const outerEnd = source.indexOf('\n              }', outerStart);
  const showHistoryError = new Function('refundError', 'console', 'options', 'alert', 'describeV3Error', 'returnPreparationTimingMessage',
    source.slice(outerStart, outerEnd));
  const record: string[] = [];
  const timingMessages = {
    FISCAL_RETURN_POS_CLOCK_BEHIND: 'El reloj de esta caja está atrasado. Ajusta la fecha y la hora y vuelve a intentar la misma nota de crédito.',
    FISCAL_RETURN_PREPARATION_EXPIRED: 'La preparación de esta nota de crédito venció. Pide a un supervisor que revise el intento antes de continuar.',
  };
  const alerts: string[] = [];
  const consoleSink = { warn() {}, error() {} };
  const show = (code: string, settlementMode?: string) => {
    try {
      forwardError(Error(code), consoleSink, {}, (_event: string, entry: { reason: string }) => record.push(entry.reason), returnOperatorMessage, returnPreparationTimingMessage);
    } catch (error) {
      showHistoryError(error, consoleSink, { settlementMode }, (message: string) => alerts.push(message), describeV3Error, returnPreparationTimingMessage);
    }
  };
  for (const [code, message] of Object.entries(timingMessages)) {
    assert.throws(() => show(code), error => describeV3Error(error) === message);
  }
  assert.deepEqual(alerts, []);
  const dependencyFailure = 'FISCAL_RETURN_UNAVAILABLE';
  const originalGenericDetail = `${returnOperatorMessage(Error(dependencyFailure))} [${dependencyFailure}]`;
  assert.throws(() => show(dependencyFailure), error => describeV3Error(error) === originalGenericDetail);
  assert.deepEqual(alerts, [`Error procesando devolución: ${originalGenericDetail} [${originalGenericDetail}]`]);
  const clockCode = 'FISCAL_RETURN_POS_CLOCK_BEHIND';
  assert.throws(() => show(clockCode, 'CARD_REFUND'), error => describeV3Error(error) === timingMessages[clockCode]);
  assert.equal(alerts[1], timingMessages[clockCode]);
  assert.deepEqual(record, [...Object.keys(timingMessages), dependencyFailure, clockCode]);
});
