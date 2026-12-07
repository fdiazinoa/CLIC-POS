import assert from 'node:assert/strict';
import test from 'node:test';
import { createRetailPresentationTap } from '../utils/retailPresentationTap';

function contact(change: Partial<PointerEvent> = {}) {
  return { pointerId: 1, pointerType: 'touch', isPrimary: true, isTrusted: true,
    button: 0, clientX: 50, clientY: 20, ...change };
}

const row = { getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 40 }) } as HTMLElement;

test('only a prepared Android tap on the same result can open the picker on release', () => {
  const tap = createRetailPresentationTap();

  for (const event of [contact(), contact({pointerType:''})]) {
    assert.equal(tap.begin(event, row, true), true);
    assert.equal(tap.release(event, row), true);
    assert.equal(tap.release(event, row), false);
  }

  for (const event of [contact({pointerType:'mouse'}), contact({isPrimary:false}), contact({isTrusted:false})]) {
    assert.equal(tap.begin(event, row, true), false);
    assert.equal(tap.release(event, row), false);
  }

  assert.equal(tap.begin(contact(), row, false), false);
  assert.equal(tap.release(contact(), row), false);
  tap.begin(contact(), row, true);
  tap.move(contact({clientY:30}));
  assert.equal(tap.release(contact(), row), false);
  tap.begin(contact(), row, true);
  tap.cancel();
  assert.equal(tap.release(contact(), row), false);
  tap.begin(contact(), row, true);
  tap.begin(contact({pointerId:2,isPrimary:false}), row, true);
  assert.equal(tap.release(contact(), row), false);
  tap.begin(contact({clientY:38}), row, true);
  assert.equal(tap.release(contact({clientY:41}), row), false);
});

test('a compatibility click cannot confirm an option, while a fresh tap or keyboard can', () => {
  const tap = createRetailPresentationTap();
  const listening = new Map<string, (event: MouseEvent) => void>();
  const doc = {
    addEventListener: (kind: string, handler: (event: MouseEvent) => void) => listening.set(kind, handler),
    removeEventListener: (kind: string) => listening.delete(kind),
  } as unknown as Document;

  let stopped = 0;
  const dispatchClick = (detail: number, x = 50, trusted = true) => listening.get('click')?.({
    clientX: x, clientY: 20, isTrusted: trusted, detail,
    preventDefault: () => {},
    stopImmediatePropagation: () => { stopped++; },
  } as unknown as MouseEvent);

  tap.guardFollowupClick(contact(), doc);
  dispatchClick(0);
  dispatchClick(1, 120);
  dispatchClick(1, 50, false);
  assert.equal(stopped, 0);
  dispatchClick(1);
  assert.equal(stopped, 1);
  assert.equal(listening.size, 0);

  tap.guardFollowupClick(contact(), doc);
  listening.get('pointerdown')?.({} as MouseEvent);
  dispatchClick(1);
  assert.equal(stopped, 1);
  tap.guardFollowupClick(contact(), doc);
  tap.dispose();
  assert.equal(listening.size, 0);
});
