import type { DatabaseAdapter, DurableDocumentMutation } from '../db/DatabaseAdapter';
import type { CashMovement, Collection, Transaction } from '../../types';
import { isCashCollectionDocument } from '../../utils/zReportCollections';
import { RECOVERY_STATE } from './OriginalCapture';

const groups = ['transactions', 'cashMovements', 'collections'] as const;
type Group = typeof groups[number];
type Scope = { key: string; tenantId: string; terminalId: string; localId: string };
export type RestoredDay = { transactions: Transaction[]; cashMovements: CashMovement[]; collections: Collection[] };
type Source = { scope: () => Scope; fetch: () => Promise<any> };
const text = (value: unknown) => typeof value === 'string' && !!value.trim();

export function belongsToOpenDay(row: any, key: string): boolean {
    const mark = row?._posRecovery;
    return !!key && mark?.source === 'commercial-v1' && mark.scope === key && text(mark.snapshotId);
}

function validateRow(group: Group, row: any) {
    if (!text(row?.id) || row.zReportId || row.z_report_id || row._posRecovery ||
        !Number.isFinite(Date.parse(group === 'cashMovements' ? row.timestamp : row.date))) return false;
    if (group === 'transactions') {
        return Number.isFinite(row.total) && Array.isArray(row.items) && Array.isArray(row.payments)
            && row.payments.every((p: any) => Number.isFinite(p?.amount) && text(p.method));
    }
    if (group === 'cashMovements') return ['IN', 'OUT'].includes(row.type) && Number.isFinite(row.amount);
    return isCashCollectionDocument(row) && text(row.method)
        && row.allocations.every((a: any) => a?.collectionId === row.id && text(a.transactionId) && Number.isFinite(a.amount));
}

function decode(data: any, scope: Scope): RestoredDay {
    if (!scope.terminalId || !scope.tenantId || !scope.localId ||
        data?.scope?.terminalId !== scope.terminalId || data.scope.tenantId !== scope.tenantId) {
        throw Error('OPEN_DAY_SCOPE');
    }
    if (data.status === 'new' && groups.every(group => data[group] === undefined) && data.count === undefined)
        return { transactions: [], cashMovements: [], collections: [] };
    if (data.status !== 'ready' || !text(data.baselineId)) throw Error('OPEN_DAY_INCOMPLETE');
    const day: RestoredDay = { transactions: [], cashMovements: [], collections: [] };
    let count = 0;
    for (const group of groups) {
        if (!Array.isArray(data[group])) throw Error('OPEN_DAY_INCOMPLETE');
        const ids = new Set<string>();
        for (const row of data[group]) {
            if (!validateRow(group, row) || ids.has(row.id)) throw Error('OPEN_DAY_INVALID_DOCUMENT');
            ids.add(row.id);
            // The authenticated inbox owns the canonical terminal. Its old local alias can change on relink.
            day[group].push({
                ...row, terminalId: scope.localId, syncStatus: 'COMPLETED', _forceSyncReplay: false,
                _posRecovery: { source: 'commercial-v1', scope: scope.key, snapshotId: data.baselineId },
            });
            count++;
        }
    }
    if (count !== data.count) throw Error('OPEN_DAY_INCOMPLETE');
    return day;
}

// Legacy ERP catalogs also used "collections" for product groups.
async function empty(db: DatabaseAdapter) {
    for (const group of ['transactions', 'zReports', 'cashMovements', 'collections', 'transactionHistory', 'wallet_transactions']) {
        const rows = await db.getCollection(group);
        if (group === 'collections' ? rows.some(isCashCollectionDocument) : rows.length > 0) return false;
    }
    return true;
}

const running = new WeakMap<DatabaseAdapter, { key: string; task: Promise<RestoredDay | null> }>();
export function restoreOpenDay(db: DatabaseAdapter, source: Source) {
    const active = running.get(db);
    const key = source.scope().key;
    if (active) return active.key === key ? active.task : Promise.reject(new Error('OPEN_DAY_SCOPE'));
    const task = restore(db, source).finally(() => running.delete(db));
    running.set(db, { key, task });
    return task;
}

async function restore(db: DatabaseAdapter, source: Source): Promise<RestoredDay | null> {
    const scope = source.scope();
    const id = JSON.stringify(['commercialOpenDay', scope.key]);
    const check = () => {
        if (source.scope().key !== scope.key) throw Error('OPEN_DAY_SCOPE');
    };
    if (await db.getDocument(RECOVERY_STATE, id)) {
        check();
        return null;
    }
    const attemptId = JSON.stringify(['commercialOpenDayAttempt', scope.key]);
    const pending = await db.getDocument(RECOVERY_STATE, attemptId);
    if (!(await empty(db))) {
        if (pending) throw Error('OPEN_DAY_LOCAL_CONFLICT');
        return null;
    }
    check();
    if (!db.saveDocumentsAtomically) throw Error('OPEN_DAY_STORAGE');
    // A restart cannot turn a conflict during download into a normal offline boot.
    if (!pending) await db.saveDocumentsAtomically([{ collectionName: RECOVERY_STATE, document: { id: attemptId } }], true);
    check();
    const data = await source.fetch();
    check();
    if (data?.status === 'unavailable') throw Error('OPEN_DAY_NO_BASELINE');
    if (data?.status === 'disabled') throw Error('OPEN_DAY_DISABLED');
    const day = decode(data, scope);
    if (!(await empty(db))) throw Error('OPEN_DAY_LOCAL_CONFLICT');
    const writes: DurableDocumentMutation[] = groups.flatMap(collectionName =>
        day[collectionName].map(document => ({ collectionName, document })));
    writes.push({ collectionName: RECOVERY_STATE, document: { id, count: writes.length } });
    check();
    await db.saveDocumentsAtomically(writes, true);
    check();
    return day;
}
