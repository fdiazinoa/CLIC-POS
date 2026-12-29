import { loadSyncProfile, resolveSyncTarget } from '../sync/SyncProfile';
import { readTerminalCredentialsSync } from '../sync/TerminalCredentialStore';

// Use a direct Vite replacement so disabled builds omit the release marker.
const openDayMode = import.meta.env && import.meta.env.VITE_POS_OPEN_DAY_ENABLED === 'true'
    ? 'clic-pos:open-day:v1' : null;
export const openDayEnabled = () => openDayMode !== null;
if (openDayMode) Object.defineProperty(globalThis, '__CLIC_POS_OPEN_DAY__', { value: openDayMode });

export function openDayScope() {
    const profile = loadSyncProfile();
    const target = resolveSyncTarget(profile);
    const credentials = readTerminalCredentialsSync();
    const tenantId = credentials.erpTenantId || profile.erpTenantId || credentials.tenantId || '';
    const terminalId = target.kind === 'ERP_ACTIVE' ? target.terminalId || '' : '';
    const localId = profile.localTerminalId || terminalId;
    const key = JSON.stringify([target.baseUrl, tenantId, terminalId, localId]);
    return { key, tenantId, terminalId, localId };
}
