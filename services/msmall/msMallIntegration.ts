import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import type { BusinessConfig, Transaction, ZReport } from '../../types';
import { dbAdapter } from '../db';
import { getStoredErpSyncBinding } from '../../utils/erpSyncLifecycle';
import { isMsMallSale, msMallOptionalFields, msMallSaleRows, type MsMallOptionalField } from './saleRows';

const QUEUE = 'msMallCloseQueue';
const RECEIPTS = 'msMallErpReceipts';
const CHUNK_SIZE = 200;
export const msMallSupported = () => Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('MsMallCredentials');

export const msMallFrequencies = {
  close: 'Al confirmar el cierre Z', '30': 'Cada 30 minutos', '60': 'Cada 60 minutos', '90': 'Cada 90 minutos',
} as const;
export type MsMallFrequency = keyof typeof msMallFrequencies;

export interface MsMallSettings {
  enabled: boolean;
  frequency: MsMallFrequency;
  url: string;
  mallId: string;
  localId: string;
  clientId: string;
  timeZone: string;
  fields: MsMallOptionalField[];
}

interface Connection extends MsMallSettings {
  clientSecret: string;
  bindingId: string;
  credentialVersion: string;
  intervalFrom?: number;
  closeFrom?: number;
  sourceScope: string;
}

interface CloseJob {
  id: string;
  bindingId: string;
  rows: ReturnType<typeof msMallSaleRows>;
  useTicketNumber?: true;
  blocked?: string;
  lastError?: string;
  nextAttempt?: number;
  sentAt?: string;
  settled?: boolean;
  sentDocumentIds?: string[];
  blockedDocumentId?: string;
}

const credentials = registerPlugin<{
  read(): Promise<{ value?: string }>;
  write(options: { value: string }): Promise<void>;
}>('MsMallCredentials');

export function defaultMsMallSettings(): MsMallSettings {
  return {
    enabled: false, frequency: 'close', url: 'https://msmall-02-production.up.railway.app',
    mallId: '', localId: '', clientId: '',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    fields: Object.keys(msMallOptionalFields) as MsMallOptionalField[],
  };
}

function getMsMallSourceScope(): string | undefined {
  const { tenantId, companyId, storeId, terminalUuid, terminalId } = getStoredErpSyncBinding();
  const terminal = terminalUuid || terminalId;
  if (!tenantId || !companyId || !storeId || !terminal) return;
  return JSON.stringify([tenantId, companyId, storeId, terminal]);
}

function isCurrentSource(connection: Connection) {
  return !!connection.sourceScope && connection.sourceScope === getMsMallSourceScope();
}

async function readConnection(): Promise<Connection | undefined> {
  const { value } = await credentials.read();
  if (!value) return undefined;
  const connection = JSON.parse(value) as Connection;
  return { ...connection, frequency: connection.frequency ?? 'close' };
}

export async function getMsMallSettings() {
  const connection = await readConnection();
  if (!connection) return { settings: defaultMsMallSettings(), hasSecret: false };
  const { clientSecret, bindingId: _bindingId, credentialVersion: _credentialVersion, intervalFrom: _intervalFrom, closeFrom: _closeFrom, sourceScope: _sourceScope, ...settings } = connection;
  return { settings, hasSecret: Boolean(clientSecret) && isCurrentSource(connection) };
}

