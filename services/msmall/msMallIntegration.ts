import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import type { BusinessConfig, Transaction, ZReport } from '../../types';
import { dbAdapter } from '../db';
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
}

interface CloseJob {
  id: string;
  bindingId: string;
  rows: ReturnType<typeof msMallSaleRows>;
  blocked?: string;
  lastError?: string;
  nextAttempt?: number;
  sentAt?: string;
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

async function readConnection(): Promise<Connection | undefined> {
  const { value } = await credentials.read();
  if (!value) return undefined;
  const connection = JSON.parse(value) as Connection;
  return { ...connection, frequency: connection.frequency ?? 'close' };
}

export async function getMsMallSettings() {
  const connection = await readConnection();
  if (!connection) return { settings: defaultMsMallSettings(), hasSecret: false };
  const { clientSecret, bindingId: _bindingId, credentialVersion: _credentialVersion, intervalFrom: _intervalFrom, ...settings } = connection;
  return { settings, hasSecret: Boolean(clientSecret) };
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
  const sameDestination = current?.url === url.origin && current.mallId === mallId && current.localId === localId;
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
    bindingId: JSON.stringify([url.origin, mallId, localId]),
    credentialVersion: crypto.randomUUID(),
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

export async function persistMsMallClose(
  report: ZReport, transactions: Transaction[], baseCurrency?: string,
) {
  const close = { collection: 'zReports', document: report };
  if (!msMallSupported()) {
    await dbAdapter.saveDocument(close.collection, report);
    return;
  }

  let connection: Connection | undefined;
  const job: CloseJob = { id: `${report.terminalId}:${report.id}`, bindingId: '', rows: [] };
  try {
    connection = await readConnection();
  } catch {
    job.blocked = 'Este cierre no se pudo preparar porque la conexión protegida de MsMall no se pudo leer.';
  }
  if (connection?.enabled && connection.frequency === 'close') {
    job.bindingId = connection.bindingId;
    try {
      job.rows = msMallSaleRows(transactions, baseCurrency, connection.timeZone, connection.fields);
    } catch (error) {
      job.blocked = error instanceof RangeError ? 'Hay una fecha de emisión inválida.' : (error as Error).message;
    }
  }

  if (!job.rows.length && !job.blocked) {
    await dbAdapter.saveDocument(close.collection, report);
    return;
  }

  if (!dbAdapter.saveDocumentSet) throw new Error('La base local no puede guardar el cierre con su lote MsMall.');
  await dbAdapter.saveDocumentSet([close, { collection: QUEUE, document: job }]);
}

export async function rememberAppliedMsMallSales(ids: string[]): Promise<void> {
  if (!ids.length || !msMallSupported() || !(await readConnection())?.enabled) return;
  await dbAdapter.bulkUpsert(RECEIPTS, [...new Set(ids)].map(id => ({ id })));
}

async function appliedSales(): Promise<Set<string>> {
  return new Set((await dbAdapter.getCollection<{ id: string }>(RECEIPTS)).map(sale => sale.id));
}

async function readTerminalSales(terminalId: string) {
  const terminalKey = terminalId.trim().toLowerCase();
  if (!terminalKey) return null;
  const [active, history, config] = await Promise.all([
    dbAdapter.getCollection<Transaction>('transactions'),
    dbAdapter.getCollection<Transaction>('transactionHistory'),
    dbAdapter.getDocument<BusinessConfig>('config', 'current'),
  ]);
  const sales = new Map<string, Transaction>();
  for (const sale of [...history, ...active]) {
    const owner = sale.terminalId?.trim().toLowerCase() || 't1';
    if (owner === terminalKey && isMsMallSale(sale)) sales.set(sale.id, sale);
  }
  const currencies = config?.currencies ?? [];
  return { sales: [...sales.values()], baseCurrency: (currencies.find(currency => currency.isBase) || currencies[0])?.code };
}

function knownDocumentIds(jobs: CloseJob[], bindingId: string) {
  return new Set(jobs.filter(job => job.bindingId === bindingId)
    .flatMap(job => [...(job.sentDocumentIds ?? []), ...job.rows.map(row => row.documento_numero), ...(job.blockedDocumentId ? [job.blockedDocumentId] : [])]));
}

async function queueSales(connection: Connection, terminalId: string, matches: (sale: Transaction) => boolean) {
  const terminalSales = await readTerminalSales(terminalId);
  if (!terminalSales) return { queued: 0, blocked: 0 };
  return withQueueWrite(async () => {
    const known = knownDocumentIds(await getJobs(), connection.bindingId);
    const selected = terminalSales.sales.filter(sale => !known.has(sale.id) && matches(sale));
    if (!selected.length) return { queued: 0, blocked: 0 };
    const jobs: CloseJob[] = [];
    const rows = msMallSaleRows(selected, terminalSales.baseCurrency, connection.timeZone, connection.fields,
      (id, reason) => jobs.push({
        id: crypto.randomUUID(), bindingId: connection.bindingId, rows: [], blocked: reason, blockedDocumentId: id,
      }));
    const blocked = jobs.length;
    if (rows.length) jobs.push({ id: crypto.randomUUID(), bindingId: connection.bindingId, rows });
    await dbAdapter.bulkUpsert(QUEUE, jobs);
    return { queued: rows.length, blocked };
  });
}

export async function queueMsMallDateRange(terminalId: string, from: string, to: string) {
  const isValidDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (!isValidDate(from) || !isValidDate(to) || from > to) {
    throw new Error('Selecciona un rango válido de fechas.');
  }
  const connection = await readConnection();
  if (!connection?.enabled) throw new Error('Activa y guarda la conexión antes de enviar.');
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: connection.timeZone });
  return queueSales(connection, terminalId, sale => {
    if (!Number.isFinite(Date.parse(sale.date))) return false;
    const day = date.format(new Date(sale.date));
    return day >= from && day <= to;
  });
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
  const pending = jobs.filter(job => !job.sentAt);
  const lastSent = jobs.map(job => job.sentAt || '').sort().at(-1);
  const connection = await readConnection().catch(() => undefined);
  const previousDestination = pending.filter(job => job.bindingId !== connection?.bindingId).length;
  const waitingForErp = new Set(pending.filter(job => job.bindingId === connection?.bindingId)
    .flatMap(job => job.rows.filter(row => !applied.has(row.documento_numero)).map(row => row.documento_numero))).size;
  return { pending: pending.length, lastSent, previousDestination, waitingForErp,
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
  refreshErpStatus?: () => Promise<string[]>;
  now?: number;
}

let lastErpLookup = 0;
export function flushMsMallQueue({
  force = false, terminalId = '', primaryIdle = () => true, refreshErpStatus, now = Date.now(),
}: FlushOptions = {}): Promise<void> {
  if (!msMallSupported() || !primaryIdle()) return Promise.resolve();
  if (activeFlush) return activeFlush;
  activeFlush = (async () => {
    const connection = await readConnection();
    if (!connection?.enabled) return;
    await queueMsMallInterval(connection, terminalId, now);

    const jobs = (await getJobs()).filter(job => job.bindingId === connection.bindingId);
    const applied = await appliedSales();
    const sent = new Set(jobs.flatMap(job => job.sentDocumentIds ?? []));
    if (refreshErpStatus && primaryIdle() && (force || now - lastErpLookup >= 60_000) &&
        jobs.some(job => job.rows.some(row => !applied.has(row.documento_numero)))) {
      lastErpLookup = now;
      const waiting = new Set(jobs.flatMap(job => job.rows.map(row => row.documento_numero)));
      const confirmed = (await refreshErpStatus().catch(() => [])).filter(id => waiting.has(id));
      await rememberAppliedMsMallSales(confirmed);
      confirmed.forEach(id => applied.add(id));
    }

    for (const job of jobs) {
      if (!primaryIdle()) break;
      if (job.sentAt || job.blocked || (!force && (job.nextAttempt ?? 0) > now)) continue;
      const current = await readConnection();
      if (!current?.enabled || current.bindingId !== job.bindingId || !primaryIdle()) break;

      const ready = job.rows.filter(row => applied.has(row.documento_numero) && !sent.has(row.documento_numero));
      const sentDocumentIds = [...(job.sentDocumentIds ?? [])];
      try {
        if (ready.length) {
          const token = await accessToken(current);
          const chunkTotal = Math.ceil(ready.length / CHUNK_SIZE);
          for (let offset = 0; offset < ready.length; offset += CHUNK_SIZE) {
            if (!primaryIdle()) break;
            const latest = await readConnection();
            if (!latest?.enabled || latest.credentialVersion !== current.credentialVersion || !primaryIdle()) break;
            const chunk = ready.slice(offset, offset + CHUNK_SIZE);
            await sendRows(current, token, chunk, {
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
