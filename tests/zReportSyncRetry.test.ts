import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SyncStatusBadge } from '../components/POSStatusIndicators';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
  },
});

const { apiSyncAdapter } = await import('../services/sync/ApiSyncAdapter');
const { syncManager } = await import('../services/sync/SyncManager');
const { db } = await import('../utils/db');

test('Z transport failures reach the caller so the durable report stays retryable', async () => {
  const originalPush = apiSyncAdapter.pushZReport;
  apiSyncAdapter.pushZReport = async () => {
    throw new Error('network unavailable');
  };

  try {
    await assert.rejects(
      () => syncManager.pushZReport({ id: 'ZR-10', sequenceNumber: 'ZS001000010' }),
      /network unavailable/,
    );
  } finally {
    apiSyncAdapter.pushZReport = originalPush;
  }
});

test('an acknowledged retry completes without allocating a replacement report', async () => {
  const originalPush = apiSyncAdapter.pushZReport;
  const originalSave = db.saveDocument;
  let received: any = null;
  let persisted: any = null;
  apiSyncAdapter.pushZReport = async (report: any) => {
    received = report;
  };
  db.saveDocument = async (collection: any, value: any) => {
    assert.equal(collection, 'zReports');
    persisted = value;
  };

  const report = { id: 'ZR-10', sequenceNumber: 'ZS001000010' };
  try {
    await syncManager.pushZReport(report);
    assert.equal(received, report);
    assert.equal(received.id, 'ZR-10');
    assert.equal(received.sequenceNumber, 'ZS001000010');
    assert.equal(persisted.id, 'ZR-10');
    assert.equal(persisted.syncStatus, 'COMPLETED');
  } finally {
    apiSyncAdapter.pushZReport = originalPush;
    db.saveDocument = originalSave;
  }
});

test('background sync never requeues historical Z reports automatically', () => {
  const source = readFileSync(
    new URL('../services/sync/BackgroundSyncManager.ts', import.meta.url),
    'utf8',
  );

  assert.doesNotMatch(source, /recoverRecentZReportsForReplay/);
  assert.doesNotMatch(source, /sync_replay_recent_z_reports_v2_/);
});