async function resolveConnection(settings: MsMallSettings, suppliedSecret: string): Promise<Connection> {
  let url: URL;
  try {
    url = new URL(settings.url.trim());
  } catch {
    throw new Error('Introduce la URL HTTPS del API de MsMall.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !['/', '/api/v1', '/api/v1/'].includes(url.pathname)) {
    throw new Error('Introduce la URL HTTPS base del API de MsMall.');
  }
  const mallId = settings.mallId.trim();
  const localId = settings.localId.trim();
  const clientId = settings.clientId.trim();
  const timeZone = settings.timeZone.trim();
  const current = suppliedSecret.trim() ? await readConnection().catch(() => undefined) : await readConnection();
  const sourceScope = getMsMallSourceScope();
  if (!sourceScope) throw new Error('Vincula esta caja a su sucursal y terminal del ERP antes de configurar MsMall.');
  const sameDestination = current?.url === url.origin && current.mallId === mallId && current.localId === localId &&
    current.sourceScope === sourceScope;
  const clientSecret = suppliedSecret.trim() || (sameDestination && current.clientId === clientId ? current.clientSecret : '');
  if (!Object.hasOwn(msMallFrequencies, settings.frequency)) {
    throw new Error('Selecciona una frecuencia de envío válida.');
  }
  if (!mallId || !localId || !clientId || !clientSecret) {
    throw new Error('Completa el Mall ID, Local ID, Client ID y Client Secret.');
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone });
  } catch {
    throw new Error('Introduce una zona horaria válida, por ejemplo America/Santo_Domingo.');
  }
  return {
    ...settings, url: url.origin, mallId, localId, clientId, clientSecret, timeZone,
    bindingId: JSON.stringify([sourceScope, url.origin, mallId, localId]),
    sourceScope,
    credentialVersion: crypto.randomUUID(),
    closeFrom: settings.frequency === 'close' ?
      (sameDestination && current.enabled && current.frequency === 'close' ? current.closeFrom ?? Date.now() : Date.now()) :
      undefined,
    intervalFrom: settings.frequency === 'close' ? undefined :
      (sameDestination && current.enabled && current.intervalFrom !== undefined ? current.intervalFrom : Date.now()),
  };
}

export async function saveMsMallSettings(settings: MsMallSettings, secret: string) {
  if (!settings.enabled && !secret && !settings.clientId.trim() && !await readConnection()) return;
  const connection = await resolveConnection(settings, secret);
  await credentials.write({ value: JSON.stringify(connection) });
  tokenCache = undefined;
}

interface ApiResponse {
  access_token?: string;
  expires_in?: number;
  accepted?: boolean;
  received?: number;
}

class MsMallHttpError extends Error {
  constructor(readonly status: number) {
    super(`MsMall respondió HTTP ${status}.`);
  }
}

async function post(connection: Connection, path: string, data: object, token?: string): Promise<ApiResponse> {
  const response = await CapacitorHttp.post({
    url: connection.url + path,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    data,
    connectTimeout: 8_000,
    readTimeout: 15_000,
    disableRedirects: true,
  }).catch(() => { throw new Error('No se pudo conectar con el API de MsMall.'); });
  if (response.status < 200 || response.status >= 300) {
    throw new MsMallHttpError(response.status);
  }
  return response.data as ApiResponse;
}

async function authenticate(connection: Connection) {
  const response = await post(connection, '/auth/token', {
    token_type: 'exporter',
    client_id: connection.clientId,
    client_secret: connection.clientSecret,
  });
  if (!response?.access_token) throw new Error('MsMall no devolvió un token de acceso.');
  return response;
}

async function sendRows(connection: Connection, token: string, rows: CloseJob['rows'], meta: object) {
  const result = await post(connection, '/api/v1/exporter/sync/ingest', {
    mall_id: connection.mallId,
    local_id: connection.localId,
    rows,
    meta: { granularity: 'transaction', ...meta },
  }, token);
  if (result?.accepted !== true || result.received !== rows.length) {
    throw new Error('MsMall no confirmó el lote completo.');
  }
}

export async function testMsMallConnection(settings: MsMallSettings, secret: string) {
  const connection = await resolveConnection(settings, secret);
  const { access_token } = await authenticate(connection);
  await sendRows(connection, access_token!, [], { probe: true });
}

let queueWrite: Promise<void> = Promise.resolve();
function withQueueWrite<T>(write: () => Promise<T>) {
  const result = queueWrite.then(write);
  queueWrite = result.then(() => {}, () => {});
  return result;
}

function saveJob(job: CloseJob) {
  return withQueueWrite(() => dbAdapter.saveDocument(QUEUE, job));
}

interface AppliedReceipt {
  id: string;
  sourceScope: string;
  transactionId: string;
}

export async function rememberAppliedMsMallSales(ids: string[], scope = getMsMallSourceScope()): Promise<void> {
  if (!ids.length || !scope || !msMallSupported()) return;
  const connection = await readConnection();
  if (!connection?.enabled || connection.sourceScope !== scope || !isCurrentSource(connection)) return;
  await dbAdapter.bulkUpsert<AppliedReceipt>(RECEIPTS, [...new Set(ids)].map(transactionId => ({
    id: JSON.stringify([scope, transactionId]), sourceScope: scope, transactionId,
  })));
}

