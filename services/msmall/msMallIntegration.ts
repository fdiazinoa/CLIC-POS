import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import type { Transaction, ZReport } from '../../types';
import { dbAdapter } from '../db';
import { msMallOptionalFields, msMallSaleRows, type MsMallOptionalField } from './saleRows';

const QUEUE = 'msMallCloseQueue';
const CHUNK_SIZE = 200;
export const msMallSupported = () => Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('MsMallCredentials');

export interface MsMallSettings {
  enabled: boolean;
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
}

interface CloseJob {
  id: string;
  bindingId: string;
  rows: ReturnType<typeof msMallSaleRows>;
  blocked?: string;
  lastError?: string;
  nextAttempt?: number;
  sentAt?: string;
}

const credentials = registerPlugin<{
  read(): Promise<{ value?: string }>;
  write(options: { value: string }): Promise<void>;
}>('MsMallCredentials');

export function defaultMsMallSettings(): MsMallSettings {
  return {
    enabled: false, url: 'https://msmall-02-production.up.railway.app',
    mallId: '', localId: '', clientId: '',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    fields: Object.keys(msMallOptionalFields) as MsMallOptionalField[],
  };
}

async function readConnection(): Promise<Connection | undefined> {
  const { value } = await credentials.read();
  return value ? JSON.parse(value) as Connection : undefined;
}

export async function getMsMallSettings() {
  const connection = await readConnection();
  if (!connection) return { settings: defaultMsMallSettings(), hasSecret: false };
  const { clientSecret, bindingId: _bindingId, credentialVersion: _credentialVersion, ...settings } = connection;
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
function saveJob(job: CloseJob) {
  const result = queueWrite.then(() => dbAdapter.saveDocument(QUEUE, job));
  queueWrite = result.catch(() => {});
  return result;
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
  if (connection?.enabled) {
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

async function getJobs(): Promise<CloseJob[]> {
  return dbAdapter.getCollection<CloseJob>(QUEUE);
}

export async function getMsMallStatus() {
  const jobs = await getJobs();
  const pending = jobs.filter(job => !job.sentAt);
  const lastSent = jobs.map(job => job.sentAt || '').sort().at(-1);
  const connection = await readConnection().catch(() => undefined);
  const previousDestination = pending.filter(job => job.bindingId !== connection?.bindingId).length;
  return { pending: pending.length, lastSent, previousDestination,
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

export function flushMsMallQueue(force = false): Promise<void> {
  if (!msMallSupported()) return Promise.resolve();
  if (activeFlush) return activeFlush;
  activeFlush = (async () => {
    const connection = await readConnection();
    if (!connection?.enabled) return;
    const jobs = await getJobs();
    for (const job of jobs) {
      if (job.sentAt || job.blocked || job.bindingId !== connection.bindingId ||
          (!force && (job.nextAttempt ?? 0) > Date.now())) continue;
      const current = await readConnection();
      if (!current?.enabled || current.bindingId !== job.bindingId) break;

      try {
        const token = await accessToken(current);
        const chunkTotal = Math.ceil(job.rows.length / CHUNK_SIZE);
        for (let offset = 0; offset < job.rows.length; offset += CHUNK_SIZE) {
          await sendRows(current, token, job.rows.slice(offset, offset + CHUNK_SIZE), {
            batch_id: job.id,
            chunk_index: offset / CHUNK_SIZE + 1,
            chunk_total: chunkTotal,
          });
        }
      } catch (error) {
        await saveJob({ ...job, lastError: (error as Error).message, nextAttempt: Date.now() + 60_000 });
        if (error instanceof MsMallHttpError && [400, 422].includes(error.status)) continue;
        tokenCache = undefined;
        break;
      }
      await saveJob({ ...job, rows: [], sentAt: new Date().toISOString(), lastError: undefined });
    }
  })().finally(() => { activeFlush = undefined; });
  return activeFlush;
}