test('the Z remains durable while its live close owns the Ingenico result and first send', async () => {
  const { backgroundSyncManager } = await import('../services/sync/BackgroundSyncManager');
  const { isOperationalSyncPending } = backgroundSyncManager as unknown as {
    isOperationalSyncPending(report: { id: string; syncStatus: string }, collection: string): boolean;
  };
  const pending = isOperationalSyncPending.bind(backgroundSyncManager);
  const report = { id: 'z-awaiting-ingenico', syncStatus: 'PENDING' };
  const release = backgroundSyncManager.holdZReportDuringClose(report.id);
  try {
    assert.equal(pending(report, 'zReports'), false);
    assert.equal(pending({ ...report, id: 'another-z' }, 'zReports'), true);
    await assert.rejects(backgroundSyncManager.retryZReport(report.id), /cierre Z sigue en curso/);
  } finally {
    release();
  }
  assert.equal(pending(report, 'zReports'), true);

  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const start = app.indexOf('const handleZReport = ');
  const flow = app.slice(start, app.indexOf('// --- VIEW RENDERING LOGIC', start));
  assert.match(flow, /holdZReportDuringClose\(newZReport\.id\)[\s\S]*?saveDocument\('zReports', newZReport\)[\s\S]*?map\(closeIngenicoBatch\)[\s\S]*?syncManager\.pushZReport\(newZReport\)[\s\S]*?finally\s*\{\s*releaseZReportSync\?\.\(\)/);
});

test('manual reconciliation sends the original provisional AZUL result and preserves the local voucher', async t => {
  const { backgroundSyncManager } = await import('../services/sync/BackgroundSyncManager');
  const inboxId = 'fea07be5-1784-42da-8a9b-e9d3291b888c';
  const report = {
    id: 'zr-applied', sequenceNumber: 'Z03000001', terminalId: 'terminal', syncStatus: 'BLOCKED_FUNCTIONAL',
    syncError: 'Z_SEQUENCE_IDEMPOTENCY_CONFLICT',
    ingenicoSettlements: [{ integrationId: 'ingenico', name: 'AZUL', status: 'CLOSED', voucherText: 'Cierre físico' }],
  };
  t.mock.method(db, 'getDocument', async () => report);
  const save = t.mock.method(db, 'saveDocument', async () => undefined);
  const confirm = t.mock.method(apiSyncAdapter, 'confirmPreviouslyAppliedZ', async (outbound: any, id: string) => {
    assert.equal(id, inboxId);
    assert.equal(outbound.id, report.id);
    assert.equal(outbound.sequenceNumber, report.sequenceNumber);
    assert.deepEqual(outbound.ingenicoSettlements, [{
      integrationId: 'ingenico', name: 'AZUL', status: 'UNKNOWN',
      message: 'Verifica el lote en AZUL antes de reenviar el cierre.',
    }]);
  });
  confirm.mock.mockImplementationOnce(async () => { throw new Error('Sin confirmación ERP'); });
  await assert.rejects(backgroundSyncManager.retryZReport(report.id, inboxId), /Sin confirmación ERP/);
  assert.equal(save.mock.calls.length, 0);
  const reconciled = await backgroundSyncManager.retryZReport(report.id, inboxId);
  assert.equal(reconciled.syncStatus, 'APPLIED_ERP');
  assert.equal(reconciled.syncError, undefined);
  assert.deepEqual(reconciled.ingenicoSettlements, report.ingenicoSettlements);
  assert.equal(save.mock.calls.length, 1);
});

test('reconciliation requires the single already applied ERP receipt, including without a mutation journal', async t => {
  const inboxId = 'fea07be5-1784-42da-8a9b-e9d3291b888c';
  const event = { eventType: 'CASH_CLOSE_POSTED', duplicate: true, inboxStatus: 'APPLIED',
    disposition: 'ALREADY_APPLIED', alreadyApplied: true, applied: true, retryable: false, syncId: inboxId };
  const response = { success: true, code: 'ACCEPTED_FOR_ERP_ACTIVE', eventCount: 1,
    addedCount: 0, duplicateCount: 1, eventResults: [event] };
  const report = { id: 'zr-applied', terminalId: 'terminal' } as Parameters<typeof apiSyncAdapter.confirmPreviouslyAppliedZ>[0];
  const post = t.mock.method(apiSyncAdapter as any, 'postOperationalPayload', async (path: string, body: any, options: any) => {
    assert.equal(path, '/z-reports');
    assert.equal(body.items[0].id, report.id);
    assert.equal(options.expectedErpZSource, report.terminalId);
    return response;
  });
  for (const invalid of [{ ...response, addedCount: 1 }, { ...response, eventResults: [{ ...event, syncId: 'different' }] }]) {
    post.mock.mockImplementationOnce(async () => invalid);
    await assert.rejects(apiSyncAdapter.confirmPreviouslyAppliedZ(report, inboxId), /ERP no confirmó/);
  }
  assert.equal(await apiSyncAdapter.confirmPreviouslyAppliedZ(report, inboxId), response);
});

test('reconciliation accepts the active local alias but sends only through its canonical authenticated ERP terminal', async t => {
  const { saveSyncProfile } = await import('../services/sync/SyncProfile');
  const terminalId = '8b605cc1-f69a-49a7-841f-066b67ef79e1';
  const inboxId = 'fea07be5-1784-42da-8a9b-e9d3291b888c';
  const baseUrl = 'https://erp.example.com/api/sync';
  const previous = new Map(storage);
  storage.set('clic_terminal_credentials_v1', JSON.stringify({ terminalId, erpTerminalId: terminalId, terminalCode: 'CAJA03' }));
  saveSyncProfile({ contractedProduct: 'POS_ERP', posRuntime: 'MASTER', cloudChannel: 'ERP_ACTIVE', dataMaster: 'ERP',
    cloudSyncEnabled: true, customerErpAccess: true, erpUiEnabled: true, localTerminalId: 'CAJA03', erpTerminalId: terminalId, erpBaseUrl: baseUrl });
  const auth = t.mock.method(apiSyncAdapter as any, 'authenticateOperationalTarget', async () => ({
    baseUrl, terminalId, token: 'fixture', kind: 'ERP_ACTIVE', useLocalTarget: false,
  }));
  const sent = t.mock.method(apiSyncAdapter as any, 'fetchWithRetry', async (_url: string, options: RequestInit) => {
    const item = JSON.parse(String(options.body)).items[0];
    assert.equal(item.local_terminal_id, 'CAJA03');
    assert.equal(item.terminalId, terminalId);
    throw new Error('Interceptado antes de red');
  });
  const report = { id: 'zr-applied', terminalId: 'CAJA03' } as Parameters<typeof apiSyncAdapter.confirmPreviouslyAppliedZ>[0];
  try {
    await assert.rejects(apiSyncAdapter.confirmPreviouslyAppliedZ(report, inboxId), /Interceptado antes de red/);
    await assert.rejects(apiSyncAdapter.confirmPreviouslyAppliedZ({ ...report, terminalId: 'OTRA' }, inboxId), /otra terminal/);
    auth.mock.mockImplementationOnce(async () => ({ baseUrl, terminalId: inboxId, token: 'fixture', kind: 'ERP_ACTIVE', useLocalTarget: false }));
    await assert.rejects(apiSyncAdapter.confirmPreviouslyAppliedZ(report, inboxId), /otra terminal/);
    assert.equal(sent.mock.calls.length, 1);
  } finally {
    storage.clear();
    for (const [key, value] of previous) storage.set(key, value);
  }
});

test('production startup does not run bulk transaction or retained recovery', () => {
  const backgroundSource = readFileSync(
    new URL('../services/sync/BackgroundSyncManager.ts', import.meta.url),
    'utf8',
  );
  const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const historySource = readFileSync(
    new URL('../components/ZReportHistory.tsx', import.meta.url),
    'utf8',
  );

  assert.doesNotMatch(backgroundSource, /recoverCompletedTransactionsForReplay/);
  assert.doesNotMatch(backgroundSource, /discoverPendingOperationsRecovery/);
  assert.doesNotMatch(backgroundSource, /pendingOperationsRecovery\.(sendPending|updateRetainedBackup)/);
  assert.doesNotMatch(appSource, /discoverPendingOperationsRecovery/);
  assert.doesNotMatch(appSource, /ZReportRecoveryService\.recoverOrphanedReports/);
  assert.doesNotMatch(historySource, /ZReportRecoveryService\.recoverOrphanedReports/);
});

test('Z history keeps an idempotent resend action for reports previously marked applied', () => {
  const source = readFileSync(
    new URL('../components/ZReportHistory.tsx', import.meta.url),
    'utf8',
  );

  assert.match(source, /title="Enviar este mismo cierre al ERP de forma idempotente"/);
  assert.doesNotMatch(source, /r\.syncStatus !== 'APPLIED_ERP'.*handleSendZReport/s);
});

test('terminal or series rejections block the affected Z instead of retrying forever', () => {
  const source = readFileSync(
    new URL('../services/sync/BackgroundSyncManager.ts', import.meta.url),
    'utf8',
  );

  assert.match(source, /'z_sequence_series_forbidden'/);
  assert.match(source, /'z_sequence_scope_forbidden'/);
  assert.match(source, /'z_sequence_event_invalid'/);
});

test('blocked Z reports remain visible in the synchronization indicators', () => {
  const backgroundSource = readFileSync(
    new URL('../services/sync/BackgroundSyncManager.ts', import.meta.url),
    'utf8',
  );
  const posSource = readFileSync(new URL('../components/POSInterface.tsx', import.meta.url), 'utf8');
  const settingsSource = readFileSync(new URL('../components/SyncSettings.tsx', import.meta.url), 'utf8');

  assert.match(backgroundSource, /blockedCount \+= data\.filter/);
  assert.match(backgroundSource, /'BLOCKED_FUNCTIONAL', 'ERROR', 'FAILED_FINAL'/);
  assert.match(posSource, /<SyncStatusBadge online=\{navigator.onLine\} state=\{syncState\}/);
  const blockedIndicator = renderToStaticMarkup(React.createElement(SyncStatusBadge, {
    online: true,
    state: { blockedCount: 2, pendingCount: 3, hasError: false },
  }));
  assert.match(blockedIndicator, /role="status"/);
  assert.match(blockedIndicator, />Bloqueado · 2</);
  assert.doesNotMatch(blockedIndicator, />Online · 3</);
  assert.match(settingsSource, /documento\(s\) bloqueado\(s\)/);
});

test('synchronization monitor loads every collection counted as blocked', () => {
  const source = readFileSync(new URL('../components/SyncSettings.tsx', import.meta.url), 'utf8');

  for (const collection of [
    'transactions',
    'inventoryLedger',
    'zReports',
    'cashMovements',
    'customerMutations',
    'posUserMutations',
    'wallet_transactions',
    'loyalty_events',
  ]) {
    assert.match(source, new RegExp(`readCollection\\('${collection}'\\)`));
  }

  assert.match(source, /formattedOperational/);
  assert.match(source, /\{item\.collection\}/);
  assert.match(source, /\{item\.error\}/);
});

test('manual Z retry preserves an identity conflict without sending or rewriting it', async () => {
  const { backgroundSyncManager } = await import('../services/sync/BackgroundSyncManager');
  const { db } = await import('../utils/db');
  const get = db.getDocument, save = db.saveDocument, push = apiSyncAdapter.pushZReport;
  const report = { id: 'z-conflict', sequenceNumber: 'ZS001000010', syncStatus: 'BLOCKED_FUNCTIONAL', syncError: '409 Z_SEQUENCE_IDEMPOTENCY_CONFLICT' };
  db.getDocument = (async () => report) as any;
  db.saveDocument = async () => { assert.fail('must preserve the conflicting document'); };
  apiSyncAdapter.pushZReport = async () => { assert.fail('must not resend a known conflict'); };
  try {
    await assert.rejects(backgroundSyncManager.retryZReport(report.id), /conciliarse/);
  } finally {
    db.getDocument = get; db.saveDocument = save; apiSyncAdapter.pushZReport = push;
  }
});

test('manual retry sends only one Z and rejects concurrent sends while keeping its identity', async () => {
  const { backgroundSyncManager } = await import('../services/sync/BackgroundSyncManager');
  const { db } = await import('../utils/db');
  const get = db.getDocument, all = db.get, save = db.saveDocument, push = apiSyncAdapter.pushZReport;
  const report = { id: 'z-selected', sequenceNumber: 'ZS001000002', syncStatus: 'ERROR' };
  let release!: () => void, started!: () => void;
  const sent = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  let saved: any;
  db.getDocument = (async (_collection: string, id: string) => { assert.equal(id, report.id); return report; }) as any;
  db.get = (async () => { assert.fail('must not scan unrelated collections'); }) as any;
  db.saveDocument = async (collection: any, value: any) => { assert.equal(collection, 'zReports'); saved = value; };
  apiSyncAdapter.pushZReport = async value => { assert.equal(value, report); started(); await pending; };
  try {
    const retry = backgroundSyncManager.retryZReport(report.id);
    await sent;
    await assert.rejects(backgroundSyncManager.retryZReport('another-z'), /envío en curso/);
    release();
    await retry;
    assert.equal(saved.id, report.id);
    assert.equal(saved.sequenceNumber, report.sequenceNumber);
    assert.equal(saved.syncStatus, 'COMPLETED');
  } finally {
    release(); db.getDocument = get; db.get = all; db.saveDocument = save; apiSyncAdapter.pushZReport = push;
  }
});

test('new 409 rejection stays blocked with the original Z identity', async () => {
  const { backgroundSyncManager } = await import('../services/sync/BackgroundSyncManager');
  const { db } = await import('../utils/db');
  const get = db.getDocument, save = db.saveDocument, push = apiSyncAdapter.pushZReport;
  const report = { id: 'z-rejected', sequenceNumber: 'ZS001000001', syncStatus: 'ERROR' };
  let saved: any;
  db.getDocument = (async () => report) as any;
  db.saveDocument = async (_collection: any, value: any) => { saved = value; };
  apiSyncAdapter.pushZReport = async () => { throw new Error('409 Z_SEQUENCE_IDEMPOTENCY_CONFLICT'); };
  try {
    await assert.rejects(backgroundSyncManager.retryZReport(report.id), /409/);
    assert.equal(saved.syncStatus, 'BLOCKED_FUNCTIONAL');
    assert.equal(saved.sequenceNumber, report.sequenceNumber);
    assert.equal(saved.id, report.id);
    assert.match(saved.syncError, /Z_SEQUENCE_IDEMPOTENCY_CONFLICT/);
  } finally {
    db.getDocument = get; db.saveDocument = save; apiSyncAdapter.pushZReport = push;
  }
});

test('a later manual resend cannot undo a verified ERP acknowledgement', async t => {
  const { backgroundSyncManager } = await import('../services/sync/BackgroundSyncManager');
  t.mock.method(db, 'getDocument', async () => ({ id: 'z-already-confirmed', syncStatus: 'APPLIED_ERP' }));
  const save = t.mock.method(db, 'saveDocument', async () => undefined);
  t.mock.method(apiSyncAdapter, 'pushZReport', async () => { throw new Error('409 Z_SEQUENCE_IDEMPOTENCY_CONFLICT'); });
  await assert.rejects(backgroundSyncManager.retryZReport('z-already-confirmed'), /original ya aplicado/);
  assert.equal(save.mock.calls.length, 0);
});

test('explicit Z retry remains available while interaction pauses background sync', async () => {
  const { backgroundSyncManager } = await import('../services/sync/BackgroundSyncManager');
  const { db } = await import('../utils/db');
  const { setPosSaleActivity, isPosSaleActive } = await import('../utils/posSaleActivity');
  const get = db.getDocument, save = db.saveDocument, push = apiSyncAdapter.pushZReport;
  let sent = false;
  db.getDocument = (async () => ({ id: 'manual-z', sequenceNumber: 'ZS003', syncStatus: 'ERROR' })) as any;
  db.saveDocument = async () => {};
  apiSyncAdapter.pushZReport = async () => { sent = true; };
  try {
    setPosSaleActivity({ active: true, cartCount: 1 });
    assert.equal(isPosSaleActive(), true);
    await backgroundSyncManager.retryZReport('manual-z');
    assert.equal(sent, true);
  } finally {
    setPosSaleActivity({ active: false });
    db.getDocument = get; db.saveDocument = save; apiSyncAdapter.pushZReport = push;
  }
});