async function appliedSales(scope = getMsMallSourceScope()): Promise<Set<string>> {
  if (!scope) return new Set();
  return new Set((await dbAdapter.getCollection<AppliedReceipt>(RECEIPTS))
    .filter(sale => sale.sourceScope === scope).map(sale => sale.transactionId));
}

async function readTerminalSales(terminalId: string, invoicesOnly = true) {
  const terminalKey = terminalId.trim().toLowerCase();
  if (!terminalKey) return null;
  const [active, history, config] = await Promise.all([
    dbAdapter.getCollection<Transaction>('transactions'),
    dbAdapter.getCollection<Transaction>('transactionHistory'),
    dbAdapter.getDocument<BusinessConfig>('config', 'current'),
  ]);
  const sales = new Map<string, Transaction>();
  for (const sale of [...history, ...active]) {
    const owners = [sale.terminalId, sale.source_terminal_id].filter(Boolean).map(owner => owner!.trim().toLowerCase());
    if ((owners.includes(terminalKey) || (!owners.length && terminalKey === 't1')) &&
        (!invoicesOnly || isMsMallSale(sale))) sales.set(sale.id, sale);
  }
  const currencies = config?.currencies ?? [];
  return { sales: [...sales.values()], baseCurrency: (currencies.find(currency => currency.isBase) || currencies[0])?.code };
}

type LinkedClose = ZReport & { recoveryMemberIds?: { transactions?: string[] } };

async function queueMsMallCloses(connection: Connection, terminalId: string) {
  if (connection.frequency !== 'close' || connection.closeFrom === undefined || !terminalId) return;
  const terminalKey = terminalId.trim().toLowerCase();
  const [reports, jobs] = await Promise.all([dbAdapter.getCollection<LinkedClose>('zReports'), getJobs()]);
  const queuedClosures = new Set(jobs.map(job => job.id));
  const matching = reports.filter(report => {
    const key = (report.terminalId || report.source_terminal_id || '').trim().toLowerCase();
    return key === terminalKey && Date.parse(report.closedAt) >= connection.closeFrom! &&
      report.recoveryMemberIds?.transactions?.length && !queuedClosures.has(closeBatchId(connection, report));
  });
  if (!matching.length) return;
  const terminalSales = await readTerminalSales(terminalId, false);
  if (!terminalSales) return;
  const salesById = new Map(terminalSales.sales.map(sale => [sale.id, sale]));
  await withQueueWrite(async () => {
    const latestJobs = await getJobs();
    const known = knownDocumentIds(latestJobs, connection.bindingId);
    const staged: CloseJob[] = [];
    for (const report of matching) {
      const ids = report.recoveryMemberIds!.transactions!;
      // A newer projection may arrive after the Z. Never treat missing members as an empty close.
      const selected = ids.map(id => salesById.get(id));
      if (selected.some(sale => !sale)) continue;
      const rows = msMallSaleRows(selected.filter((sale): sale is Transaction => !!sale && !known.has(sale.id)),
        terminalSales.baseCurrency, connection.timeZone, connection.fields, (id, reason) => {
          staged.push({ id: crypto.randomUUID(), bindingId: connection.bindingId,
            rows: [], blocked: reason, blockedDocumentId: id });
          known.add(id);
        });
      for (const row of rows) known.add(row.documento_numero);
      staged.push({ id: closeBatchId(connection, report), bindingId: connection.bindingId, rows, useTicketNumber: true,
        settled: !rows.length });
    }
    if (staged.length) await dbAdapter.bulkUpsert(QUEUE, staged);
  });
}

function closeBatchId(connection: Connection, report: ZReport) {
  return `z:${connection.bindingId}:${report.id}`;
}

function knownDocumentIds(jobs: CloseJob[], bindingId: string) {
  return new Set(jobs.filter(job => job.bindingId === bindingId)
    .flatMap(job => [...(job.sentDocumentIds ?? []), ...job.rows.map(row => row.documento_numero), ...(job.blockedDocumentId ? [job.blockedDocumentId] : [])]));
}

