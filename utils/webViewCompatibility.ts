import { recoveryUuid } from '../services/recovery/RecoveryUuid';

export async function installWebViewCompatibility(): Promise<void> {
    if (typeof String.prototype.replaceAll !== 'function') {
        await import('core-js/modules/es.string.replace-all.js');
    }
    if (typeof Object.hasOwn !== 'function') {
        await import('core-js/modules/es.object.has-own.js');
    }
    if (typeof Array.prototype.at !== 'function') {
        await import('core-js/modules/es.array.at.js');
    }
    if (typeof globalThis.structuredClone !== 'function') {
        await import('core-js/modules/web.structured-clone.js');
    }

    const crypto = globalThis.crypto;
    if (typeof crypto?.randomUUID !== 'function' && typeof crypto?.getRandomValues === 'function') {
        const randomSource = { getRandomValues: crypto.getRandomValues.bind(crypto) };
        Object.defineProperty(crypto, 'randomUUID', {
            configurable: true,
            writable: true,
            value: () => recoveryUuid(randomSource),
        });
    }
}
