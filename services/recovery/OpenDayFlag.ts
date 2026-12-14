import { loadSyncProfile, resolveSyncTarget } from '../sync/SyncProfile';
import { readTerminalCredentialsSync } from '../sync/TerminalCredentialStore';

export const openDayEnabled = () => import.meta.env?.VITE_POS_OPEN_DAY_ENABLED === 'true';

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