async function queueSales(connection: Connection, terminalId: string, matches: (sale: Transaction) => boolean, singleTicket = false) {
  const terminalSales = await readTerminalSales(terminalId);
  if (!terminalSales) return { queued: 0, blocked: 0 };
  return withQueueWrite(async () => {
    const known = knownDocumentIds(await getJobs(), connection.bindingId);
    const matching = terminalSales.sales.filter(matches);
    if (singleTicket && matching.length > 1) {
      throw new Error('Hay más de un documento con ese número de ticket. Reduce el rango de fechas.');
    }
    const selected = matching.filter(sale => !known.has(sale.id));
    if (!selected.length) return { queued: 0, blocked: 0 };
    const jobs: CloseJob[] = [];
    const rows = msMallSaleRows(selected, terminalSales.baseCurrency, connection.timeZone, connection.fields,
      (id, reason) => jobs.push({
        id: crypto.randomUUID(), bindingId: connection.bindingId, rows: [], blocked: reason, blockedDocumentId: id,
      }));
    const blocked = jobs.length;
    if (rows.length) jobs.push({ id: crypto.randomUUID(), bindingId: connection.bindingId, rows, useTicketNumber: true });
    await dbAdapter.bulkUpsert(QUEUE, jobs);
    return { queued: rows.length, blocked };
  });
}

export async function queueMsMallDateRange(terminalId: string, from: string, to: string, ticketNumber = '') {
  const isValidDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (!isValidDate(from) || !isValidDate(to) || from > to) {
    throw new Error('Selecciona un rango válido de fechas.');
  }
  const connection = await readConnection();
  if (!connection?.enabled) throw new Error('Activa y guarda la conexión antes de enviar.');
  if (!isCurrentSource(connection)) throw new Error('La conexión de MsMall corresponde a otra vinculación del ERP.');
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: connection.timeZone });
  const ticket = ticketNumber.trim().toUpperCase();
  return queueSales(connection, terminalId, sale => {
    if (ticket && (sale.displayId || sale.id).trim().toUpperCase() !== ticket) return false;
    if (!Number.isFinite(Date.parse(sale.date))) return false;
    const day = date.format(new Date(sale.date));
    return day >= from && day <= to;
  }, Boolean(ticket));
}

let lastIntervalScan: string | undefined;
async function queueMsMallInterval(connection: Connection, terminalId: string, now: number) {
  if (connection.frequency === 'close' || connection.intervalFrom === undefined || !terminalId) return;
  const duration = Number(connection.frequency) * 60_000;
  const slot = Math.floor((now - connection.intervalFrom) / duration);
  if (slot < 1) return;
  const scanKey = JSON.stringify([connection.bindingId, connection.intervalFrom, duration, slot, terminalId]);
  if (scanKey === lastIntervalScan) return;
  const cutoff = connection.intervalFrom + slot * duration;
  await queueSales(connection, terminalId, sale => {
    const issued = Date.parse(sale.date);
    return issued >= connection.intervalFrom! && issued <= cutoff;
  });
  lastIntervalScan = scanKey;
}

async function getJobs(): Promise<CloseJob[]> {
  return dbAdapter.getCollection<CloseJob>(QUEUE);
}

export async function getMsMallStatus() {
  const [jobs, applied] = await Promise.all([getJobs(), appliedSales()]);
  const pending = jobs.filter(job => !job.sentAt && !job.settled);
  const lastSent = jobs.map(job => job.sentAt || '').sort().at(-1);
  const connection = await readConnection().catch(() => undefined);
  const previousDestination = pending.filter(job => job.bindingId !== connection?.bindingId).length;
  const waitingForErp = new Set(pending.filter(job => job.bindingId === connection?.bindingId)
    .flatMap(job => job.rows.filter(row => !applied.has(row.documento_numero)).map(row => row.documento_numero))).size;
  const sourceChanged = !!connection?.enabled && !isCurrentSource(connection);
  return { pending: pending.length, lastSent, previousDestination, waitingForErp, sourceChanged,
    error: pending.find(job => job.blocked)?.blocked || pending.find(job => job.lastError)?.lastError };
}

