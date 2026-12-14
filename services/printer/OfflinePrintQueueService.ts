import { BusinessConfig } from '../../types';
import { db } from '../../utils/db';
import { PrinterRole, PrintRouterService } from './PrintRouterService';
import { PrintOutputError } from './PrintFeedback';
import { isPosSaleActive } from '../../utils/posSaleActivity';

export interface OfflinePrintQueueItem {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: 'PENDING' | 'SYNCING' | 'ERROR' | 'UNCONFIRMED';
  attempts: number;
  lastError?: string;
  role: PrinterRole;
  terminalId?: string;
  printerId?: string;
  jobType?: string;
  referenceId?: string;
  copies?: number;
  html?: string;
  escPosBase64?: string;
  zplBase64?: string;
  source?: string;
}

interface EnqueuePrintJobPayload {
  role: PrinterRole;
  terminalId?: string;
  printerId?: string;
  jobType?: string;
  referenceId?: string;
  copies?: number;
  html?: string;
  escPosBase64?: string;
  zplBase64?: string;
  source?: string;
}

const queueCollection = 'offline_print_queue';
let processing = false;
let lastDbNotReadyLogAt = 0;

const yieldToOperatorUi = (): Promise<void> =>
  new Promise(resolve => window.setTimeout(resolve, 0));

const isDbNotReadyError = (error: unknown): boolean => {
  const message = String((error as any)?.message || error || '').toLowerCase();
  return message.includes('db not connected') || message.includes('not connected');
};

const logDbNotReadyOnce = () => {
  const now = Date.now();
  if (now - lastDbNotReadyLogAt < 15000) return;
  lastDbNotReadyLogAt = now;
  console.info('🖨️ Offline print queue skipped: DB not connected yet.');
};

const getQueue = async (): Promise<OfflinePrintQueueItem[]> => {
  try {
    return ((await db.get(queueCollection as any)) as OfflinePrintQueueItem[]) || [];
  } catch (error) {
    if (isDbNotReadyError(error)) {
      logDbNotReadyOnce();
      return [];
    }
    throw error;
  }
};

const sortByCreatedAt = (items: OfflinePrintQueueItem[]): OfflinePrintQueueItem[] => {
  return [...items].sort((a, b) => {
    const timeA = new Date(a.createdAt || 0).getTime();
    const timeB = new Date(b.createdAt || 0).getTime();
    return timeA - timeB;
  });
};

const notifyWake = () => {
  window.dispatchEvent(new CustomEvent('offlinePrintQueueWake'));
};

const notifyProcessed = (item: OfflinePrintQueueItem) => {
  window.dispatchEvent(new CustomEvent('offlinePrintQueueProcessed', {
    detail: {
      referenceId: item.referenceId,
      source: item.source,
      role: item.role
    }
  }));
};

