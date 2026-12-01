import assert from 'node:assert/strict';
import test from 'node:test';
import { createPosSearchEnterHandler } from '../utils/posSearchEnter';

test('a numeric Enter submits once while the search is pending and ignores keyboard repeats', async () => {
    const handle = createPosSearchEnterHandler();
    const input = { value: '42424' } as HTMLInputElement;
    const event = {
        key: 'Enter',
        code: 'NumpadEnter',
        currentTarget: input,
        nativeEvent: { isComposing: false },
        repeat: false,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
    };
    const values: string[] = [];
    let finish!: () => void;
    const lookup = new Promise<void>(resolve => { finish = resolve; });
    const first = handle({ ...event }, async value => {
        values.push(value);
        await lookup;
        input.value = '';
    });

    const submit = async (value: string) => { values.push(value); };
    await handle({ ...event, key: 'NumpadEnter' }, submit);
    finish();
    await first;
    await handle({ ...event }, submit);
    input.value = '42424';
    await handle({ ...event, repeat: true }, submit);
    assert.deepEqual(values, ['42424']);

    await handle({ ...event, code: 'Enter' }, submit);
    assert.deepEqual(values, ['42424', '42424']);
});
