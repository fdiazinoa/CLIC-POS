import type { AbsoluteFiscalRecoveryCandidate } from '../db/AbsoluteFiscalRecoveryStore';
import { ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID, ABSOLUTE_FISCAL_OFFLINE_NCF } from './AbsoluteFiscalRecoveryIdentity';

const verificationKey: JsonWebKey = {
    kty: 'EC', crv: 'P-256', x: 'PPj3NRC9cB9b_qf-pyyqiIiZ5djDnExjJoXR1DSP2hE', y: 'jsTADuDlmNgKa0LKiuoNvwbcRMeDVImPPJp0cSJTdos',
};

/** Field order is part of the one-time support signature format. */
export function absoluteFiscalConfirmationBytes(candidate: AbsoluteFiscalRecoveryCandidate, checkedAtMs: number) {
    const { checkoutId, transactionId, operationId, authorizationId, allocationId, ncf, snapshotHash } = candidate;
    return new TextEncoder().encode(JSON.stringify({
        purpose: 'ABSOLUTE_FISCAL_RECOVERY_V2', checkoutId, transactionId, operationId, authorizationId, allocationId, ncf,
        snapshotHash, checkedAtMs, erpAbsence: true, msellerHttp: 404,
    }));
}

export function absoluteFiscalOfflineConfirmationBytes(candidate: AbsoluteFiscalRecoveryCandidate, checkedAtMs: number) {
    const { checkoutId, transactionId, operationId, authorizationId, allocationId, ncf, snapshotHash } = candidate;
    return new TextEncoder().encode(JSON.stringify({
        purpose: 'ABSOLUTE_FISCAL_RECOVERY_OFFLINE_73896D01_V1', checkoutId, transactionId, operationId, authorizationId, allocationId, ncf,
        snapshotHash, checkedAtMs, erpAbsence: true, supervisorConfirmedUnpaid: true, providerConsulted: false,
    }));
}

export function verifyAbsoluteFiscalConfirmation(candidate: AbsoluteFiscalRecoveryCandidate, confirmation: string, key: JsonWebKey = verificationKey): Promise<boolean> {
    if (candidate.checkoutId === ABSOLUTE_FISCAL_OFFLINE_CHECKOUT_ID) {
        if (candidate.ncf !== ABSOLUTE_FISCAL_OFFLINE_NCF) return Promise.resolve(false);
        return verifySignedConfirmation(/^offline\.(\d{13})\.([a-f0-9]{128})$/.exec(confirmation), key,
            checkedAtMs => absoluteFiscalOfflineConfirmationBytes(candidate, checkedAtMs));
    }
    return verifySignedConfirmation(/^(\d{13})\.([a-f0-9]{128})$/.exec(confirmation), key,
        checkedAtMs => absoluteFiscalConfirmationBytes(candidate, checkedAtMs));
}

async function verifySignedConfirmation(match: RegExpExecArray | null, key: JsonWebKey, bytes: (checkedAtMs: number) => Uint8Array<ArrayBuffer>): Promise<boolean> {
    if (!match) return false;
    const checkedAtMs = Number(match[1]);
    const elapsed = Date.now() - checkedAtMs;
    if (elapsed > 10 * 60_000 || elapsed < -60_000) return false;
    const signature = Uint8Array.from(match[2].match(/../g)!, hex => Number.parseInt(hex, 16));
    try {
        const publicKey = await crypto.subtle.importKey('jwk', key, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, signature, bytes(checkedAtMs));
    } catch { return false; }
}
