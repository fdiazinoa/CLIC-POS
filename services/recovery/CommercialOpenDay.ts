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

// A relinked POS can use a local code while its Z report uses the ERP UUID.
// Never add that code to the alias set for unrelated local operations.
export function openDayMemberForTerminal(scope: Scope | null, terminalId: string) {
    return (row: unknown) => !!scope && !!terminalId &&
        (scope.terminalId === terminalId || scope.localId === terminalId) &&
        belongsToOpenDay(row, scope.key);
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

const pendingStatuses = new Set(['FAILED','DEAD_LETTER','RECEIVED','PROCESSING','APPLY_PENDING','STAGED']);
function pendingByDocument(data: any) {
    const pending = new Map<string,string>();
    if (data?.status === 'new' && data.pendingApplication === undefined) return pending;
    if (!Array.isArray(data?.pendingApplication)) throw Error('OPEN_DAY_INCOMPLETE');
    for (const item of data.pendingApplication) {
        const key = JSON.stringify([item?.group,item?.id]);
        if (!groups.includes(item?.group) || !text(item.id) || !pendingStatuses.has(item.status) || pending.has(key))
            throw Error('OPEN_DAY_INCOMPLETE');
        pending.set(key,item.status);
    }
    return pending;
}

export function needsErpCheck(row: any, transaction: boolean): boolean {
    const mark = row?._posRecovery;
    return mark?.source === 'commercial-v1' && (transaction ? pendingStatuses.has(mark.erpStatus) : ['FAILED','DEAD_LETTER'].includes(mark.erpStatus));
}

export function openDayErrorMessage(error: unknown) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'OPEN_DAY_NO_BASELINE') return 'Falta el primer cierre Z de referencia confirmado en el ERP. Solicita la revisión de la jornada anterior.';
    if (code === 'OPEN_DAY_DISABLED') return 'La recuperación de jornada está desactivada en el ERP. Solicita su activación.';
    if (code === 'OPEN_DAY_LOCAL_CONFLICT') return 'Hay operaciones locales durante la recuperación. Conserva la base y solicita una revisión antes de continuar.';
    if (/OPEN_DAY_SCOPE|ERP_TARGET_REQUIRED|DEVICE_TOKEN|BINDING|: 401/.test(code)) return 'El ERP no pudo validar la identidad de esta caja. Revisa su autorización y vinculación.';
    if (/: 403|ERP_ACTIVE_REQUIRED/.test(code)) return 'El ERP denegó el acceso a la jornada. Comprueba que la caja esté autorizada y activa en el ERP.';
    if (/OPEN_DAY_INCOMPLETE|OPEN_DAY_INVALID_DOCUMENT|: 409/.test(code)) return 'El ERP no pudo confirmar todos los documentos o cierres de la jornada. Solicita una revisión sin borrar la base.';
    if (code === 'OPEN_DAY_STORAGE') return 'No se pudo guardar la jornada en este equipo. Revisa el almacenamiento local.';
    if (/: 5[0-9]{2}|: 404/.test(code)) return 'El servicio de recuperación de jornada del ERP no está disponible. Reintenta en unos minutos.';
    if (/fetch|offline|network|timeout|aborted/i.test(code)) return 'No se pudo conectar con el ERP. Comprueba la conexión a internet y reintenta.';
    return 'No se pudo completar la recuperación de la jornada. Conserva la base local y solicita una revisión.';
}

function decode(data: any, scope: Scope): RestoredDay {
    if (data?.status === 'unavailable') throw Error(data.reason === 'INCONSISTENT' ? 'OPEN_DAY_INCOMPLETE' : 'OPEN_DAY_NO_BASELINE');
    if (data?.status === 'disabled') throw Error('OPEN_DAY_DISABLED');
    const pending = pendingByDocument(data);
    if (!scope.terminalId || !scope.tenantId || !scope.localId ||
        data?.scope?.terminalId !== scope.terminalId || data.scope.tenantId !== scope.tenantId) {
        throw Error('OPEN_DAY_SCOPE');
    }
    if (data.status === 'new' && !pending.size && groups.every(group => data[group] === undefined) && data.count === undefined)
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
            const key = JSON.stringify([group,row.id]);
            const erpStatus = pending.get(key);
            pending.delete(key);
            // The authenticated inbox owns the canonical terminal. Its old local alias can change on relink.
            day[group].push({
                ...row, terminalId: scope.localId, syncStatus: erpStatus ? 'BLOCKED_FUNCTIONAL' : 'COMPLETED', _forceSyncReplay: false,
                _posRecovery: { source: 'commercial-v1', scope: scope.key, snapshotId: data.baselineId, ...(erpStatus ? { erpStatus } : {}) },
            });
            count++;
        }
    }
    if (pending.size || count !== data.count) throw Error('OPEN_DAY_INCOMPLETE');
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

// Only the batch built by restore() can use the insert-only native import.
// A persisted or downloaded _posRecovery property cannot grant write authority.
const imports = new WeakSet<DurableDocumentMutation[]>();
export function isOpenDayImport(batch: DurableDocumentMutation[]) {
    return imports.has(batch);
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
    const day = decode(data, scope);
    if (!(await empty(db))) throw Error('OPEN_DAY_LOCAL_CONFLICT');
    const writes: DurableDocumentMutation[] = groups.flatMap(collectionName =>
        day[collectionName].map(document => ({ collectionName, document })));
    writes.push({ collectionName: RECOVERY_STATE, document: { id, count: writes.length } });
    check();
    imports.add(writes);
    try {
        await db.saveDocumentsAtomically(writes, true);
    } finally {
        imports.delete(writes);
    }
    check();
    return day;
}

// Read-only. A failed sale or its payment must not disappear behind an applied Z.
export async function checkRecoveredClose(day: RestoredDay, source: Source) {
    const affected = groups.flatMap(group => day[group].filter(row => needsErpCheck(row,group === 'transactions')).map(row => ({group,row})));
    if (!affected.length) return;
    const scope = source.scope();
    const data = await source.fetch();
    if (source.scope().key !== scope.key || !Array.isArray(data?.pendingApplication)) throw Error('OPEN_DAY_INCOMPLETE');
    const current = decode(data,scope);
    for (const {group,row} of affected) {
        const live = current[group].find(item => item.id === row.id);
        if (!live || !belongsToOpenDay(row,scope.key) || (row as any)._posRecovery.snapshotId !== data.baselineId)
            throw Error('OPEN_DAY_INCOMPLETE');
        if ((live as any)._posRecovery.erpStatus) throw Error('OPEN_DAY_PENDING_APPLICATION');
    }
}