let activeFlush: Promise<void> | undefined;
let tokenCache: { token: string; key: string; expiresAt: number } | undefined;
async function accessToken(connection: Connection): Promise<string> {
  const key = connection.credentialVersion;
  if (tokenCache?.key === key && tokenCache.expiresAt > Date.now()) return tokenCache.token;
  const { access_token, expires_in } = await authenticate(connection);
  tokenCache = { key, token: access_token!, expiresAt: Date.now() + Math.max(0, (expires_in ?? 300) - 30) * 1000 };
  return tokenCache.token;
}

interface FlushOptions {
  force?: boolean;
  terminalId?: string;
  primaryIdle?: () => boolean;
  refreshErpStatus?: (transactionIds: string[]) => Promise<string[]>;
  now?: number;
}

export function flushMsMallQueue({
  force = false, terminalId = '', primaryIdle = () => true, refreshErpStatus, now = Date.now(),
}: FlushOptions = {}): Promise<void> {
  if (!msMallSupported() || !primaryIdle()) return Promise.resolve();
  if (activeFlush) return activeFlush;
  activeFlush = (async () => {
    const connection = await readConnection();
    if (!connection?.enabled || !isCurrentSource(connection)) return;
    await queueMsMallCloses(connection, terminalId);
    await queueMsMallInterval(connection, terminalId, now);

    const jobs = (await getJobs()).filter(job => job.bindingId === connection.bindingId);
    const applied = await appliedSales(connection.sourceScope);
    const sent = new Set(jobs.flatMap(job => job.sentDocumentIds ?? []));
    if (refreshErpStatus && primaryIdle()) {
      const waiting = new Set(jobs.flatMap(job => job.rows.map(row => row.documento_numero))
        .filter(id => !applied.has(id) && !sent.has(id)));
      if (waiting.size) {
        const confirmed = (await refreshErpStatus([...waiting])).filter(id => waiting.has(id));
        if (!isCurrentSource(connection)) return;
        await rememberAppliedMsMallSales(confirmed, connection.sourceScope);
        confirmed.forEach(id => applied.add(id));
      }
    }

    for (const job of jobs) {
      if (!primaryIdle()) break;
      if (job.sentAt || job.settled || job.blocked || (!force && (job.nextAttempt ?? 0) > now)) continue;
      const current = await readConnection();
      if (!current?.enabled || current.bindingId !== job.bindingId || !isCurrentSource(current) || !primaryIdle()) break;

      const ready = job.rows.filter(row => applied.has(row.documento_numero) && !sent.has(row.documento_numero));
      const sentDocumentIds = [...(job.sentDocumentIds ?? [])];
      try {
        if (ready.length) {
          const token = await accessToken(current);
          const chunkTotal = Math.ceil(ready.length / CHUNK_SIZE);
          for (let offset = 0; offset < ready.length; offset += CHUNK_SIZE) {
            if (!primaryIdle()) break;
            const latest = await readConnection();
            if (!latest?.enabled || latest.credentialVersion !== current.credentialVersion || !isCurrentSource(latest) || !primaryIdle()) break;
            const chunk = ready.slice(offset, offset + CHUNK_SIZE);
            // Previously queued lots may already have reached MsMall using the original remote key.
            const exportRows = job.useTicketNumber
              ? chunk.map(row => ({ ...row, documento_numero: row.ticket_numero }))
              : chunk;
            await sendRows(current, token, exportRows, {
              batch_id: job.id,
              chunk_index: offset / CHUNK_SIZE + 1,
              chunk_total: chunkTotal,
            });
            for (const row of chunk) {
              sent.add(row.documento_numero);
              sentDocumentIds.push(row.documento_numero);
            }
          }
        }
      } catch (error) {
        await saveJob({
          ...job, sentDocumentIds, rows: job.rows.filter(row => !sent.has(row.documento_numero)),
          lastError: (error as Error).message, nextAttempt: now + 60_000,
        });
        if (error instanceof MsMallHttpError && [400, 422].includes(error.status)) continue;
        tokenCache = undefined;
        break;
      }

      const remaining = job.rows.filter(row => !sent.has(row.documento_numero));
      if (remaining.length !== job.rows.length) {
        await saveJob({
          ...job, rows: remaining, sentDocumentIds, sentAt: remaining.length ? undefined : new Date(now).toISOString(),
          lastError: undefined, nextAttempt: undefined,
        });
      }
    }
  })().finally(() => { activeFlush = undefined; });
  return activeFlush;
}
