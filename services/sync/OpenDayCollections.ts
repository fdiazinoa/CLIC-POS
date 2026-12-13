import type { Collection } from '../../types';
import type { DatabaseAdapter } from '../db/DatabaseAdapter';
import { originalProvenance } from '../recovery/RecoveryRuntime';
import { resolveSyncTarget } from './SyncProfile';
import { openDayEnabled } from '../recovery/OpenDayFlag';

interface PendingCollection {
    id: string;
    scope: string;
    collectionId: string;
    closingDocument?: Collection;
}

const store = 'recoveryState';
const queueId = (scope: string, id: string) => JSON.stringify(['openDayCollection', scope, id]);

// Publish only an identity alongside the original. Never infer pending receipts
// from a historical or catalog row that happens to live in "collections".
export async function saveNewCollection(db: DatabaseAdapter, item: Collection,
    enabled = openDayEnabled() && resolveSyncTarget().kind === 'ERP_ACTIVE', context = originalProvenance) {
    if (!enabled) return db.saveDocument('collections', item);
    const { key: scope, terminalIds } = context();
    if (!terminalIds.includes(item.terminalId)) throw new Error('OPEN_DAY_RECEIPT_TERMINAL_MISMATCH');
    if (!db.saveDocumentsAtomically || !scope || (item as any)._posRecovery || item.zReportId) {
        throw new Error('OPEN_DAY_RECEIPT_STORAGE_UNAVAILABLE');
    }
    await db.saveDocumentsAtomically([
        { collectionName: 'collections', document: item, requireAbsent: true },
        { collectionName: store, document: { id: queueId(scope, item.id), scope, collectionId: item.id } },
    ], true);
}

// Closing removes the active row. Carry only unacknowledged documents across
// that deletion, locally, and drop the queue entry as soon as ERP confirms it.
export async function retainCollections(db: DatabaseAdapter, scope: string, items: Collection[]) {
    for (const item of items) {
        if ((item as any)._posRecovery) continue;
        const id = queueId(scope, item.id);
        const pending = await db.getDocument<PendingCollection>(store, id);
        if (!pending || pending.closingDocument) continue;
        if (!db.saveDocumentsAtomically) throw new Error('OPEN_DAY_RECEIPT_STORAGE_UNAVAILABLE');
        try {
            await db.saveDocumentsAtomically([{ collectionName: store, document: { ...pending, closingDocument: item },
                expectedDocument: JSON.stringify(pending) }]);
        } catch (error) {
            // The background sender can consume this entry during the CAS.
            if (await db.getDocument(store, id)) throw error;
        }
    }
}

export async function listPendingCollections(db: DatabaseAdapter, scope: string) {
    return (await db.getCollection<PendingCollection>(store)).filter(row =>
        row.scope === scope && row.collectionId && row.id === queueId(scope, row.collectionId));
}

export async function sendPendingCollections(db: DatabaseAdapter, scope: string,
    canContinue: () => boolean, push: (item: Collection) => Promise<unknown>) {
    for (const row of await listPendingCollections(db, scope)) {
        if (!canContinue()) return;
        const item = row.closingDocument || await db.getDocument<Collection>('collections', row.collectionId)
            || (await db.getDocument<PendingCollection>(store, row.id))?.closingDocument;
        if (!item || item.id !== row.collectionId || item.zReportId || (item as any)._posRecovery) {
            throw new Error('OPEN_DAY_RECEIPT_CONFLICT');
        }
        if (!canContinue()) return;
        await push(item);
        if (!canContinue()) return;
        await db.deleteDocument(store, row.id);
    }
}