export const offlinePrintQueueService = {
  async enqueueJob(payload: EnqueuePrintJobPayload): Promise<OfflinePrintQueueItem> {
    if (payload.zplBase64 && (payload.role !== 'LABEL' || !payload.printerId || payload.html || payload.escPosBase64)) {
      throw new Error('El trabajo Zebra requiere una impresora de etiquetas y un único formato.');
    }
    if (!payload.html && !payload.escPosBase64 && !payload.zplBase64) {
      throw new Error('No hay contenido de impresion para encolar.');
    }

    const item: OfflinePrintQueueItem = {
      id: `OPQ-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'PENDING',
      attempts: 0,
      role: payload.role,
      terminalId: payload.terminalId,
      printerId: payload.printerId,
      jobType: payload.jobType,
      referenceId: payload.referenceId,
      copies: payload.copies,
      html: payload.html,
      escPosBase64: payload.escPosBase64,
      zplBase64: payload.zplBase64,
      source: payload.source
    };

    await db.saveDocument(queueCollection as any, item as any);
    notifyWake();
    return item;
  },

  async getPendingCount(): Promise<number> {
    const queue = await getQueue();
    return queue.filter(item => item.status === 'PENDING' || item.status === 'ERROR' || item.status === 'SYNCING' || item.status === 'UNCONFIRMED').length;
  },

  async processPendingQueue(config: BusinessConfig): Promise<{ processed: number; failed: number; pending: number }> {
    if (processing) {
      const pending = await this.getPendingCount();
      return { processed: 0, failed: 0, pending };
    }

    processing = true;

    let processed = 0;
    let failed = 0;

    try {
      const queue = sortByCreatedAt(await getQueue());

      for (const item of queue) {
        if (isPosSaleActive()) break;
        if (!(item.status === 'PENDING' || item.status === 'ERROR' || item.status === 'SYNCING')) continue;
        if (item.zplBase64 && item.status === 'SYNCING') {
          // A previous process could have sent this job before exiting.
          const unconfirmedItem: OfflinePrintQueueItem = {
            ...item, status: 'UNCONFIRMED', updatedAt: new Date().toISOString(),
            lastError: new PrintOutputError('ZPL_USB_WRITE_UNCERTAIN').message,
          };
          await db.saveDocument(queueCollection as any, unconfirmedItem as any);
          failed += 1;
          continue;
        }

        const workingItem: OfflinePrintQueueItem = {
          ...item,
          status: 'SYNCING',
          attempts: Math.max(0, Number(item.attempts || 0)) + 1,
          updatedAt: new Date().toISOString(),
          lastError: undefined
        };

        await db.saveDocument(queueCollection as any, workingItem as any);

        let zplSent = false;
        try {
          let printed = false;

          if (workingItem.zplBase64) {
            await PrintRouterService.routeAndPrintZpl(config, workingItem.printerId || '', workingItem.zplBase64);
            zplSent = true;
            printed = true;
          } else if (workingItem.escPosBase64) {
            printed = await PrintRouterService.routeAndPrintEscPos({
              config,
              role: workingItem.role,
              terminalId: workingItem.terminalId,
              jobType: workingItem.jobType,
              referenceId: workingItem.referenceId,
              copies: workingItem.copies,
              preferredPrinterId: workingItem.printerId,
              escPosBase64: workingItem.escPosBase64
            });
          }

          if (!printed && !workingItem.zplBase64 && workingItem.html) {
            printed = await PrintRouterService.routeAndPrintHtml({
              config,
              role: workingItem.role,
              terminalId: workingItem.terminalId,
              jobType: workingItem.jobType,
              referenceId: workingItem.referenceId,
              copies: workingItem.copies,
              preferredPrinterId: workingItem.printerId,
              html: workingItem.html
            });
          }

          if (!printed) {
            throw new Error('Impresora no disponible o fuera de rango.');
          }

          await db.deleteDocument(queueCollection as any, workingItem.id);
          if (zplSent) {
            try {
              notifyProcessed(workingItem);
            } catch (notificationError) {
              // A completed USB send and queue removal must not become a new queued job.
              console.warn('No se pudo notificar el envío de la etiqueta Zebra.', notificationError);
            }
          } else {
            notifyProcessed(workingItem);
          }
          processed += 1;
        } catch (error: any) {
          const zplUncertain = error instanceof PrintOutputError && error.code === 'ZPL_USB_WRITE_UNCERTAIN';
          const failedItem: OfflinePrintQueueItem = {
            ...workingItem,
            status: workingItem.zplBase64 && (zplSent || zplUncertain) ? 'UNCONFIRMED' : 'ERROR',
            updatedAt: new Date().toISOString(),
            lastError: zplSent
              ? 'El trabajo se envió a la Zebra, pero el POS no pudo cerrar la cola. Comprueba la salida antes de reimprimir.'
              : String(error?.message || error || 'Error de impresión')
          };

          await db.saveDocument(queueCollection as any, failedItem as any);
          failed += 1;
        }

        await yieldToOperatorUi();
      }
    } catch (error) {
      if (isDbNotReadyError(error)) {
        logDbNotReadyOnce();
        return { processed, failed, pending: 0 };
      }
      throw error;
    } finally {
      processing = false;
    }

    const pending = await this.getPendingCount();
    return { processed, failed, pending };
  }
};
