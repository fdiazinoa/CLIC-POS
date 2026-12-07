const tapSlop = 8;

type Contact = Pick<PointerEvent, 'pointerId' | 'pointerType' | 'isPrimary' | 'isTrusted' | 'button' | 'clientX' | 'clientY'>;
type Tap = { pointerId: number; row: HTMLElement; x: number; y: number };

export function createRetailPresentationTap() {
  let tap: Tap | null = null;
  let removeClickGuard: (() => void) | undefined;

  const cancel = () => { tap = null; };
  const withinSlop = (x: number, y: number, event: Pick<MouseEvent, 'clientX' | 'clientY'>) =>
    Math.hypot(event.clientX - x, event.clientY - y) <= tapSlop;

  return {
    begin(event: Contact, row: HTMLElement, prepared: boolean) {
      cancel();
      if (!prepared || !event.isTrusted || !event.isPrimary || event.button !== 0
          || (event.pointerType !== 'touch' && event.pointerType !== '')) return false;
      tap = { pointerId: event.pointerId, row, x: event.clientX, y: event.clientY };
      return true;
    },
    move(event: Contact) {
      if (tap?.pointerId === event.pointerId && !withinSlop(tap.x, tap.y, event)) cancel();
    },
    cancel,
    release(event: Contact, row: HTMLElement) {
      const start = tap;
      cancel();
      if (!start || !event.isTrusted || !event.isPrimary || start.pointerId !== event.pointerId
          || start.row !== row || !withinSlop(start.x, start.y, event)) return false;
      const bounds = row.getBoundingClientRect();
      return event.clientX >= bounds.left && event.clientX < bounds.right
        && event.clientY >= bounds.top && event.clientY < bounds.bottom;
    },
    guardFollowupClick(event: Contact, owner: Document) {
      removeClickGuard?.();
      const { clientX, clientY } = event;
      const clear = () => {
        owner.removeEventListener('click', click, true);
        owner.removeEventListener('pointerdown', clear, true);
        removeClickGuard = undefined;
      };
      const click = (event: MouseEvent) => {
        if (!event.isTrusted || event.detail === 0 || !withinSlop(clientX, clientY, event)) return;
        clear();
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      removeClickGuard = clear;
      owner.addEventListener('click', click, true);
      owner.addEventListener('pointerdown', clear, true);
    },
    dispose() {
      cancel();
      removeClickGuard?.();
    },
  };
}
