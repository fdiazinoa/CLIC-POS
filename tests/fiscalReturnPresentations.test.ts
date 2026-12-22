import test from 'node:test';
import assert from 'node:assert/strict';
import { returnFixture } from './fiscalReturnConsumerFixture';

for (const [factor, quantity] of [[1, 1], [12, 1], [12, .5]]) {
    test(`sealed E34 restores ${quantity} x ${factor} base units with a single posting after rollback`, async t => {
        const f = await returnFixture(undefined, true, undefined, undefined, factor === 1, { presentationFactor: factor });
        t.after(() => f.cleanup());
        let failed = false;
        f.fault.beforeRun = async (_sql, values) => {
            if (!failed && values[0] === 'inventoryLedger') {
                failed = true;
                throw Error('STOCK_WRITE_INTERRUPTED');
            }
        };
        await assert.rejects(f.run(quantity), /STOCK_WRITE_INTERRUPTED/);
        assert.equal(f.documents('inventoryLedger').length, 0);
        assert.equal(f.db.prepare('SELECT * FROM sync_outbox_v2').all().length, 0);
        const tx = await f.run(quantity);
        assert.equal(tx.ncfType, 'E34');
        assert.equal(tx.total, 10 * quantity);
        assert.deepEqual(tx.items[0].inventoryPresentation, { ...f.original.items[0].inventoryPresentation,
            commercialQuantity: quantity, baseQuantity: quantity * factor });
        assert.deepEqual(f.documents('inventoryLedger').map(row => row.qtyIn), [factor * quantity]);
        assert.equal(f.prepareCalls.length, 1);
        assert.equal(f.db.prepare('SELECT * FROM sync_outbox_v2').all().length, 2);
    });
}
for (const change of ['omit', 'master', 'factor']) {
    test(`sealed E34 rejects a mutated presentation at commit (${change})`, async t => {
        const f = await returnFixture(undefined, true, undefined, undefined, true, { presentationFactor: 12 });
        t.after(() => f.cleanup());
        f.setCommitTransform(tx => {
            const line = tx.items[0];
            if (change === 'omit') delete line.inventoryPresentation;
            if (change === 'master') line.inventoryPresentation!.masterRevision = 'b'.repeat(64);
            if (change === 'factor') Object.assign(line.inventoryPresentation!, {
                format: { ...line.inventoryPresentation!.format, factor: 2 }, baseQuantity: 2,
            });
            return tx;
        });
        await assert.rejects(f.run(), /SYNC_V3_RETAINED_LINE_CHANGED/);
        assert.equal(f.documents('inventoryLedger').length, 0);
        assert.equal(f.db.prepare('SELECT * FROM sync_outbox_v2').all().length, 0);
    });
}
