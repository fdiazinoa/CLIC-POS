import {recordCheckoutTrace} from '../audit/CheckoutTrace';

type Readiness = {reason: string; code?: string};
type RetryState = 'checking' | 'ready' | 'pending' | 'offline' | 'paused' | 'exhausted';
type Observer = (state: RetryState) => void;
type Ports = {
  check: (current: () => boolean, verifyOnly: boolean) => Promise<Readiness>;
  online: () => boolean;
  visible: () => boolean;
};
const delays = [1000, 2000, 4000, 8000, 16000, 60000, 120000];
const trace = (kind: 'OFFLINE_RESERVE_QUARANTINED' | 'OFFLINE_RESERVE_RECOVERED', detail: string) => {
  try { recordCheckoutTrace(kind, detail); } catch { /* best effort */ }
};
const transient = (code: string) =>
  /^(OFFLINE_FISCAL_(PREPARATION_TIMEOUT|CLOCK_INVALID|CLOCK_ROLLBACK|NETWORK_ERROR)|FISCAL_WORKFLOW_UNAVAILABLE|HTTP_(408|429|5\d\d)|NETWORK_ERROR|TIMEOUT|CLOCK_ROLLBACK|MISSING_AUTHORIZATION)$/.test(code);

/** One bounded retry queue shared by reserve degradation and the date warning. */
export function createFiscalReconciliation(ports: Ports) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: Promise<boolean> | undefined;
  let epoch = 0, attempt = 0;
  let pending = false, paused = false, lastCode = '';
  let networkFailureInFlight = false;
  let observer: Observer | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const invalidate = () => { epoch++; cancel(); flight = undefined; };
  const reset = () => {
    invalidate();
    pending = paused = false;
    lastCode = '';
    attempt = 0;
  };
  const success = () => {
    reset();
    observer?.('ready');
  };
  const schedule = () => {
    if (!pending || paused || timer !== undefined || !ports.visible()) return;
    if (!ports.online()) { observer?.('offline'); return; }
    if (attempt >= delays.length) { observer?.('exhausted'); return; }
    timer = setTimeout(() => { timer = undefined; void run('retry'); }, delays[attempt++]);
    observer?.('pending');
  };
  const degraded = (code: string) => {
    pending = true;
    if (flight && code === 'OFFLINE_FISCAL_NETWORK_ERROR') networkFailureInFlight = true;
    if (code !== lastCode) trace('OFFLINE_RESERVE_QUARANTINED', code);
    lastCode = code;
    if (!transient(code)) {
      paused = true;
      cancel();
      if (!flight) observer?.('paused');
    } else if (!flight && paused) observer?.('paused');
    else if (!flight) schedule();
  };
  function run(reason: string): Promise<boolean> {
    if (flight) return flight;
    if (!ports.visible()) return Promise.resolve(false);
    if (reason === 'manual') {
      pending = true;
      paused = false;
    }
    if (!pending || (paused && reason !== 'verify')) return Promise.resolve(false);
    cancel();
    if (reason !== 'verify') {
      if (reason !== 'retry') attempt = 0;
      if (!ports.online()) { observer?.('offline'); return Promise.resolve(false); }
    }
    networkFailureInFlight = false;
    const start = epoch;
    const current = () => start === epoch && ports.visible();
    observer?.('checking');
    flight = Promise.resolve().then(async () => {
      if (!current()) return false;
      let result: Readiness;
      try { result = await ports.check(current, reason === 'verify'); }
      catch (error) { result = {reason: error instanceof Error ? error.message : 'UNKNOWN'}; }
      if (!current()) return false;
      if (paused && reason !== 'verify') { flight = undefined; observer?.('paused'); return false; }
      if (result.reason === 'READY_V1' || result.reason === 'READY_ALLOCATION') {
        trace('OFFLINE_RESERVE_RECOVERED', reason + ': ' + result.reason);
        success();
        return true;
      }
      flight = undefined;
      const code = result.code || result.reason;
      degraded(code === 'OFFLINE_FISCAL_PREPARATION_FAILED' && networkFailureInFlight
        ? 'OFFLINE_FISCAL_NETWORK_ERROR' : code);
      return false;
    });
    return flight;
  }
  const sessionChanged = () => {
    if (!pending) return;
    invalidate();
    attempt = 0;
    paused = false;
    schedule();
  };
  const visibility = () => {
    if (ports.visible()) { if (paused) observer?.('paused'); else void run('visible'); }
    else { invalidate(); if (pending) observer?.('pending'); }
  };
  return {
    run, degraded, visibility, reset, sessionChanged,
    capture() {
      const start = epoch;
      return (code: string) => { if (start === epoch) degraded(code); };
    },
    subscribe(next: Observer) {
      observer = next;
      return () => { if (observer === next) { observer = undefined; reset(); } };
    },
  };
}

const reconciliation = createFiscalReconciliation({
  visible: () => typeof document === 'undefined' || !document.hidden,
  online: () => typeof navigator === 'undefined' || navigator.onLine !== false,
  check: async (current, verifyOnly) => {
    const {fiscalWorkflowV2Client: client} = await import('./FiscalWorkflowV2Client');
    if (!current()) return {reason: 'CANCELLED'};
    if (!verifyOnly) await client.prepareOfflineAuthority().catch(() => undefined);
    if (!current()) return {reason: 'CANCELLED'};
    return client.offlineReadiness();
  },
});
let attached = false;
function attach() {
  if (attached || typeof window === 'undefined') return;
  attached = true;
  window.addEventListener('terminalSessionRenewed', reconciliation.sessionChanged);
  window.addEventListener('online', () => void reconciliation.run('online'));
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', reconciliation.visibility);
}
export function captureReserveFailure() {
  const notify = reconciliation.capture();
  return (code: string) => {
    if (typeof window === 'undefined') return;
    attach();
    notify(code);
  };
}
export function notifyOfflineFiscalReserveDegraded(code: string): void {
  if (typeof window === 'undefined') return;
  attach();
  reconciliation.degraded(code);
}
export function subscribeFiscalReconciliation(observer: Observer) {
  attach();
  return reconciliation.subscribe(observer);
}
export const reconcileNow = reconciliation.run;
// Each lease page can emit ok. Join ongoing work or validate local readiness
// before clearing the warning; an intermediate page is not proof of readiness.
export const fiscalClockConfirmed = () => reconciliation.run('verify');
