import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/closePreparationSQLite';
import { saveNewCollection, sendPendingCollections, retainCollections, listPendingCollections } from '../services/sync/OpenDayCollections';
import type { Collection } from '../types';

const scope = 'erp-A';
const context = () => ({ key: scope, terminalId: 'T1', terminalIds: ['T1'] });
const receipt: Collection = { id: 'RC-1', displayId: 'RC-101', terminalId: 'T1', method: 'CASH',
    userId: 'U', userName: 'operator', customerId: 'C', customerName: 'customer', date: '2026-12-13T00:00:00Z',
    totalAmount: 300, allocations: [], syncStatus: 'PENDING' };

test('only a new receipt queues its identity, never a catalog, restored, disabled or historical record', async () => {
    const f = fixture(), { db } = f.open();
    try {
        await saveNewCollection(db, { ...receipt, id: 'old' }, false);
        await db.saveDocument('collections', { id: 'catalog' });
        await assert.rejects(saveNewCollection(db, { ...receipt, _posRecovery: {} } as Collection, true, context));
        await saveNewCollection(db, receipt, true, context);
        assert.equal((await listPendingCollections(db, scope)).length, 1);
        assert.equal((await listPendingCollections(db, scope))[0].closingDocument, undefined);
        assert.equal((await listPendingCollections(db, 'other')).length, 0);
        await sendPendingCollections(db, scope, () => false, async () => assert.fail());
        const sent: Collection[] = [];
        await sendPendingCollections(db, scope, () => true, async item => sent.push(item));
        await retainCollections(db, scope, [receipt]);
        assert.deepEqual(sent, [receipt]);
        assert.deepEqual(await listPendingCollections(db, scope), []);
    } finally { f.close(); }
});

test('offline Z and restart keep only pending receipts, lost ACK retries the same document', async () => {
    const f = fixture();
    let { db } = f.open();
    try {
        await saveNewCollection(db, receipt, true, context);
        await assert.rejects(sendPendingCollections(db, scope, () => true, async () => { throw Error('lost'); }));
        await retainCollections(db, scope, [receipt]);
        await db.deleteDocument('collections', receipt.id);
        db = f.restart().db;
        const sent: Collection[] = [];
        await sendPendingCollections(db, scope, () => true, async item => sent.push(item));
        await sendPendingCollections(db, scope, () => true, async () => assert.fail());
        assert.deepEqual(sent, [receipt]);
        assert.deepEqual(await listPendingCollections(db, scope), []);
        assert.equal(await db.getDocument('collections', receipt.id), null);
    } finally { f.close(); }
});

test('failed queue write rolls back the new collection', async () => {
    const f = fixture(), { db } = f.open();
    try {
        f.failOnCollection('recoveryState');
        await assert.rejects(saveNewCollection(db, receipt, true, context), /disk failed/);
        assert.equal(await db.getDocument('collections', receipt.id), null);
    } finally { f.close(); }
});
