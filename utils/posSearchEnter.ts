export function isEnterKey(event: Pick<KeyboardEvent, 'key' | 'code'>): boolean {
    return event.key === 'Enter' || event.key === 'NumpadEnter' || event.code === 'NumpadEnter';
}

type SearchKeyEvent = Pick<KeyboardEvent, 'key' | 'code' | 'repeat' | 'defaultPrevented' | 'preventDefault'> & {
    currentTarget: HTMLInputElement;
    nativeEvent: Pick<KeyboardEvent, 'isComposing'>;
};

export function createPosSearchEnterHandler() {
    const pending = new WeakSet<HTMLInputElement>();

    return async (event: SearchKeyEvent, submit: (value: string) => Promise<void>) => {
        if (!isEnterKey(event) || event.defaultPrevented || event.nativeEvent.isComposing) return;
        event.preventDefault();

        const input = event.currentTarget;
        const value = input.value.trim();
        if (event.repeat || !value || pending.has(input)) return;

        pending.add(input);
        try {
            await submit(value);
        } finally {
            pending.delete(input);
        }
    };
}
