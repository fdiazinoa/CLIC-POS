import { assertInventoryRead, commitInventoryRead, crossedAck, inventoryReadGeneration } from './inventoryAckFence';
import { readInventoryNet } from './inventoryOpening';
import { isNativeAndroidRuntime } from './erpBaseUrl';
import type { InventoryLedgerEntry, ProductStock } from '../types';
import { preserveErpLoyaltyFromLegacyConfig, readErpLoyaltyPolicyVersion, setErpLoyaltyBindingStoreId, withErpLoyaltyConfigWrite } from './loyaltyConfigAuthority';
import { receivePosSecurityV2 } from '../services/sync/PosSecurityV2Sync';
import { resolveStoredErpTenantIdentity } from './tenantIdentityStorage';
import { usesLargeMasterSyncV3Authority } from '../services/sync/LargeMasterSyncV3Authority';
import { syncPolicy } from '../services/sync/SyncProfile';
import { fetchLargeMasterSyncV3ConfigSnapshot } from '../services/sync/LargeMasterSyncV3ConfigDownload';
import { isSyncFeatureEnabled } from '../services/sync/SyncFeatureFlags';
import type { ConfigPushInventoryAckDisposition, ConfigPushInventoryReceipt } from '../services/db/DatabaseAdapter';
import { assertLargeMasterSyncV3ConfigWriteDestinations, assertLargeMasterSyncV3IncomingConfigMasters
} from '../services/sync/LargeMasterSyncV3ConfigPayload';
import { normalizeErpSyncApiBase, resolveErpSyncApiBase } from './erpBaseUrl';
import { extractErpRegisterAuth, resolveNormalizedRegisterDeviceToken } from '../services/sync/erpRegisterResponse';
import {
    CanonicalErpTerminalIdError,
    normalizeCanonicalErpTerminalId,
    resolveCanonicalErpTerminalId,
} from '../services/sync/terminalIdentity';
import { getSyncDeviceToken, persistSyncDeviceToken } from '../services/sync/deviceToken';
import {
    buildTerminalSyncAuthHeaders,
    clearStoredSyncToken,
    readTerminalCredentialsSync,
    saveTerminalCredentialsSync,
} from '../services/sync/TerminalCredentialStore';
import {
    setCatalogDiagnosticStatus,
    setSalesPushDiagnosticStatus,
    setSyncAuthDiagnosticStatus,
    setTerminalBindingDiagnosticStatus,
} from '../services/sync/SyncErrorDiagnostic';
import { extractTerminalConfigRequestedScopes } from './terminalConfigPushScopes';
import {
    applyTerminalConfigSnapshot,
    mergeTerminalConfigSnapshots,
    normalizeFiscalAllocation,
    normalizeFiscalRange,
    sanitizeFiscalConfigSecrets,
    sanitizeTerminalSnapshotFiscalSecrets,
} from './terminalConfigSnapshot';
import { db } from './db';
import { captureLargeMasterSyncV3ConfigRefreshAuthorityFromStore, type V3ConfigRefreshAuthority } from '../services/sync/LargeMasterSyncV3ConfigRefreshAuthority';
import { recordConfigPushNativeDiagnostic } from '../services/sync/ConfigPushNativeDiagnostic';
import { dbAdapter } from '../services/db';
import { DEFAULT_TERMINAL_DOCUMENT_ASSIGNMENTS } from '../constants';
import { getDefaultRoleConfig, normalizeDeviceRoleValue, resolveDeviceRoleValue } from './deviceRoleHelpers';
import { resolveOrderTakerContract } from './orderTakerPolicy';
import { resolveDeviceProfile, toDeviceProfileContract } from './deviceProfile';
import {
    POS_SYNC_CAPABILITY_VERSIONS,
    VARIANT_PROMOTIONS_CAPABILITY,
} from './syncCapabilities';
import {
    ERP_CONFIG_PUSH_V2_DOMAIN_COLLECTIONS,
    ERP_CONFIG_PUSH_V2_DOMAINS,
    type ErpMasterDomain,
} from '../services/sync/ErpMasterSyncContract';
import {
    DEVICE_SUPERSEDED_MESSAGE,
    dispatchDeviceRevoked,
    isDeviceSupersededError,
    persistLocalDeviceId,
    resolveLocalDeviceId,
} from './deviceRevocation';
import {
    AuthLevel,
    BusinessConfig,
    ErpLoyaltyPolicyVersion,
    DeviceRole,
    DeviceRoleConfig,
    type Product,
    TerminalConfig,
    TerminalConfigSnapshot,
} from '../types';
import { authenticatedActivityTracker } from '../services/sync/AuthenticatedActivityTracker';
import { syncMetrics } from '../services/sync/SyncMetrics';
import { persistMasterNumberRangesFromSnapshot } from '../services/sync/MasterNumberRangeService';
import { extractMasterNumberRanges } from '../services/sync/masterNumberRangeContract';
import {
    applyAuthoritativeProductTaxes,
    normalizeErpTaxDefinition,
} from './erpFiscalCatalogSync';
import { productImageCacheService } from '../services/sync/ProductImageCacheService';

type TenantIdentity = {
    tenantId?: string | null;
    tenantSlug?: string | null;
    tenantEmail?: string | null;
};

const getStoredTenantIdentity = (): TenantIdentity => resolveStoredErpTenantIdentity(localStorage);

type SyncActivationState = {
    tenant_id?: string | null;
    company_ref?: string | null;
    mode?: string | null;
    erp_enabled?: boolean;
    billing_status?: string | null;
    kill_switch_active?: boolean;
    terminal_active?: boolean;
    reason?: string | null;
};

type SyncTerminalRecord = {
    id: string;
    tenant_id?: string | null;
    company_id?: string | null;
    company_name?: string | null;
    store_id?: string | null;
    store_name?: string | null;
    device_id: string;
    name: string;
    last_seen?: string | null;
    ip_address?: string | null;
    app_version?: string | null;
    pending_events?: number;
    status?: string | null;
};

type SyncBootstrapResponse = {
    status: string;
    activation?: SyncActivationState | null;
    terminal?: SyncTerminalRecord | null;
};

type SyncRegisterResponse = {
    status: string;
    action?: string;
    activation?: SyncActivationState | null;
    terminal?: SyncTerminalRecord | null;
    terminalId?: string | null;
    erpTerminalId?: string | null;
    deviceToken?: string | null;
    device_token?: string | null;
    syncToken?: string | null;
    sync_token?: string | null;
    auth?: Record<string, unknown> | null;
    syncHeaders?: Record<string, unknown> | null;
    profile?: Record<string, unknown> | null;
    syncProfile?: Record<string, unknown> | null;
    incomingProfile?: Record<string, unknown> | null;
};

type SyncHeartbeatResponse = {
    status: string;
    activation?: SyncActivationState | null;
    terminal?: SyncTerminalRecord | null;
};

type SyncOutboxEvent = {
    id: string;
    event_type: string;
    payload?: Record<string, unknown> | null;
    status?: string;
    created_at?: string;
};

type ConfigPushV2Payload = {
    contract_version?: number;
    snapshot_id?: string;
    version_hash?: string;
    versions?: Record<string, unknown>;
    scopes?: unknown;
    terminal_id?: string;
    terminalId?: string;
    tenant_id?: string;
    tenantId?: string;
    created_at?: string;
};

type ConfigPushV2State = {
    bindingKey?: string;
    versionHash: string | null;
    domainVersions: Record<string, number>;
    appliedAt?: string | null;
    inFlight?: {
        owner?: string | null;
        eventId: string;
        snapshotId: string;
        versionHash: string;
        scopes: string[];
        attempts: number;
        lastError: string | null;
        updatedAt: string;
    } | null;
};

type ConfigSnapshotResponse = {
    status?: string;
    snapshot_id?: string;
    version_hash?: string;
    versions?: Record<string, unknown>;
    scopes?: unknown;
    domains?: Record<string, unknown>;
    tenant_id?: string;
    tenantId?: string;
    terminal_id?: string;
    terminalId?: string;
};

type SyncOutboxPullResponse = {
    status: string;
    events?: SyncOutboxEvent[];
    count?: number;
};

type SyncOutboxAckResponse = {
    status: string;
    outbox_id: string;
    applied_status: 'APPLIED' | 'FAILED';
};

type RuntimeDeviceInfo = {
    versionName?: string | null;
    localIp?: string | null;
    localIps?: string[] | null;
};

type SyncRequestError = Error & {
    status?: number;
    code?: string | null;
    payload?: any;
    retryable?: boolean;
    retryAfterMs?: number;
};

type EnsureLifecycleParams = {
    deviceId: string;
    terminalId: string;
    localTerminalId?: string | null;
    terminalName?: string | null;
    isPrimary?: boolean;
    pendingEvents?: number;
    companyId?: string | null;
    storeId?: string | null;
};

type SyncTerminalSnapshot = {
    terminal_id?: string | null;
    terminal_name?: string | null;
    device_id?: string | null;
    role?: string | null;
    masters?: Record<string, unknown> | null;
    config?: Record<string, unknown> | null;
    resolved?: Record<string, unknown> | null;
};

const SYNC_API_URL_STORAGE_KEY = 'CLIC_ERP_SYNC_URL';
const SYNC_BINDING_TENANT_KEY = 'clic_erp_sync_tenant_id';
const SYNC_BINDING_TERMINAL_KEY = 'clic_erp_sync_terminal_id';
const SYNC_BINDING_LOCAL_TERMINAL_KEY = 'clic_erp_sync_local_terminal_id';
const SYNC_BINDING_TERMINAL_NAME_KEY = 'clic_erp_sync_terminal_name';
const SYNC_BINDING_COMPANY_KEY = 'clic_erp_sync_company_id';
const SYNC_BINDING_STORE_KEY = 'clic_erp_sync_store_id';
const SYNC_BINDING_LAST_SEEN_KEY = 'clic_erp_sync_last_seen';
const SYNC_BINDING_STATUS_KEY = 'clic_erp_sync_status';
const SYNC_BINDING_TERMINAL_UUID_KEY = 'clic_erp_sync_terminal_uuid';
const ERP_FULL_BOOTSTRAP_REQUIRED_KEY = 'clic_erp_sync_full_bootstrap_required';
const ERP_FULL_BOOTSTRAP_REASON_KEY = 'clic_erp_sync_full_bootstrap_reason';
export const ERP_FULL_BOOTSTRAP_REQUIRED_EVENT = 'clic-pos-erp-full-bootstrap-required';
const TERMINAL_CONFIG_RESTART_NOTICE_KEY = 'clic_pos_terminal_config_restart_notice';
const TERMINAL_CONFIG_PENDING_SNAPSHOT_KEY = 'clic_pos_terminal_config_pending_snapshot';
const CONFIG_PUSH_V2_STATE_KEY = 'clic_pos_config_push_v2_state';
const CONFIG_PUSH_V2_FLAG_KEY = 'CONFIG_PUSH_V2_ENABLED';
const CONFIG_PUSH_V2_CAPABILITY = 'CONFIG_PUSH_V2';
const CONFIG_PUSH_V2_SUPPORTED_SCOPES = ERP_CONFIG_PUSH_V2_DOMAINS;
const CONFIG_PUSH_V2_DOMAIN_COLLECTIONS = ERP_CONFIG_PUSH_V2_DOMAIN_COLLECTIONS;

type ConfigPushV2CollectionWrite = {
    collection: string;
    value: unknown;
};

type ConfigPushV2RollbackJournal = Map<string, unknown>;

let outboxProcessingPromise: Promise<{ processed: number; applied: number; failed: number } | null> | null = null;
let heartbeatRequestPromise: Promise<SyncHeartbeatResponse | null> | null = null;

export const ERP_SYNC_LIFECYCLE_REQUEST_TIMEOUT_MS = 15_000;

const normalizeOptional = (value?: string | null) => (typeof value === 'string' ? value.trim() : '');
const asObject = <T extends Record<string, unknown>>(value: unknown): T =>
    (value && typeof value === 'object' && !Array.isArray(value) ? value as T : {} as T);
const asStringList = (value: unknown) => (
    Array.isArray(value)
        ? value.map((entry) => normalizeOptional(String(entry || ''))).filter(Boolean)
        : []
);
const normalizeAllowedModules = (value: unknown): string[] => (
    asStringList(value).map((moduleName) => (
        moduleName === '*'
            ? '*'
            : moduleName.toLowerCase()
    ))
);

const normalizeActivationMode = (value?: string | null) => normalizeOptional(value).toUpperCase();
const normalizeActivationReason = (value?: string | null) => normalizeOptional(value).toUpperCase();
const normalizeActivationBillingStatus = (value?: string | null) => normalizeOptional(value).toUpperCase();

const compactErrorDetail = (value: unknown): string => {
    const raw = value instanceof Error ? value.message : String(value || 'Error procesando evento ERP outbox');
    return raw.replace(/token=[^\s,]+/gi, 'token=[redacted]').slice(0, 240);
};

const configPushV2Log = (eventName: string, details: Record<string, unknown>) => {
    recordConfigPushNativeDiagnostic(eventName, details);
    const safeDetails = { ...details };
    delete safeDetails.payload;
    delete safeDetails.headers;
    delete safeDetails.token;
    console.info(eventName, safeDetails);
};

// Keep only event IDs, never credentials. A pending download is not evidence
// of a local commit, so legacy inFlight entries alone must never send APPLIED.
const configAckKey = () => {
    const { tenantId, companyId, storeId, terminalId, terminalUuid } = getStoredErpSyncBinding();
    const deviceId = resolveLocalDeviceId();
    const base = getSyncApiBase();
    if (!tenantId || !terminalId || !deviceId || !base) return null;
    return 'clic_pos_config_acks:' + JSON.stringify([base, tenantId, companyId, storeId, terminalId, terminalUuid, deviceId]);
};

const pendingConfigAcks = (key: string | null): string[] => {
    if (!key) return [];
    let ids: unknown;
    try {
        ids = JSON.parse(localStorage.getItem(key) || '[]');
    } catch {
        return [];
    }
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.length > 0)) {
        return [];
    }
    return ids;
};

const getConfigPushV2PendingEventCount = (): number => {
    const ids = new Set(pendingConfigAcks(configAckKey()));
    const current = readConfigPushV2State().inFlight?.eventId;
    if (current) ids.add(current);
    return ids.size;
};

export const isConfigPushV2Enabled = (): boolean => {
    const envValue = normalizeOptional(String((import.meta as any)?.env?.VITE_CONFIG_PUSH_V2_ENABLED || ''));
    const localValue = normalizeOptional(localStorage.getItem(CONFIG_PUSH_V2_FLAG_KEY));
    const value = (localValue || envValue || 'true').toLowerCase();
    return ['true', '1', 'yes', 'on'].includes(value);
};

const getSyncCapabilities = (): string[] => (
    [
        ...(isConfigPushV2Enabled() ? [CONFIG_PUSH_V2_CAPABILITY] : []),
        VARIANT_PROMOTIONS_CAPABILITY,
    ]
);

const configPushV2BindingKey = (): string | undefined => {
    if (!usesLargeMasterSyncV3Authority(syncPolicy.resolve().kind)) return undefined;
    const binding = getStoredErpSyncBinding();
    return JSON.stringify([binding.tenantId, binding.terminalId, binding.terminalUuid, binding.storeId,
        resolveLocalDeviceId(), getSyncApiBase()]);
};

const readConfigPushV2State = (): ConfigPushV2State => {
    try {
        const raw = localStorage.getItem(CONFIG_PUSH_V2_STATE_KEY);
        if (!raw) return { versionHash: null, domainVersions: {} };
        const parsed = JSON.parse(raw);
        const bindingKey = configPushV2BindingKey();
        if (bindingKey && parsed?.bindingKey !== bindingKey) return { versionHash: null, domainVersions: {} };
        const domainVersions = parsed?.domainVersions && typeof parsed.domainVersions === 'object'
            ? Object.entries(parsed.domainVersions).reduce<Record<string, number>>((acc, [key, value]) => {
                const normalizedKey = key === 'config'
                    ? 'terminal_config'
                    : key === 'documents'
                        ? 'fiscal'
                        : key;
                acc[normalizedKey] = Math.max(acc[normalizedKey] || 0, Number(value) || 0);
                return acc;
            }, {})
            : {};
        return {
            versionHash: normalizeOptional(parsed?.versionHash || null) || null,
            domainVersions,
            appliedAt: normalizeOptional(parsed?.appliedAt || null) || null,
            inFlight: parsed?.inFlight && typeof parsed.inFlight === 'object'
                && (!parsed.inFlight.owner || parsed.inFlight.owner === configAckKey()) ? parsed.inFlight : null,
        };
    } catch {
        return { versionHash: null, domainVersions: {} };
    }
};

const writeConfigPushV2State = (state: ConfigPushV2State) => {
    localStorage.setItem(CONFIG_PUSH_V2_STATE_KEY, JSON.stringify({
        bindingKey: configPushV2BindingKey(),
        versionHash: state.versionHash || null,
        domainVersions: state.domainVersions || {},
        appliedAt: state.appliedAt || null,
        inFlight: state.inFlight || null,
    }));
};

export const getConfigPushV2Diagnostics = () => {
    const state = readConfigPushV2State();
    return {
        enabled: isConfigPushV2Enabled(),
        versionHash: state.versionHash,
        domainVersions: { ...state.domainVersions },
        appliedAt: state.appliedAt || null,
        inFlight: state.inFlight ? { ...state.inFlight } : null,
    };
};

const normalizeConfigPushV2Scope = (value: unknown): string | null => {
    const normalized = normalizeOptional(String(value || '')).toLowerCase();
    if (!normalized) return null;
    if (['product_prices', 'productprices', 'prices'].includes(normalized)) return 'prices';
    if (['stock', 'stocks', 'inventory_stock'].includes(normalized)) return 'inventory';
    if (['promo', 'promotion'].includes(normalized)) return 'promotions';
    if (['terminal_config', 'terminalconfig', 'config'].includes(normalized)) return 'terminal_config';
    if (['fiscal', 'documents'].includes(normalized)) return 'fiscal';
    if (['purchaseorders', 'purchase_orders'].includes(normalized)) return 'purchase_orders';
    return normalized;
};

const toConfigPushV2WireScope = (scope: string): string => scope;

const normalizeConfigPushV2Scopes = (value: unknown): string[] => {
    const raw = Array.isArray(value)
        ? value
        : typeof value === 'string'
            ? value.split(',')
            : [];
    return Array.from(new Set(
        raw
            .map(normalizeConfigPushV2Scope)
            .filter((scope): scope is ErpMasterDomain => Boolean(scope && CONFIG_PUSH_V2_SUPPORTED_SCOPES.has(scope as ErpMasterDomain)))
    ));
};

const normalizeVersionsMap = (value: unknown): Record<string, number> => {
    const source = asObject<Record<string, unknown>>(value);
    const result: Record<string, number> = {};
    Object.entries(source).forEach(([key, rawValue]) => {
        const scope = normalizeConfigPushV2Scope(key);
        const version = Number(rawValue);
        if (scope && Number.isFinite(version)) {
            result[scope] = version;
        }
    });
    return result;
};

const normalizeConfigPushV2Domains = (value: unknown): Record<string, unknown> => {
    const source = asObject<Record<string, unknown>>(value);
    const normalized: Record<string, unknown> = {};
    Object.entries(source).forEach(([rawScope, payload]) => {
        const scope = normalizeConfigPushV2Scope(rawScope);
        if (!scope || !CONFIG_PUSH_V2_SUPPORTED_SCOPES.has(scope as ErpMasterDomain)) return;
        const existing = asObject<Record<string, unknown>>(normalized[scope]);
        normalized[scope] = {
            ...existing,
            ...asObject<Record<string, unknown>>(payload),
        };
    });
    return normalized;
};

const buildRetryableConfigPushV2Error = (message: string, retryAfterMs?: number): SyncRequestError => {
    const error = new Error(message) as SyncRequestError;
    error.retryable = true;
    error.retryAfterMs = retryAfterMs;
    return error;
};

const retryConfigSnapshotTransportFailure = (cause: unknown): never => {
    if (isSyncFeatureEnabled('config_push_download_retry')
        && (cause instanceof TypeError || (cause instanceof Error && cause.name === 'AbortError'))) {
        const error = buildRetryableConfigPushV2Error('SYNC_SNAPSHOT_TRANSPORT_UNAVAILABLE', 500);
        error.code = 'SYNC_SNAPSHOT_TRANSPORT_UNAVAILABLE';
        throw error;
    }
    throw cause;
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

const getRetryAfterMs = (response: Response, payload?: any): number | null => {
    const retryAfterMs = Number(payload?.retry_after_ms);
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return retryAfterMs;
    const retryAfter = Number(response.headers.get('Retry-After'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
    return null;
};

const sameTerminalId = (incoming: string, candidates: Array<string | null | undefined>): boolean => {
    const normalizedIncoming = normalizeOptional(incoming).toLowerCase();
    return Boolean(normalizedIncoming && candidates.some((candidate) => normalizeOptional(candidate || '').toLowerCase() === normalizedIncoming));
};

const getConfigPushV2LocalVersion = (state: ConfigPushV2State, scope: string): number =>
    Number(state.domainVersions?.[scope] || 0);

const setConfigPushV2InFlight = (
    eventId: string,
    snapshotId: string,
    versionHash: string,
    scopes: string[],
    attempts: number,
    lastError: string | null
) => {
    const state = readConfigPushV2State();
    writeConfigPushV2State({
        ...state,
        inFlight: {
            owner: configAckKey(),
            eventId,
            snapshotId,
            versionHash,
            scopes,
            attempts,
            lastError,
            updatedAt: new Date().toISOString(),
        },
    });
};

const clearConfigPushV2InFlight = () => {
    const state = readConfigPushV2State();
    writeConfigPushV2State({ ...state, inFlight: null });
};

const fetchConfigSnapshotV2 = async (input: {
    terminalId: string;
    snapshotId: string;
    versionHash: string;
    currentVersionHash: string | null;
    scopes: string[];
    deviceId: string;
}): Promise<{ status: 200 | 304; payload?: ConfigSnapshotResponse; size: number }> => {
    const baseUrl = getSyncApiBase();
    if (!baseUrl) {
        throw new Error('ERP sync lifecycle URL is not configured');
    }

    const searchParams = new URLSearchParams();
    searchParams.set('version_hash', input.versionHash);
    if (input.currentVersionHash) searchParams.set('current_version', input.currentVersionHash);
    searchParams.set('scopes', input.scopes.map(toConfigPushV2WireScope).join(','));

    const path = `/terminals/${encodeURIComponent(input.terminalId)}/config-snapshots/${encodeURIComponent(input.snapshotId)}?${searchParams.toString()}`;
    const response = await fetchLargeMasterSyncV3ConfigSnapshot(path, baseUrl,
        buildDeviceHeaders(input.deviceId), usesLargeMasterSyncV3Authority(syncPolicy.resolve().kind))
        .catch(retryConfigSnapshotTransportFailure);

    if (response.status === 304) {
        return { status: 304, size: 0 };
    }

    const text = await response.text().catch((cause) => {
        if (response.ok && isSyncFeatureEnabled('config_push_download_retry')) {
            return retryConfigSnapshotTransportFailure(cause);
        }
        return '';
    });
    const payload = text ? JSON.parse(text) : {};
    const size = text.length;

    if ((![401, 403].includes(response.status) && ['SYNC_SNAPSHOT_NOT_READY', 'SYNC_SNAPSHOT_BUILDING'].includes(payload?.code)) || response.status === 503) {
        const retryAfterMs = getRetryAfterMs(response, payload) || 500;
        const error = buildRetryableConfigPushV2Error(payload?.code || 'SYNC_SNAPSHOT_BUILDING', retryAfterMs);
        error.status = response.status;
        error.code = payload?.code || 'SYNC_SNAPSHOT_BUILDING';
        error.payload = payload;
        throw error;
    }

    if (response.status >= 500) {
        const error = buildRetryableConfigPushV2Error(payload?.code || `HTTP_${response.status}`, getRetryAfterMs(response, payload) || 500);
        error.status = response.status;
        error.code = payload?.code || null;
        error.payload = payload;
        throw error;
    }

    if (!response.ok) {
        const error = new Error(payload?.code || payload?.message || `HTTP_${response.status}`) as SyncRequestError;
        error.status = response.status;
        error.code = payload?.code || null;
        error.payload = payload;
        throw error;
    }

    return { status: 200, payload: payload as ConfigSnapshotResponse, size };
};

const firstArray = (...values: unknown[]): unknown[] | null => {
    for (const value of values) {
        if (Array.isArray(value)) return value;
    }
    return null;
};

const normalizeConfigPushV2ProductPrices = (value: unknown): Record<string, unknown>[] => (
    (Array.isArray(value) ? value : []).map((entry) => {
        const row = asObject<Record<string, unknown>>(entry);
        const productId = normalizeOptional(String(row.productId || row.product_id || row.itemId || row.item_id || ''));
        const tariffId = normalizeOptional(String(row.tariffId || row.tariff_id || row.tariffCode || row.tariff_code || ''));
        const price = Number(row.price);
        if (!productId || !tariffId || !Number.isFinite(price)) return null;
        const itemId = normalizeOptional(String(row.itemId || row.item_id || row.productId || row.product_id || productId));
        return {
            id: normalizeOptional(String(row.id || '')) || `${productId}_${tariffId}`,
            productId,
            itemId,
            erpProductId: itemId,
            sourceProductId: itemId,
            tariffId,
            tariffCode: normalizeOptional(String(row.tariffCode || row.tariff_code || '')) || undefined,
            price,
            currency: normalizeOptional(String(row.currency || '')) || undefined,
            updatedAt: normalizeOptional(String(row.updatedAt || row.updated_at || '')) || new Date().toISOString(),
        };
    }).filter(Boolean) as Record<string, unknown>[]
);

const normalizeConfigPushV2ProductStocks = (value: unknown): Record<string, unknown>[] => (
    (Array.isArray(value) ? value : []).map((entry) => {
        const row = asObject<Record<string, unknown>>(entry);
        const productId = normalizeOptional(String(row.productId || row.product_id || row.itemId || row.item_id || ''));
        const warehouseId = normalizeOptional(String(row.warehouseId || row.warehouse_id || ''));
        if (!productId || !warehouseId) return null;
        const qtyPhysical = Number(row.qtyPhysical ?? row.qty_physical ?? row.qtyOnHand ?? row.qty_on_hand ?? row.quantity ?? 0);
        const qtyCommitted = Number(row.qtyCommitted ?? row.qty_committed ?? 0);
        const qtyAvailable = Number(row.qtyAvailable ?? row.qty_available ?? (qtyPhysical - qtyCommitted));
        return {
            id: normalizeOptional(String(row.id || '')) || `${productId}_${warehouseId}`,
            productId,
            warehouseId,
            quantity: Number.isFinite(qtyPhysical) ? qtyPhysical : 0,
            qtyPhysical: Number.isFinite(qtyPhysical) ? qtyPhysical : 0,
            qtyCommitted: Number.isFinite(qtyCommitted) ? qtyCommitted : 0,
            qtyAvailable: Number.isFinite(qtyAvailable) ? qtyAvailable : 0,
            updatedAt: normalizeOptional(String(row.updatedAt || row.updated_at || '')) || new Date().toISOString(),
        };
    }).filter(Boolean) as Record<string, unknown>[]
);

const resolveConfigPushV2TerminalId = (domain: Record<string, unknown>): string => {
    const terminal = asObject<Record<string, unknown>>(domain.terminal);
    return normalizeOptional(String(
        localStorage.getItem('active_terminal_id')
        || localStorage.getItem('CLIC_POS_TERMINAL_ID')
        || terminal.terminal_id
        || terminal.id
        || localStorage.getItem('clic_erp_sync_local_terminal_id')
        || localStorage.getItem('clic_erp_sync_terminal_id')
        || ''
    ));
};

const CONFIG_PUSH_V2_UNCHANGED = Symbol('CONFIG_PUSH_V2_UNCHANGED');

const buildConfigPushV2Delta = (baseline: unknown, resolved: unknown): unknown | typeof CONFIG_PUSH_V2_UNCHANGED => {
    if (JSON.stringify(baseline) === JSON.stringify(resolved)) return CONFIG_PUSH_V2_UNCHANGED;
    if (Array.isArray(resolved)) return cloneConfigPushV2Value(resolved);
    if (!resolved || typeof resolved !== 'object') return resolved;

    const baselineObject = asObject<Record<string, unknown>>(baseline);
    const resolvedObject = asObject<Record<string, unknown>>(resolved);
    const delta: Record<string, unknown> = {};
    Object.entries(resolvedObject).forEach(([key, value]) => {
        const childDelta = buildConfigPushV2Delta(baselineObject[key], value);
        if (childDelta !== CONFIG_PUSH_V2_UNCHANGED) delta[key] = childDelta;
    });
    return Object.keys(delta).length > 0 ? delta : CONFIG_PUSH_V2_UNCHANGED;
};

const cloneConfigPushV2Value = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const mergeConfigPushV2Delta = (current: unknown, delta: unknown): unknown => {
    if (Array.isArray(delta)) return cloneConfigPushV2Value(delta);
    if (!delta || typeof delta !== 'object') return delta;
    const currentObject = asObject<Record<string, unknown>>(current);
    return Object.fromEntries(Object.entries(asObject<Record<string, unknown>>(delta)).map(([key, value]) => [
        key,
        mergeConfigPushV2Delta(currentObject[key], value),
    ]).concat(
        Object.entries(currentObject).filter(([key]) => !Object.prototype.hasOwnProperty.call(asObject(delta), key))
    ));
};

const buildConfigWriteFromSnapshot = async (
    domain: Record<string, unknown>,
    resolved: Record<string, unknown>,
    loyaltyPolicyVersion?: ErpLoyaltyPolicyVersion,
): Promise<ConfigPushV2CollectionWrite | null> => {
    const localConfig = await db.get('config' as any);
    if (!localConfig || typeof localConfig !== 'object' || Array.isArray(localConfig)) return null;
    const terminal = asObject<Record<string, unknown>>(domain.terminal);
    const terminalId = resolveConfigPushV2TerminalId(domain);
    if (!terminalId) return null;
    const config = {
        ...asObject<Record<string, unknown>>(domain.config),
        ...asObject<Record<string, unknown>>(terminal.config),
    };
    // CONFIG_PUSH_V2 publishes loyalty through its own versioned domain.
    delete config.loyalty;
    const incomingSnapshot = {
        ...domain,
        ...terminal,
        terminal_id: terminal.terminal_id || terminal.id || terminalId,
        config,
        resolved,
    };
    const baseline = applyTerminalConfigSnapshot(localConfig as any, {
        terminalId,
        posDeviceId: resolveLocalDeviceId() || undefined,
        incomingSnapshot: null,
    });
    const applied = applyTerminalConfigSnapshot(localConfig as any, {
        terminalId,
        posDeviceId: resolveLocalDeviceId() || undefined,
        incomingSnapshot: incomingSnapshot as any,
        erpLoyaltyPolicyVersion: loyaltyPolicyVersion,
    });
    const delta = buildConfigPushV2Delta(baseline.config, applied.config);
    if (delta === CONFIG_PUSH_V2_UNCHANGED) return null;
    return { collection: 'config', value: mergeConfigPushV2Delta(localConfig, delta) };
};

export const buildConfigPushV2DomainWrites = async (
    scope: string,
    domainPayload: unknown,
    loyaltyPolicyVersion?: ErpLoyaltyPolicyVersion,
): Promise<ConfigPushV2CollectionWrite[]> => {
    // Keep the public helper backward-compatible with the former local names
    // while storing and comparing only canonical ERP domain versions.
    scope = normalizeConfigPushV2Scope(scope) || scope;
    const domain = asObject<Record<string, unknown>>(domainPayload);
    const writes = new Map<string, unknown>();
    const addArray = (collection: string, ...values: unknown[]) => {
        const value = firstArray(...values);
        if (value !== null) writes.set(collection, value);
    };
    const masters = asObject<Record<string, unknown>>(domain.masters);
    const catalog = asObject<Record<string, unknown>>(domain.catalog);
    const documents = asObject<Record<string, unknown>>(domain.documents);
    const nestedLoyalty = asObject<Record<string, unknown>>(domain.loyalty);

    if (scope === 'prices') {
        const prices = firstArray(domain.productPrices, domain.product_prices, domain.prices);
        if (prices !== null) writes.set('productPrices', normalizeConfigPushV2ProductPrices(prices));
        addArray('priceLists', domain.priceLists, domain.price_lists);
        addArray('supplierProductPrices', domain.supplierProductPrices, domain.supplier_product_prices);
    } else if (scope === 'inventory') {
        addArray('warehouses', domain.warehouses);
        const stocks = firstArray(domain.productStocks, domain.product_stocks);
        const balances = firstArray(domain.balances);
        const rows = stocks ?? (balances !== null ? normalizeConfigPushV2ProductStocks(balances) : null);
        if (rows !== null && !rows.some((row: any) => row?.productId && row?.warehouseId)) {
            writes.set('productStocks', rows);
        } else if (rows !== null) {
            const reconcile = await readInventoryNet(dbAdapter, isNativeAndroidRuntime(),
                async () => await db.get('inventoryLedger') as InventoryLedgerEntry[]);
            const previous = await db.get('productStocks') as ProductStock[];
            const byId = new Map((previous || []).map(stock => [stock.id, stock]));
            writes.set('productStocks', rows.map(raw => {
                const row = raw as ProductStock;
                const remote = Number(row?.qtyPhysical ?? row?.quantity);
                if (!row?.productId || !row.warehouseId || !Number.isFinite(remote)) return raw;
                const existing = byId.get(row.id);
                const { quantity, erpOpening } = reconcile(row.productId, row.warehouseId, remote,
                    existing?.erpOpening?.cost ?? 0, existing);
                return { ...row, erpOpening, quantity, qtyPhysical: quantity,
                    qtyAvailable: (row.qtyAvailable ?? remote - (row.qtyCommitted ?? 0)) + quantity - remote };
            }));
        }
    } else if (scope === 'catalog') {
        addArray('products', domain.products, domain.items, masters.items);
        addArray('customers', domain.customers, masters.customers);
        addArray('suppliers', domain.suppliers, masters.suppliers);
        addArray('users', domain.users, masters.pos_users);
        addArray('roles', domain.roles, masters.pos_roles);
        addArray('categories', domain.categories, catalog.categories);
        addArray('productCategories', domain.productCategories, domain.product_categories, catalog.productCategories, catalog.product_categories);
        addArray('productGroups', domain.productGroups, domain.product_groups, catalog.productGroups, catalog.product_groups);
        addArray('collections', domain.collections, catalog.collections);
        addArray('serviceTypes', domain.serviceTypes, domain.service_types, catalog.serviceTypes, catalog.service_types);
    } else if (scope === 'fiscal') {
        addArray('documentSeries', domain.documentSeries, domain.document_series, documents.documentSeries, documents.document_series);
        addArray('documentTypes', domain.documentTypes, domain.document_types, documents.documentTypes, documents.document_types);
        const fiscalRanges = firstArray(domain.fiscalRanges, domain.fiscal_ranges, documents.fiscalRanges, documents.fiscal_ranges);
        if (fiscalRanges !== null) {
            writes.set('fiscalRanges', fiscalRanges.map(normalizeFiscalRange).filter(row => row !== null));
        }
        const fiscalAllocations = firstArray(domain.fiscalAllocations, domain.fiscal_allocations, documents.fiscalAllocations, documents.fiscal_allocations);
        if (fiscalAllocations !== null) {
            writes.set('fiscalAllocations', fiscalAllocations.map(normalizeFiscalAllocation).filter(row => row !== null));
        }
        addArray('taxes', domain.taxes);
        const configWrite = await buildConfigWriteFromSnapshot(domain, {
            documents,
            taxes: Array.isArray(domain.taxes) ? domain.taxes : [],
            fiscal: asObject<Record<string, unknown>>(domain.fiscal),
        });
        if (configWrite) writes.set(configWrite.collection, configWrite.value);
    } else if (scope === 'terminal_config') {
        const resolved = { ...asObject<Record<string, unknown>>(domain.resolved) };
        delete resolved.loyalty;
        const configWrite = await buildConfigWriteFromSnapshot(domain, resolved);
        if (configWrite) writes.set(configWrite.collection, configWrite.value);
    } else if (scope === 'loyalty') {
        for (const collection of CONFIG_PUSH_V2_DOMAIN_COLLECTIONS.loyalty) {
            const snake = collection.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
            addArray(collection, domain[collection], domain[snake], nestedLoyalty[collection], nestedLoyalty[snake]);
        }
        if (Object.keys(nestedLoyalty).length > 0) {
            const configWrite = await buildConfigWriteFromSnapshot(domain, { loyalty: nestedLoyalty }, loyaltyPolicyVersion);
            if (configWrite) writes.set(configWrite.collection, configWrite.value);
        }
    } else if (scope === 'promotions') {
        for (const collection of CONFIG_PUSH_V2_DOMAIN_COLLECTIONS.promotions) {
            const snake = collection.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
            addArray(collection, domain[collection], domain[snake]);
        }
    } else if (scope === 'purchase_orders') {
        addArray('purchaseOrders', domain.purchaseOrders, domain.purchase_orders);
    } else if (scope === 'transfers') {
        addArray('transfers', domain.transfers);
    }

    for (const collection of CONFIG_PUSH_V2_DOMAIN_COLLECTIONS[scope] || []) {
        if (writes.has(collection) || collection === 'config') continue;
        const snake = collection.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        addArray(collection, domain[collection], domain[snake]);
    }

    return Array.from(writes.entries()).map(([collection, value]) => ({ collection, value }));
};

const rollbackConfigPushV2Collections = async (journal: ConfigPushV2RollbackJournal): Promise<void> => {
    for (const [collection, previousValue] of Array.from(journal.entries()).reverse()) {
        await db.save(collection as any, previousValue);
    }
};

const assertConfigPushV2ConfigPersisted = async (expectedValue: unknown): Promise<Record<string, unknown>> => {
    const expected = asObject<Record<string, unknown>>(expectedValue);
    const persisted = asObject<Record<string, unknown>>(await db.get('config' as any));
    const expectedVertical = normalizeOptional(String(expected.vertical || expected.vertical_negocio || ''));
    const persistedVertical = normalizeOptional(String(persisted.vertical || persisted.vertical_negocio || ''));
    if (!Array.isArray(persisted.terminals) || (expectedVertical && expectedVertical !== persistedVertical)) {
        throw new Error('CONFIG_PUSH_V2_CONFIG_PERSISTENCE_MISMATCH');
    }

    const expectedBusinessConfig = asObject<Record<string, unknown>>(expected.business_config || expected.businessConfig);
    const persistedBusinessConfig = asObject<Record<string, unknown>>(persisted.business_config || persisted.businessConfig);
    for (const key of ['vertical_negocio', 'businessVertical', 'usa_mesas', 'useTables', 'pantalla_inicio']) {
        if (
            Object.prototype.hasOwnProperty.call(expectedBusinessConfig, key)
            && expectedBusinessConfig[key] !== persistedBusinessConfig[key]
        ) {
            throw new Error(`CONFIG_PUSH_V2_CONFIG_PERSISTENCE_MISMATCH:${key}`);
        }
    }
    if (expected.erpLoyaltyPolicyVersion && (
        JSON.stringify(expected.erpLoyaltyPolicyVersion) !== JSON.stringify(persisted.erpLoyaltyPolicyVersion)
        || JSON.stringify(expected.loyalty) !== JSON.stringify(persisted.loyalty)
    )) throw new Error('CONFIG_PUSH_V2_CONFIG_PERSISTENCE_MISMATCH:loyalty');

    // Verify terminal preferences too: a storage adapter may silently drop fields.
    for (const terminal of expected.terminals as any[] || []) {
        const saved = (persisted.terminals as any[]).find(row => row.id === terminal.id);
        for (const key of ['operational', 'security', 'ux', 'startWithAgenda']) {
            if (JSON.stringify(terminal.config?.[key]) !== JSON.stringify(saved?.config?.[key])) {
                throw new Error(`CONFIG_PUSH_V2_CONFIG_PERSISTENCE_MISMATCH:${key}`);
            }
        }
    }
    return persisted;
};

// A catalog snapshot replaces product metadata. Only inventory updates own
// the operational quantities already projected onto an existing product.
const preserveCatalogStock = (incoming: unknown, previous: unknown) => {
    if (!Array.isArray(incoming) || !Array.isArray(previous)) return incoming;
    const byId = new Map<string, Product>();
    for (const product of previous) {
        if (product?.id) byId.set(product.id, product);
    }
    return incoming.map(product => {
        const local = byId.get(product?.id);
        if (!local) return product;
        return {
            ...product,
            ...(local.stockBalances != null ? { stockBalances: local.stockBalances } : {}),
            ...(Number.isFinite(local.stock) ? { stock: local.stock } : {}),
        };
    });
};

// Both V2 routes must populate the tax IDs consumed by the cart. Only the
// atomic path also owns image preparation. Local edits may replace metadata,
// but cannot override an explicit ERP decision (including [] or exemption).
const prepareCatalogProducts = async (rows: unknown[], prepareImages: boolean) => {
    const normalized = rows.map(row => applyAuthoritativeProductTaxes(asObject(row)));
    const products = prepareImages
        ? await productImageCacheService.normalizeIncomingProducts(normalized) as Record<string, unknown>[]
        : normalized;
    if ((import.meta as any).env?.VITE_POS_CATALOG_EDITS_ENABLED !== 'true') return products;
    const { preserveLocalCatalog } = await import('../services/sync/preserveLocalCatalog');
    const preserved = await preserveLocalCatalog('products', products) as Record<string, unknown>[];
    const byId = new Map(normalized.filter(row => row.id).map(row => [String(row.id), row]));
    return preserved.map(product => {
        const source = byId.get(String(product.id));
        if (!source) return product;
        if (Array.isArray(source.appliedTaxIds)) {
            return { ...product, taxable: source.taxable, tax_ids: [...source.appliedTaxIds], appliedTaxIds: [...source.appliedTaxIds] };
        }
        return source.taxable === false ? { ...product, taxable: false } : product;
    });
};

const applyConfigPushV2Domain = async (
    scope: string,
    domainPayload: unknown,
    rollbackJournal: ConfigPushV2RollbackJournal,
    assertBinding: () => void,
    catalogOnly: boolean,
    loyaltyPolicyVersion?: ErpLoyaltyPolicyVersion,
): Promise<string[]> => {
    const writes = await buildConfigPushV2DomainWrites(scope, domainPayload, loyaltyPolicyVersion);
    const containsMasterNumberRanges = extractMasterNumberRanges(domainPayload).length > 0;
    if (writes.length === 0 && !containsMasterNumberRanges && !(usesLargeMasterSyncV3Authority(syncPolicy.resolve().kind) && ['catalog', 'prices'].includes(scope))) {
        throw new Error(`Dominio ${scope} no contiene colecciones aplicables`);
    }

    const touchedCollections: string[] = [];
    for (const write of writes) {
        if (!rollbackJournal.has(write.collection)) {
            rollbackJournal.set(write.collection, await db.get(write.collection as any));
        }
        if (write.collection === 'products' && Array.isArray(write.value)) {
            write.value = await prepareCatalogProducts(write.value, false);
        } else if (['productPrices', 'config', 'categories'].includes(write.collection) && (import.meta as any).env?.VITE_POS_CATALOG_EDITS_ENABLED === 'true') {
            const { preserveLocalCatalog } = await import('../services/sync/preserveLocalCatalog');
            write.value = await preserveLocalCatalog(write.collection, write.value);
        }
        if (catalogOnly && write.collection === 'products') {
            write.value = preserveCatalogStock(write.value, rollbackJournal.get('products'));
        }
        assertBinding();
        await db.save(write.collection as any, write.value);
        if (write.collection === 'config') {
            await assertConfigPushV2ConfigPersisted(write.value);
        }
        touchedCollections.push(write.collection);
    }
    if (containsMasterNumberRanges) {
        touchedCollections.push('masterNumberRanges');
    }
    return touchedCollections;
};

const applyConfigPushV2DomainsAtomically = async (
    scopes: string[],
    domains: Record<string, unknown>,
    assertBinding: () => void,
    authority?: V3ConfigRefreshAuthority,
    loyaltyPolicyVersion?: ErpLoyaltyPolicyVersion,
): Promise<string[]> => {
    if (!dbAdapter.saveDocumentsAtomically) {
        throw new Error('CONFIG_PUSH_V2_ATOMIC_STORAGE_UNAVAILABLE');
    }
    const expectedConfig = await db.get('config') as unknown as BusinessConfig;
    if (authority) {
        if (dbAdapter.supportsV3ConfigPushAuthority !== true) throw new Error('SYNC_V3_NATIVE_STORE_UNAVAILABLE');
        authority.assertCurrent(expectedConfig!);
    }
    const orderedScopes = [...scopes].sort((left, right) => {
        const order = ['fiscal', 'catalog'];
        const leftIndex = order.indexOf(left);
        const rightIndex = order.indexOf(right);
        return (leftIndex < 0 ? order.length : leftIndex) - (rightIndex < 0 ? order.length : rightIndex);
    });
    const writes = new Map<string, unknown>();
    for (const scope of orderedScopes) {
        const domainWrites = await buildConfigPushV2DomainWrites(scope, domains[scope], loyaltyPolicyVersion);
        const hasRanges = extractMasterNumberRanges(domains[scope]).length > 0;
        if (domainWrites.length === 0 && !hasRanges && !(usesLargeMasterSyncV3Authority(syncPolicy.resolve().kind) && ['catalog', 'prices'].includes(scope))) {
            throw new Error(`Dominio ${scope} no contiene colecciones aplicables`);
        }
        for (const write of domainWrites) {
            const previous = writes.get(write.collection);
            if (write.collection === 'config' && previous) {
                const delta = buildConfigPushV2Delta(expectedConfig, write.value);
                if (delta !== CONFIG_PUSH_V2_UNCHANGED) writes.set(write.collection, mergeConfigPushV2Delta(previous, delta));
            } else {
                writes.set(write.collection, write.value);
            }
        }
    }

    for (const [collection, originalValue] of writes) {
        let value = originalValue;
        if (collection === 'taxes' && Array.isArray(value)) {
            value = value.map(normalizeErpTaxDefinition).filter((tax) => Boolean(tax.id));
        }
        if (collection === 'products' && Array.isArray(value)) {
            value = await prepareCatalogProducts(value, true);
        } else if (['productPrices', 'config', 'categories'].includes(collection) && (import.meta as any).env?.VITE_POS_CATALOG_EDITS_ENABLED === 'true') {
            const { preserveLocalCatalog } = await import('../services/sync/preserveLocalCatalog');
            value = await preserveLocalCatalog(collection, value);
        }
        writes.set(collection, value);
    }

    const documents = Array.from(writes.entries()).flatMap(([collectionName, value]) => {
        const rows = Array.isArray(value) ? value : [{ ...asObject(value), id: asObject(value).id || 'current' }];
        return rows.map((document) => {
            const normalized = asObject(document);
            if (!String(normalized.id || '').trim()) {
                throw new Error(`CONFIG_PUSH_V2_DOCUMENT_ID_MISSING:${collectionName}`);
            }
            return { collectionName, document: normalized as { id: string; [key: string]: any } };
        });
    });
    const replaceCollections = Array.from(writes.keys());
    assertBinding();
    if (authority && writes.has('config')) authority.assertCurrent(writes.get('config') as BusinessConfig);
    await dbAdapter.saveDocumentsAtomically(documents, false, replaceCollections, authority ? {
        expectedConfig: expectedConfig!, assertIdentity: () => authority.assertCurrent(expectedConfig!),
    } : undefined);
    if (writes.has('config')) await assertConfigPushV2ConfigPersisted(writes.get('config'));
    return replaceCollections;
};

const dispatchConfigPushV2CollectionUpdates = async (collections: string[]) => {
    const uniqueCollections = Array.from(new Set(collections));
    uniqueCollections
        .filter((collection) => collection !== 'config')
        .forEach((collection) => {
            const fiscalCatalogFull = collection === 'products' && uniqueCollections.includes('taxes');
            window.dispatchEvent(new CustomEvent(`${collection}Updated`, {
                detail: fiscalCatalogFull ? { fiscalCatalogFull: true, source: 'CONFIG_PUSH_V2' } : undefined,
            }));
        });
    if (uniqueCollections.some((collection) => ['categories', 'productCategories', 'productGroups', 'collections'].includes(collection))) {
        window.dispatchEvent(new CustomEvent('categoriesUpdated'));
    }
    if (uniqueCollections.includes('config')) {
        const persistedConfig = await assertConfigPushV2ConfigPersisted(await db.get('config' as any));
        window.dispatchEvent(new CustomEvent('configUpdated', { detail: persistedConfig }));
    }
};

const validateConfigSnapshotResponse = (input: {
    payload: ConfigSnapshotResponse;
    snapshotId: string;
    versionHash: string;
    requestedScopes: string[];
    tenantId: string;
    terminalId: string;
}) => {
    const responseSnapshotId = normalizeOptional(input.payload.snapshot_id || null);
    const responseVersionHash = normalizeOptional(input.payload.version_hash || null);
    if (responseSnapshotId !== input.snapshotId) {
        throw new Error('SYNC_SNAPSHOT_ID_MISMATCH');
    }
    if (responseVersionHash !== input.versionHash) {
        throw new Error('SYNC_SNAPSHOT_VERSION_MISMATCH');
    }

    const responseTenantId = normalizeOptional(input.payload.tenant_id || input.payload.tenantId || null);
    if (responseTenantId && responseTenantId.toLowerCase() !== input.tenantId.toLowerCase()) {
        throw new Error('SYNC_SNAPSHOT_TENANT_MISMATCH');
    }
    const responseTerminalId = normalizeOptional(input.payload.terminal_id || input.payload.terminalId || null);
    if (responseTerminalId && !sameTerminalId(responseTerminalId, [input.terminalId])) {
        throw new Error('SYNC_SNAPSHOT_TERMINAL_MISMATCH');
    }

    const responseScopes = normalizeConfigPushV2Scopes(input.payload.scopes);
    const requested = new Set(input.requestedScopes);
    const unauthorized = responseScopes.filter((scope) => !requested.has(scope));
    if (unauthorized.length > 0) {
        throw new Error('SYNC_SNAPSHOT_SCOPE_FORBIDDEN');
    }

    const domains = normalizeConfigPushV2Domains(input.payload.domains);
    input.requestedScopes.forEach((scope) => {
        if (!Object.prototype.hasOwnProperty.call(domains, scope)) {
            throw new Error(`SYNC_SNAPSHOT_DOMAIN_MISSING:${scope}`);
        }
    });
};

type ConfigPushInventoryAck = {
    binding: string;
    store: NonNullable<typeof dbAdapter.configPushInventoryReceiptStore>;
    assertBinding: () => void;
};

const bindConfigPushInventoryAck = async (deviceId: string): Promise<ConfigPushInventoryAck | null> => {
    const store = dbAdapter.configPushInventoryReceiptStore;
    if (!store || !isConfigPushV2Enabled()
        || usesLargeMasterSyncV3Authority(syncPolicy.resolve().kind) || !globalThis.crypto?.subtle) return null;
    const readIdentity = () => {
        const { tenantId, terminalId, companyId, storeId } = getStoredErpSyncBinding();
        const base = getSyncApiBase();
        const headers = buildDeviceHeaders(deviceId);
        if (!tenantId || !terminalId || !base || deviceId !== resolveLocalDeviceId() || !headers['X-Sync-Token']) return null;
        const scope = [base, tenantId, terminalId, companyId, storeId, deviceId, headers['X-Device-Token'] || headers['X-Sync-Token']];
        return { scope: JSON.stringify(scope), authority: JSON.stringify(headers) };
    };
    const identity = readIdentity();
    if (!identity) return null;
    const binding = Array.from(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',
        new TextEncoder().encode(identity.scope))), byte => byte.toString(16).padStart(2, '0')).join('');
    const assertBinding = () => {
        const current = readIdentity();
        if (current?.scope !== identity.scope || current.authority !== identity.authority
            || usesLargeMasterSyncV3Authority(syncPolicy.resolve().kind)) {
            throw new Error('CONFIG_PUSH_V2_BINDING_CHANGED');
        }
    };
    assertBinding();
    return { binding, store, assertBinding };
};

const acknowledgeConfigPushInventoryReceipt = async (ack: ConfigPushInventoryAck, receipt: ConfigPushInventoryReceipt) => {
    ack.assertBinding();
    if (ack.binding !== receipt.binding) throw new Error('CONFIG_PUSH_V2_BINDING_CHANGED');
    let response: SyncOutboxAckResponse | null;
    try {
        response = await ackErpOutboxEvent(receipt.eventId, 'APPLIED', undefined, 200);
    } catch (error) {
        ack.assertBinding();
        const requestError = error as SyncRequestError;
        if (requestError.status === 403 && requestError.payload?.status === 'error'
            && requestError.payload?.message === 'Forbidden' && !requestError.code) {
            // ERP uses the same response for compacted, absent and forbidden events.
            return { receipt, outcome: 'OUTBOX_FORBIDDEN' } satisfies ConfigPushInventoryAckDisposition;
        }
        throw error;
    }
    ack.assertBinding();
    if (response?.status !== 'success' || response.outbox_id !== receipt.eventId) {
        throw new Error('CONFIG_PUSH_V2_ACK_RECEIPT_MISMATCH');
    }
    if (response.applied_status === 'FAILED') {
        return { receipt, outcome: 'ERP_FAILED' } satisfies ConfigPushInventoryAckDisposition;
    }
    if (response.applied_status !== 'APPLIED') throw new Error('CONFIG_PUSH_V2_ACK_RECEIPT_MISMATCH');
    const state = readConfigPushV2State();
    writeConfigPushV2State({
        ...state,
        domainVersions: { ...state.domainVersions, inventory: Math.max(receipt.inventoryVersion, state.domainVersions.inventory || 0) },
        inFlight: state.inFlight?.eventId === receipt.eventId ? null : state.inFlight,
    });
    await ack.store.confirm(receipt, ack.assertBinding);
};

// The ERP accepts the same ACK idempotently even after the event leaves pull.
// Rotate before sending so one unreachable receipt cannot starve the rest.
const confirmConfigAck = async (key: string, id: string) => {
    if (key !== configAckKey()) throw new Error('CONFIG_PUSH_V2_BINDING_CHANGED');
    const other = pendingConfigAcks(key).filter(candidate => candidate !== id);
    localStorage.setItem(key, JSON.stringify([...other, id]));
    const response = await ackErpOutboxEvent(id, 'APPLIED', undefined, 200);
    if (key !== configAckKey()) throw new Error('CONFIG_PUSH_V2_BINDING_CHANGED');
    if (response?.status !== 'success' || response.outbox_id !== id || response.applied_status !== 'APPLIED') {
        throw new Error('CONFIG_PUSH_V2_ACK_RECEIPT_MISMATCH');
    }
    if (readConfigPushV2State().inFlight?.eventId === id) clearConfigPushV2InFlight();
    if (other.length) localStorage.setItem(key, JSON.stringify(other));
    else localStorage.removeItem(key);
};

const processConfigPushV2Event = async (
    event: SyncOutboxEvent,
    params: Pick<EnsureLifecycleParams, 'deviceId' | 'terminalId' | 'localTerminalId' | 'terminalName'>,
    binding: ReturnType<typeof getStoredErpSyncBinding>,
    inventoryAck: ConfigPushInventoryAck | null,
    recordInventoryAck: boolean,
    unresolvedAck: ConfigPushInventoryAckDisposition | undefined
): Promise<'APPLIED' | 'RETRY'> => {
    if (!isConfigPushV2Enabled()) {
        throw new Error('CONFIG_PUSH_V2_DISABLED');
    }

    const startedAt = Date.now();
    const v3Authority = usesLargeMasterSyncV3Authority(syncPolicy.resolve().kind);
    const eventBindingKey = configPushV2BindingKey();
    const ackKey = configAckKey();
    const loyaltyBindingFence = ({ tenantId, terminalId, terminalUuid, storeId }: typeof binding) =>
        JSON.stringify([tenantId, terminalId, terminalUuid, storeId]);
    const eventLoyaltyBinding = loyaltyBindingFence(binding);
    const eventAuth = v3Authority ? JSON.stringify(buildDeviceHeaders(params.deviceId)) : '';
    const assertBinding = () => {
        if (eventBindingKey !== configPushV2BindingKey() || eventLoyaltyBinding !== loyaltyBindingFence(getStoredErpSyncBinding()) || (v3Authority &&
            eventAuth !== JSON.stringify(buildDeviceHeaders(params.deviceId)))) throw new Error('CONFIG_PUSH_V2_BINDING_CHANGED');
    };
    const ackApplied = async (id: string, receipt?: ConfigPushInventoryReceipt) => {
        assertBinding();
        await receivePosSecurityV2(event.payload, 'config-push');
        assertBinding();
        try {
            if (receipt && inventoryAck) {
                const unresolved = await acknowledgeConfigPushInventoryReceipt(inventoryAck, receipt);
                if (unresolved) throw new Error('CONFIG_PUSH_V2_INVENTORY_ACK_PENDING');
            } else if (ackKey && scopes.length === 1 && scopes[0] === 'catalog') {
                await confirmConfigAck(ackKey, id);
            } else await ackErpOutboxEvent(id, 'APPLIED');
        }
        catch (error) {
            assertBinding();
            throw buildRetryableConfigPushV2Error(compactErrorDetail(error), 500);
        }
        assertBinding();
    };
    const payload = asObject<ConfigPushV2Payload>(event.payload);
    const eventId = normalizeOptional(event.id || null);
    const snapshotId = normalizeOptional(payload.snapshot_id || null);
    const versionHash = normalizeOptional(payload.version_hash || null);
    const versions = normalizeVersionsMap(payload.versions);
    const scopes = normalizeConfigPushV2Scopes(payload.scopes);
    const terminalId = normalizeOptional(payload.terminal_id || payload.terminalId || null);
    const eventTenantId = normalizeOptional(payload.tenant_id || payload.tenantId || null);
    const boundTenantId = normalizeOptional(binding.tenantId || null);

    configPushV2Log('config_push_v2_received', {
        event_id: eventId,
        snapshot_id: snapshotId,
        version_hash: versionHash,
        scopes,
    });

    if (!eventId || !snapshotId || !versionHash || scopes.length === 0 || Object.keys(versions).length === 0 || !terminalId) {
        throw new Error('CONFIG_PUSH_V2_INVALID_EVENT');
    }

    if (!sameTerminalId(terminalId, [binding.terminalId, binding.terminalUuid, params.terminalId, params.localTerminalId])) {
        throw new Error('CONFIG_PUSH_V2_TERMINAL_MISMATCH');
    }
    if (!boundTenantId) {
        throw new Error('CONFIG_PUSH_V2_TENANT_BINDING_MISSING');
    }
    if (eventTenantId && eventTenantId.toLowerCase() !== boundTenantId.toLowerCase()) {
        throw new Error('CONFIG_PUSH_V2_TENANT_MISMATCH');
    }
    assertBinding();
    await receivePosSecurityV2(event.payload, 'config-push');
    assertBinding();
    const configAuthority = v3Authority && scopes.some(scope => ['catalog', 'prices'].includes(scope))
        ? await captureLargeMasterSyncV3ConfigRefreshAuthorityFromStore(
            async () => await db.get('config') as unknown as BusinessConfig) : undefined;

    configPushV2Log('CONFIG_PUSH_V2_APPLY_STARTED', {
        outbox_id: eventId,
        event_type: 'CONFIG_PUSH_V2',
        snapshot_id: snapshotId,
        scopes,
        status: 'PROCESSING',
    });

    const state = readConfigPushV2State();
    const loyaltyScope = {
        tenantId: boundTenantId,
        terminalId: binding.terminalUuid || binding.terminalId || terminalId,
        storeId: binding.storeId,
    };
    let durableLoyaltyVersion = 0;
    let loyaltyNeedsDownload = false;
    if (scopes.includes('loyalty')) {
        const version = Number(versions.loyalty);
        if (!Number.isSafeInteger(version) || version <= 0) throw new Error('SYNC_SNAPSHOT_LOYALTY_VERSION_MISMATCH');
        const durablePolicy = readErpLoyaltyPolicyVersion(await db.get('config') as unknown as BusinessConfig, loyaltyScope);
        durableLoyaltyVersion = durablePolicy?.version || 0;
        state.domainVersions = { ...state.domainVersions, loyalty: durableLoyaltyVersion };
        // A reference identifies a terminal. A bound store must also be verified
        // against the immutable loyalty domain before we apply or ignore that carrier.
        loyaltyNeedsDownload = Boolean(loyaltyScope.storeId) || version > durableLoyaltyVersion;
        assertBinding();
    }
    let supersede: ConfigPushInventoryAckDisposition | undefined;
    if (inventoryAck && scopes.includes('inventory')) {
        inventoryAck.assertBinding();
        let pending: ConfigPushInventoryReceipt | null;
        try {
            pending = await inventoryAck.store.read(inventoryAck.binding);
        } catch {
            return 'RETRY';
        }
        inventoryAck.assertBinding();
        if (pending) {
            if (!recordInventoryAck || !unresolvedAck || pending.eventId === eventId
                || pending.eventId !== unresolvedAck.receipt.eventId
                || event.status !== 'PROCESSING' || !Number.isSafeInteger(versions.inventory)
                || versions.inventory <= pending.inventoryVersion
                || state.versionHash === versionHash) return 'RETRY';
            supersede = unresolvedAck;
        }
    }
    // Each snapshot reference is immutable. A later request for the same
    // version cannot make it fresh. Leave it pending for a newer delivery.
    const rejectedInventoryKey = 'clic_pos_inventory_crossed_ack:' + JSON.stringify([
        boundTenantId, binding.storeId, terminalId, params.deviceId,
    ]);
    if (scopes.includes('inventory') && versions.inventory <= Number(localStorage.getItem(rejectedInventoryKey) || 0)
        && getConfigPushV2LocalVersion(state, 'inventory') < versions.inventory) return 'RETRY';
    const attempts = state.inFlight?.eventId === eventId ? Number(state.inFlight.attempts || 0) : 0;
    setConfigPushV2InFlight(eventId, snapshotId, versionHash, scopes, attempts, null);

    if (state.versionHash === versionHash && !loyaltyNeedsDownload) {
        if (v3Authority && scopes.some(scope => ['catalog', 'prices'].includes(scope))) {
            const { getLargeMasterSyncV3OperationalSession } = await import('../services/sync/LargeMasterSyncV3OperationalSession');
            await (await getLargeMasterSyncV3OperationalSession()).assertCurrent();
            assertBinding();
        }
        configPushV2Log('CONFIG_PUSH_V2_ALREADY_APPLIED', {
            outbox_id: eventId,
            event_type: 'CONFIG_PUSH_V2',
            snapshot_id: snapshotId,
            scopes,
            status: 'APPLIED',
        });
        configPushV2Log('config_snapshot_skipped_same_version', {
            event_id: eventId,
            snapshot_id: snapshotId,
            version_hash: versionHash,
            scopes,
            duration_ms: Date.now() - startedAt,
        });
        await ackApplied(eventId);
        clearConfigPushV2InFlight();
        configPushV2Log('config_push_v2_acknowledged', {
            event_id: eventId,
            snapshot_id: snapshotId,
            version_hash: versionHash,
            scopes,
            duration_ms: Date.now() - startedAt,
        });
        configPushV2Log('CONFIG_PUSH_V2_APPLY_COMPLETED', {
            outbox_id: eventId,
            event_type: 'CONFIG_PUSH_V2',
            snapshot_id: snapshotId,
            scopes,
            status: 'APPLIED',
            duration_ms: Date.now() - startedAt,
        });
        return 'APPLIED';
    }

    const staleScopesBase = scopes.filter((scope) => scope === 'loyalty'
        ? loyaltyNeedsDownload
        : Number(versions[scope] || 0) > getConfigPushV2LocalVersion(state, scope));
    // Keep the pair atomic only when the ERP snapshot reference authorizes both scopes.
    const couplesFiscalCatalog = scopes.includes('fiscal') && scopes.includes('catalog')
        && staleScopesBase.some((scope) => scope === 'catalog' || scope === 'fiscal');
    const staleScopes = couplesFiscalCatalog
        ? Array.from(new Set([...staleScopesBase, 'fiscal', 'catalog']))
        : staleScopesBase;
    if (supersede && (staleScopes.length !== 1 || staleScopes[0] !== 'inventory')) return 'RETRY';
    scopes.forEach((scope) => {
        configPushV2Log('config_push_v2_domain_version_compared', {
            reason: 'outbox_event',
            domain: scope,
            local_version: getConfigPushV2LocalVersion(state, scope),
            remote_version: Number(versions[scope] || 0),
            download_required: staleScopes.includes(scope),
        });
    });
    // A catalog-only version bump can use the existing projected item delta.
    // Keep the fiscal/catalog atomic snapshot path whenever fiscal also changed.
    const catalogOnlyChange = !v3Authority && staleScopesBase.length === 1
        && staleScopesBase[0] === 'catalog'
        && scopes.every((scope) => scope === 'catalog' || scope === 'fiscal')
        && getConfigPushV2LocalVersion(state, 'catalog') > 0
        && getConfigPushV2LocalVersion(state, 'fiscal') > 0
        && Number(versions.fiscal || 0) === getConfigPushV2LocalVersion(state, 'fiscal');
    if (catalogOnlyChange) {
        let deltaApplied = false;
        try {
            const { syncManager } = await import('../services/sync/SyncManager');
            const refreshed = await syncManager.refreshTerminalResolvedConfig(undefined, {
                forceRemoteFetch: true,
                requireCatalogDelta: true,
                masterScopes: ['items', 'customers', 'suppliers', 'sellers', 'pos_users', 'pos_roles'],
                resolvedScopes: ['catalog'],
                supplementalMode: 'skip',
            });
            deltaApplied = Boolean(refreshed);
        } catch (error) {
            configPushV2Log('config_push_v2_catalog_delta_fallback', {
                event_id: eventId,
                code: compactErrorDetail(error),
            });
        }
        if (deltaApplied) {
            writeConfigPushV2State({
                versionHash,
                domainVersions: {
                    ...(state.domainVersions || {}),
                    ...Object.fromEntries(scopes.map((scope) => [scope, Number(versions[scope] || 0)])),
                },
                appliedAt: new Date().toISOString(),
                inFlight: readConfigPushV2State().inFlight,
            });
            syncMetrics.markApplyFinished();
            await ackApplied(eventId);
            clearConfigPushV2InFlight();
            configPushV2Log('config_push_v2_catalog_delta_applied', {
                event_id: eventId,
                scopes,
                duration_ms: Date.now() - startedAt,
            });
            configPushV2Log('CONFIG_PUSH_V2_APPLY_COMPLETED', {
                outbox_id: eventId,
                event_type: 'CONFIG_PUSH_V2',
                snapshot_id: snapshotId,
                scopes,
                status: 'APPLIED',
                duration_ms: Date.now() - startedAt,
            });
            return 'APPLIED';
        }
    }
    if (staleScopes.length === 0) {
        if (v3Authority && scopes.some(scope => ['catalog', 'prices'].includes(scope))) {
            const { getLargeMasterSyncV3OperationalSession } = await import('../services/sync/LargeMasterSyncV3OperationalSession');
            await (await getLargeMasterSyncV3OperationalSession()).assertCurrent();
            assertBinding();
        }
        configPushV2Log('CONFIG_PUSH_V2_ALREADY_APPLIED', {
            outbox_id: eventId,
            event_type: 'CONFIG_PUSH_V2',
            snapshot_id: snapshotId,
            scopes,
            status: 'APPLIED',
        });
        writeConfigPushV2State({
            versionHash,
            domainVersions: {
                ...(state.domainVersions || {}),
                ...Object.fromEntries(scopes.filter(scope => scope !== 'loyalty')
                    .map(scope => [scope, Number(versions[scope] || 0)])),
            },
            appliedAt: new Date().toISOString(),
            inFlight: readConfigPushV2State().inFlight,
        });
        await ackApplied(eventId);
        clearConfigPushV2InFlight();
        configPushV2Log('config_push_v2_acknowledged', {
            event_id: eventId,
            snapshot_id: snapshotId,
            version_hash: versionHash,
            scopes,
            count: 0,
            duration_ms: Date.now() - startedAt,
        });
        configPushV2Log('CONFIG_PUSH_V2_APPLY_COMPLETED', {
            outbox_id: eventId,
            event_type: 'CONFIG_PUSH_V2',
            snapshot_id: snapshotId,
            scopes,
            status: 'APPLIED',
            duration_ms: Date.now() - startedAt,
        });
        return 'APPLIED';
    }

    let attempt = attempts;
    const maxAttemptsThisCycle = 3;
    let inventoryReceipt: ConfigPushInventoryReceipt | undefined;
    while (attempt < attempts + maxAttemptsThisCycle) {
        attempt += 1;
        setConfigPushV2InFlight(eventId, snapshotId, versionHash, staleScopes, attempt, null);
        try {
            configPushV2Log('config_snapshot_download_started', {
                event_id: eventId,
                snapshot_id: snapshotId,
                version_hash: versionHash,
                scopes: staleScopes,
                attempt,
            });
            const inventoryToken = staleScopes.includes('inventory') ? inventoryReadGeneration() : undefined;
            const result = await fetchConfigSnapshotV2({
                terminalId,
                snapshotId,
                versionHash,
                currentVersionHash: loyaltyNeedsDownload ? null : state.versionHash,
                scopes: staleScopes,
                deviceId: params.deviceId,
            });

            assertBinding();
            if (inventoryToken !== undefined) assertInventoryRead(inventoryToken);
            if (result.status === 304 && supersede) return 'RETRY';
            if (result.status === 304 && (loyaltyNeedsDownload ||
                (v3Authority && staleScopesBase.some(scope => ['catalog', 'prices'].includes(scope))))) {
                throw buildRetryableConfigPushV2Error('SYNC_SNAPSHOT_NOT_READY', 500);
            }
            if (result.status === 304) {
                configPushV2Log('CONFIG_PUSH_V2_ALREADY_APPLIED', {
                    outbox_id: eventId,
                    event_type: 'CONFIG_PUSH_V2',
                    snapshot_id: snapshotId,
                    scopes: staleScopes,
                    status: 'APPLIED',
                });
                await ackApplied(eventId);
                clearConfigPushV2InFlight();
                configPushV2Log('config_push_v2_acknowledged', {
                    event_id: eventId,
                    snapshot_id: snapshotId,
                    version_hash: versionHash,
                    scopes: staleScopes,
                    duration_ms: Date.now() - startedAt,
                });
                configPushV2Log('CONFIG_PUSH_V2_APPLY_COMPLETED', {
                    outbox_id: eventId,
                    event_type: 'CONFIG_PUSH_V2',
                    snapshot_id: snapshotId,
                    scopes: staleScopes,
                    status: 'APPLIED',
                    duration_ms: Date.now() - startedAt,
                });
                return 'APPLIED';
            }

            const snapshotPayload = result.payload || {};
            validateConfigSnapshotResponse({
                payload: snapshotPayload,
                snapshotId,
                versionHash,
                requestedScopes: staleScopes,
                tenantId: boundTenantId,
                terminalId,
            });

            await receivePosSecurityV2(snapshotPayload, 'config-snapshot');
            assertBinding();
            configPushV2Log('config_snapshot_downloaded', {
                event_id: eventId,
                snapshot_id: snapshotId,
                version_hash: versionHash,
                scopes: staleScopes,
                attempt,
                bytes_received: result.size,
            });

            const domains = normalizeConfigPushV2Domains(snapshotPayload.domains);
            const snapshotVersions = normalizeVersionsMap(snapshotPayload.versions);
            let loyaltyPolicy: { version: ErpLoyaltyPolicyVersion; enabled: boolean } | undefined;
            let scopesToApply = staleScopes;
            if (staleScopes.includes('loyalty')) {
                const version = Number(versions.loyalty);
                if (snapshotVersions.loyalty !== undefined && snapshotVersions.loyalty !== version) {
                    throw new Error('SYNC_SNAPSHOT_LOYALTY_VERSION_MISMATCH');
                }

                const loyaltyDomain = asObject(domains.loyalty);
                const domainStore = typeof loyaltyDomain.store_id === 'string'
                    ? normalizeOptional(loyaltyDomain.store_id) : null;
                const expectedStore = loyaltyScope.storeId?.toLowerCase() || null;
                if (domainStore && domainStore.toLowerCase() !== expectedStore) {
                    throw new Error('SYNC_SNAPSHOT_LOYALTY_STORE_MISMATCH');
                }

                if (version <= durableLoyaltyVersion) {
                    scopesToApply = staleScopes.filter(scope => scope !== 'loyalty');
                } else {
                    const { config: rawPolicy, ...campaigns } = asObject(loyaltyDomain.loyalty);
                    if (domainStore && rawPolicy == null) throw new Error('SYNC_SNAPSHOT_LOYALTY_POLICY_INVALID');
                    if (rawPolicy != null) {
                        if (expectedStore && !domainStore) {
                            if (!durableLoyaltyVersion) throw new Error('SYNC_SNAPSHOT_LOYALTY_STORE_REQUIRED');
                            // Old carriers may still contain applicable campaigns, but
                            // their program rule has no store authority.
                            domains.loyalty = { ...loyaltyDomain, loyalty: campaigns };
                            if (!(await buildConfigPushV2DomainWrites('loyalty', domains.loyalty)).length) {
                                scopesToApply = staleScopes.filter(scope => scope !== 'loyalty');
                            }
                        } else {
                            const policy = asObject(rawPolicy);
                            const enabled = policy.isEnabled ?? policy.is_enabled;
                            if (typeof enabled !== 'boolean') throw new Error('SYNC_SNAPSHOT_LOYALTY_POLICY_INVALID');
                            loyaltyPolicy = { version: { ...loyaltyScope, version }, enabled };
                        }
                    }
                }
            }

            const authorityChannel = syncPolicy.resolve().kind;
            if (usesLargeMasterSyncV3Authority(authorityChannel)) {
                assertLargeMasterSyncV3IncomingConfigMasters(snapshotPayload, authorityChannel);
                const prospectiveWrites = await Promise.all(scopesToApply.map(scope =>
                    buildConfigPushV2DomainWrites(scope, domains[scope], loyaltyPolicy?.version)));
                assertLargeMasterSyncV3ConfigWriteDestinations(
                    prospectiveWrites.flat().map(write => write.collection), authorityChannel);
            }

            const nextDomainVersions = { ...(state.domainVersions || {}) };
            let touchedCollections: string[] = [];
            const rollbackJournal: ConfigPushV2RollbackJournal = new Map();
            const applied = await commitInventoryRead(inventoryToken, () => withErpLoyaltyConfigWrite(async () => {
                try {
                    assertBinding();
                    const inventoryVersion = Number(snapshotVersions.inventory ?? versions.inventory);
                    const inventoryWrites = inventoryAck && recordInventoryAck && scopesToApply.length === 1 && scopesToApply[0] === 'inventory'
                        && Number.isSafeInteger(inventoryVersion) && inventoryVersion > 0
                        && inventoryVersion === versions.inventory
                        && extractMasterNumberRanges(domains.inventory).length === 0
                        ? await buildConfigPushV2DomainWrites('inventory', domains.inventory)
                        : [];
                    const writesStock = inventoryWrites.some(write => write.collection === 'productStocks');
                    const snapshotScopes = normalizeConfigPushV2Scopes(snapshotPayload.scopes);
                    if (supersede && (!writesStock || snapshotPayload.status !== 'success'
                        || snapshotScopes.length !== 1 || snapshotScopes[0] !== 'inventory'
                        || snapshotVersions.inventory !== versions.inventory)) return false;
                    if (inventoryAck && writesStock) {
                        inventoryReceipt = { binding: inventoryAck.binding, eventId, snapshotId, versionHash, inventoryVersion };
                        try {
                            await inventoryAck.store.commit(inventoryReceipt, inventoryWrites, inventoryAck.assertBinding, supersede);
                        } catch (error) {
                            inventoryAck.assertBinding();
                            throw buildRetryableConfigPushV2Error(compactErrorDetail(error), 500);
                        }
                        touchedCollections = inventoryWrites.map(write => write.collection);
                    } else if (couplesFiscalCatalog) {
                        touchedCollections = await applyConfigPushV2DomainsAtomically(scopesToApply, domains, assertBinding, configAuthority, loyaltyPolicy?.version);
                    } else {
                        for (const scope of scopesToApply) {
                            assertBinding();
                            touchedCollections.push(...await applyConfigPushV2Domain(
                                scope, domains[scope], rollbackJournal, assertBinding,
                                scopesToApply.length === 1 && scope === 'catalog', loyaltyPolicy?.version,
                            ));
                        }
                    }
                    if (loyaltyPolicy) {
                        const persisted = await db.get('config') as unknown as BusinessConfig;
                        const actual = readErpLoyaltyPolicyVersion(persisted, loyaltyPolicy.version);
                        if (actual?.version !== loyaltyPolicy.version.version || persisted.loyalty?.isEnabled !== loyaltyPolicy.enabled) {
                            throw new Error('CONFIG_PUSH_V2_CONFIG_PERSISTENCE_MISMATCH:loyalty');
                        }
                    }
                    for (const scope of scopesToApply) {
                        const touchedForScope = await buildConfigPushV2DomainWrites(scope, domains[scope]);
                        if (scope !== 'loyalty' || loyaltyPolicy) {
                            nextDomainVersions[scope] = Number(snapshotVersions[scope] ?? versions[scope] ?? 0);
                        }
                        configPushV2Log('config_snapshot_domain_applied', {
                            event_id: eventId,
                            snapshot_id: snapshotId,
                            version_hash: versionHash,
                            scopes: [scope],
                            count: touchedForScope.length,
                        });
                    }
                    if (v3Authority && staleScopesBase.some(scope => ['catalog', 'prices'].includes(scope))) {
                        const { persistLargeMasterSyncV3ConfigPushCatalog } = await import('../services/sync/LargeMasterSyncV3ConfigPush');
                        if (!configAuthority) throw new Error('SYNC_V3_REFRESH_AUTHORITY_CHANGED');
                        await persistLargeMasterSyncV3ConfigPushCatalog(assertBinding, configAuthority);
                    }
                    assertBinding();
                    // Do not activate a range from an event whose later domain fails.
                    // The independent monotonic range transaction runs only after all
                    // ordinary domain writes have been validated successfully.
                    const masterNumberRanges = scopesToApply.flatMap(scope => extractMasterNumberRanges(domains[scope]));
                    if (masterNumberRanges.length > 0) {
                        await persistMasterNumberRangesFromSnapshot(
                            { resolved: { master_number_ranges: masterNumberRanges } }, terminalId,
                        );
                    }
                    return true;
                } catch (error) {
                    assertBinding();
                    if (!couplesFiscalCatalog) {
                        await rollbackConfigPushV2Collections(rollbackJournal);
                    }
                    configPushV2Log('config_snapshot_apply_failed', {
                        event_id: eventId,
                        snapshot_id: snapshotId,
                        version_hash: versionHash,
                        scopes: staleScopes,
                        code: compactErrorDetail(error),
                        reason: (error as { bindingReason?: string })?.bindingReason,
                        rolled_back_collections: couplesFiscalCatalog ? 0 : rollbackJournal.size,
                        atomic_transaction: couplesFiscalCatalog,
                    });
                    throw error;
                }
            }));
            if (!applied) return 'RETRY';

            assertBinding();
            if (inventoryReceipt) inventoryAck?.assertBinding();
            writeConfigPushV2State({
                versionHash,
                domainVersions: supersede ? nextDomainVersions : {
                    ...nextDomainVersions,
                    ...Object.fromEntries(scopes.filter(scope => scope !== 'loyalty')
                        .map(scope => [scope, Number(versions[scope] || nextDomainVersions[scope] || 0)])),
                },
                appliedAt: new Date().toISOString(),
                inFlight: readConfigPushV2State().inFlight,
            });
            configPushV2Log('config_snapshot_version_persisted', {
                event_id: eventId,
                snapshot_id: snapshotId,
                version_hash: versionHash,
                scopes: staleScopes,
                domain_versions: nextDomainVersions,
            });
            if (v3Authority && staleScopesBase.some(scope => ['catalog', 'prices'].includes(scope))) {
                window.dispatchEvent(new CustomEvent('v3CatalogUpdated'));
            }
            await dispatchConfigPushV2CollectionUpdates(touchedCollections);
            syncMetrics.markApplyFinished();
            await ackApplied(eventId, inventoryReceipt);
            if (!inventoryReceipt) clearConfigPushV2InFlight();
            configPushV2Log('config_push_v2_acknowledged', {
                event_id: eventId,
                snapshot_id: snapshotId,
                version_hash: versionHash,
                scopes: staleScopes,
                duration_ms: Date.now() - startedAt,
            });
            configPushV2Log('CONFIG_PUSH_V2_APPLY_COMPLETED', {
                outbox_id: eventId,
                event_type: 'CONFIG_PUSH_V2',
                snapshot_id: snapshotId,
                scopes: staleScopes,
                status: 'APPLIED',
                duration_ms: Date.now() - startedAt,
            });
            return 'APPLIED';
        } catch (error) {
            const requestError = error as SyncRequestError;
            const retryAfterMs = Math.min(
                10000,
                Math.max(requestError.retryAfterMs || 500, 500 * (2 ** Math.max(0, attempt - 1)))
            );
            const code = requestError.code || compactErrorDetail(error);
            assertBinding();
            if (inventoryReceipt) inventoryAck?.assertBinding();
            setConfigPushV2InFlight(eventId, snapshotId, versionHash, staleScopes, attempt, code);
            // The commit response can be lost. Keep the ERP event pending until a
            // later cycle can read and reconcile the SQLite receipt.
            if (code === crossedAck) {
                localStorage.setItem(rejectedInventoryKey, String(Math.max(versions.inventory,
                    Number(localStorage.getItem(rejectedInventoryKey) || 0))));
                return 'RETRY';
            }
            if (inventoryReceipt || code === 'ERP_STOCK_OPENING_AWAITING_SALE_ACK') return 'RETRY';
            // An ambiguous ACK must not reapply an already persisted catalog in this cycle.
            if (requestError.retryable && readConfigPushV2State().versionHash === versionHash) return 'RETRY';

            if (requestError.retryable || requestError.status === 503 || requestError.status === 0) {
                configPushV2Log(requestError.status === 503 ? 'config_snapshot_building' : 'config_push_v2_retry_scheduled', {
                    event_id: eventId,
                    snapshot_id: snapshotId,
                    version_hash: versionHash,
                    scopes: staleScopes,
                    attempt,
                    code,
                    retry_after_ms: retryAfterMs,
                });
                await delay(retryAfterMs);
                continue;
            }

            throw error;
        }
    }

    configPushV2Log('config_push_v2_retry_scheduled', {
        event_id: eventId,
        snapshot_id: snapshotId,
        version_hash: versionHash,
        scopes: staleScopes,
        attempt,
        code: 'RETRY_LIMIT_THIS_CYCLE',
    });
    return 'RETRY';
};

export const isLifecycleActivationBlocked = (activation?: SyncActivationState | null): boolean => {
    if (!activation) return false;

    const mode = normalizeActivationMode(activation.mode);
    const reason = normalizeActivationReason(activation.reason);
    const billingStatus = normalizeActivationBillingStatus(activation.billing_status);

    return (
        activation.erp_enabled === false
        || activation.terminal_active === false
        || activation.kill_switch_active === true
        || mode === 'LICENSE_BLOCKED'
        || mode === 'TERMINAL_BLOCKED'
        || mode === 'ERP_DISABLED'
        || reason === 'TERMINAL_DISABLED'
        || (Boolean(billingStatus) && billingStatus !== 'ACTIVE')
    );
};

export const getLifecycleActivationBlockMessage = (activation?: SyncActivationState | null): string => {
    if (!activation) {
        return 'Servicio Suspendido.';
    }

    const mode = normalizeActivationMode(activation.mode);
    const reason = normalizeActivationReason(activation.reason);
    const billingStatus = normalizeActivationBillingStatus(activation.billing_status);

    if (mode === 'TERMINAL_BLOCKED' || reason === 'TERMINAL_DISABLED' || activation.terminal_active === false) {
        return 'Esta terminal ha sido desactivada temporalmente desde el Panel de Control.';
    }

    if (mode === 'ERP_DISABLED' || activation.erp_enabled === false) {
        return 'El tenant está activo solo para POS local; la integración ERP está deshabilitada.';
    }

    if (billingStatus && billingStatus !== 'ACTIVE') {
        return billingStatus.replace(/_/g, ' ');
    }

    return normalizeOptional(activation.reason) || 'Servicio Suspendido.';
};

export const getLifecycleBlockingMessageFromError = (error: unknown): string | null => {
    const requestError = error as SyncRequestError | null;
    const code = normalizeActivationReason(requestError?.code || null);
    const message = normalizeOptional(requestError?.message || null).toLowerCase();
    const payloadActivation = asObject<{ activation?: SyncActivationState | null }>(requestError?.payload).activation || null;

    if (payloadActivation && isLifecycleActivationBlocked(payloadActivation)) {
        return getLifecycleActivationBlockMessage(payloadActivation);
    }

    if (
        code === 'DEVICE_SUPERSEDED'
        || message.includes('ya no es la terminal autorizada')
        || message.includes('dispositivo ya no está autorizado')
        || message.includes('dispositivo ya no esta autorizado')
    ) {
        return DEVICE_SUPERSEDED_MESSAGE;
    }

    if (
        code === 'LICENSE_BLOCKED'
        || code === 'TERMINAL_DISABLED'
        || code === 'LICENSE_EXCEEDED_INACTIVE'
        || message.includes('terminal ha sido desactivada')
        || message.includes('licencia actual no permite')
        || message.includes('integración erp está deshabilitada')
        || message.includes('integracion erp esta deshabilitada')
    ) {
        if (code === 'TERMINAL_DISABLED' || code === 'LICENSE_EXCEEDED_INACTIVE' || message.includes('terminal ha sido desactivada')) {
            return 'Esta terminal ha sido desactivada temporalmente desde el Panel de Control.';
        }

        if (message.includes('integración erp está deshabilitada') || message.includes('integracion erp esta deshabilitada')) {
            return 'El tenant está activo solo para POS local; la integración ERP está deshabilitada.';
        }

        return 'Servicio Suspendido.';
    }

    return null;
};
const toFiniteNumber = (value: unknown): number | null => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
};
const pickBoolean = (...values: unknown[]): boolean | undefined => {
    for (const value of values) {
        if (typeof value === 'boolean') {
            return value;
        }
    }
    return undefined;
};
const resolveDeviceRole = (value: unknown): DeviceRole => {
    return normalizeDeviceRoleValue(value);
};
const resolveAuthLevel = (value: unknown): AuthLevel | null => {
    const normalized = normalizeOptional(String(value || '')).toUpperCase();
    if (normalized === AuthLevel.HEADLESS) {
        return AuthLevel.HEADLESS;
    }
    if (normalized === AuthLevel.USER_REQUIRED) {
        return AuthLevel.USER_REQUIRED;
    }
    return null;
};

const normalizeSyncApiBase = (value?: string | null): string =>
    normalizeErpSyncApiBase(value) || '';

const getSyncApiBase = () => resolveErpSyncApiBase() || '';

const isConfigured = () => Boolean(getSyncApiBase());

const readRuntimeDeviceInfo = async (): Promise<RuntimeDeviceInfo | null> => {
    try {
        const runtimeWindow = window as any;

        if (typeof runtimeWindow.ClicPOSNativePrinter?.getDeviceInfo === 'function') {
            return await runtimeWindow.ClicPOSNativePrinter.getDeviceInfo();
        }

        if (typeof runtimeWindow.AndroidPrinter?.getDeviceInfo === 'function') {
            const raw = runtimeWindow.AndroidPrinter.getDeviceInfo();
            return raw ? JSON.parse(raw) : null;
        }
    } catch (error) {
        console.warn('[erpSyncLifecycle] no se pudo leer el runtime nativo:', error);
    }

    return null;
};

const resolveRuntimeTelemetry = async () => {
    const deviceInfo = await readRuntimeDeviceInfo();
    const reportedLocalIps = deviceInfo?.localIps;
    const localIps = Array.from(
        new Set(
            [
                normalizeOptional(deviceInfo?.localIp || null),
                ...(Array.isArray(reportedLocalIps) ? reportedLocalIps : []).map((value) => normalizeOptional(value || null)),
            ].filter(Boolean)
        )
    );

    return {
        appVersion: normalizeOptional(deviceInfo?.versionName || null) || null,
        ipAddress: localIps[0] || null,
    };
};

const readJson = async <T>(response: Response): Promise<T> => {
    const payload = await response.json().catch(() => ({}));

    if (!response.ok) {
        const message = typeof payload?.message === 'string'
            ? payload.message
            : 'ERP sync lifecycle request failed';
        const error = new Error(message) as SyncRequestError;
        error.status = response.status;
        error.code = typeof payload?.code === 'string' ? payload.code : null;
        error.payload = payload;
        const backendCode = normalizeOptional(error.code || null).toUpperCase();
        if (
            (response.status === 401 || response.status === 403)
            && ['SYNC_TOKEN_MISSING', 'SYNC_TOKEN_INVALID', 'SYNC_SCOPE_FORBIDDEN'].includes(backendCode)
        ) {
            if (backendCode !== 'SYNC_SCOPE_FORBIDDEN') {
                clearStoredSyncToken();
            }
            const credentials = readTerminalCredentialsSync();
            saveTerminalCredentialsSync({
                terminalId: credentials.terminalId || null,
                erpTerminalId: credentials.erpTerminalId || credentials.terminalId || null,
                deviceId: credentials.deviceId || resolveLocalDeviceId() || null,
                authStatus: 'NEEDS_REAUTH',
                lastAuthError: backendCode,
            });
            localStorage.setItem('clic_sync_auth_status', 'NEEDS_REAUTH');
            localStorage.setItem('clic_sync_last_auth_error', backendCode);
            setTerminalBindingDiagnosticStatus('NEEDS_REAUTH');
            setCatalogDiagnosticStatus('AUTH_ERROR');
            setSalesPushDiagnosticStatus('LOCKED_AUTH_REQUIRED');
            setSyncAuthDiagnosticStatus('NEEDS_REAUTH');
            error.retryable = true;
            error.retryAfterMs = 5 * 60_000;
            window.dispatchEvent(new CustomEvent('clic-pos-sync-auth-required', {
                detail: {
                    code: backendCode,
                    nextAction: backendCode === 'SYNC_SCOPE_FORBIDDEN'
                        ? 'REPAIR_TERMINAL_SCOPE'
                        : 'REPAIR_TERMINAL_PAIRING',
                },
            }));
        }
        throw error;
    }

    return payload as T;
};

const shouldRecoverErpBinding = (error: unknown) => {
    const requestError = error as SyncRequestError | null;
    const code = normalizeOptional(requestError?.code || null).toUpperCase();
    const message = normalizeOptional(requestError?.message || null).toLowerCase();

    return (
        requestError?.status === 404
        || message.includes('terminal no encontrada')
    );
};

const recoverErpSyncBinding = async (params: EnsureLifecycleParams) => {
    clearStoredErpSyncBinding();

    const bootstrap = await bootstrapErpSyncLifecycle(params.deviceId);
    const recoveredBinding = getStoredErpSyncBinding();

    let registered: SyncRegisterResponse | null = null;

    if (!recoveredBinding.terminalId) {
        registered = await registerErpSyncTerminal({
            ...params,
            companyId: params.companyId || recoveredBinding.companyId,
            storeId: params.storeId || recoveredBinding.storeId,
        });
    }

    const heartbeat = await heartbeatErpSyncTerminal(params, params.deviceId);
    return { bootstrap, registered, heartbeat };
};

const persistBinding = (
    terminal: SyncTerminalRecord | null | undefined,
    identity?: TenantIdentity | null,
    overrides?: {
        localTerminalId?: string | null;
        terminalName?: string | null;
    }
) => {
    const canonicalTerminalId = resolveCanonicalErpTerminalId(terminal);
    if (!terminal || !canonicalTerminalId) return;

    const currentIdentity = identity || getStoredTenantIdentity();
    const tenantId = normalizeOptional(currentIdentity.tenantId || terminal.tenant_id || null);
    const localTerminalId = normalizeOptional(
        overrides?.localTerminalId
        || localStorage.getItem(SYNC_BINDING_LOCAL_TERMINAL_KEY)
        || null
    );
    const terminalName = normalizeOptional(
        overrides?.terminalName
        || terminal.name
        || localStorage.getItem(SYNC_BINDING_TERMINAL_NAME_KEY)
        || null
    );

    if (tenantId) {
        localStorage.setItem(SYNC_BINDING_TENANT_KEY, tenantId);
    }

    localStorage.setItem(SYNC_BINDING_TERMINAL_KEY, canonicalTerminalId);

    if (localTerminalId) {
        localStorage.setItem(SYNC_BINDING_LOCAL_TERMINAL_KEY, localTerminalId);
    }

    if (terminalName) {
        localStorage.setItem(SYNC_BINDING_TERMINAL_NAME_KEY, terminalName);
    }

    if (terminal.company_id) {
        localStorage.setItem(SYNC_BINDING_COMPANY_KEY, terminal.company_id);
    }

    if (terminal.store_id) {
        setErpLoyaltyBindingStoreId(localStorage, terminal.store_id);
    }

    if (terminal.last_seen) {
        localStorage.setItem(SYNC_BINDING_LAST_SEEN_KEY, terminal.last_seen);
    }

    if (terminal.status) {
        localStorage.setItem(SYNC_BINDING_STATUS_KEY, terminal.status);
    }
    saveTerminalCredentialsSync({
        terminalId: canonicalTerminalId,
        erpTerminalId: canonicalTerminalId,
        ...(tenantId ? { tenantId, erpTenantId: tenantId } : {}),
        ...(terminal.company_id ? { companyId: terminal.company_id } : {}),
        ...(terminal.store_id ? { storeId: terminal.store_id } : {}),
    });
};

export const persistStoredErpSyncBinding = (input: {
    tenantId?: string | null;
    terminalId?: string | null;
    terminalUuid?: string | null;
    localTerminalId?: string | null;
    terminalName?: string | null;
    companyId?: string | null;
    storeId?: string | null;
    lastSeen?: string | null;
    status?: string | null;
}) => {
    const tenantId = normalizeOptional(input.tenantId || null);
    const terminalId = normalizeCanonicalErpTerminalId(input.terminalId);
    const terminalUuid = normalizeCanonicalErpTerminalId(input.terminalUuid);
    const localTerminalId = normalizeOptional(input.localTerminalId || null);
    const terminalName = normalizeOptional(input.terminalName || null);
    const companyId = normalizeOptional(input.companyId || null);
    const storeId = normalizeOptional(input.storeId || null);
    const lastSeen = normalizeOptional(input.lastSeen || null);
    const status = normalizeOptional(input.status || null);

    if (tenantId) {
        localStorage.setItem(SYNC_BINDING_TENANT_KEY, tenantId);
    }

    if (terminalId) {
        localStorage.setItem(SYNC_BINDING_TERMINAL_KEY, terminalId);
    } else if (input.terminalId) {
        localStorage.removeItem(SYNC_BINDING_TERMINAL_KEY);
    }

    if (terminalUuid) {
        localStorage.setItem(SYNC_BINDING_TERMINAL_UUID_KEY, terminalUuid);
    } else if (input.terminalUuid) {
        localStorage.removeItem(SYNC_BINDING_TERMINAL_UUID_KEY);
    }

    if (localTerminalId) {
        localStorage.setItem(SYNC_BINDING_LOCAL_TERMINAL_KEY, localTerminalId);
    }

    if (terminalName) {
        localStorage.setItem(SYNC_BINDING_TERMINAL_NAME_KEY, terminalName);
    }

    if (companyId) {
        localStorage.setItem(SYNC_BINDING_COMPANY_KEY, companyId);
    }

    if (storeId) {
        setErpLoyaltyBindingStoreId(localStorage, storeId);
    }

    if (lastSeen) {
        localStorage.setItem(SYNC_BINDING_LAST_SEEN_KEY, lastSeen);
    }

    if (status) {
        localStorage.setItem(SYNC_BINDING_STATUS_KEY, status);
    }
    saveTerminalCredentialsSync({
        ...(terminalId ? { terminalId, erpTerminalId: terminalId } : {}),
        ...(tenantId ? { tenantId, erpTenantId: tenantId } : {}),
        ...(companyId ? { companyId } : {}),
        ...(storeId ? { storeId } : {}),
    });
};

export type ErpSyncAuthIdentity = {
    terminalId: string | null;
    terminalUuid: string | null;
    tenantId: string | null;
    companyId: string | null;
    storeId: string | null;
    deviceId: string | null;
};

export const persistErpSyncAuthIdentity = (
    payload: unknown,
    fallbackTerminalId?: string | null
): ErpSyncAuthIdentity => {
    const root = asObject<Record<string, unknown>>(payload);
    const operationalIdentity = asObject<Record<string, unknown>>(root.operational_identity);
    const terminal = asObject<Record<string, unknown>>(root.terminal);

    const terminalId = resolveCanonicalErpTerminalId(root, terminal, fallbackTerminalId) || null;
    const terminalUuid =
        normalizeCanonicalErpTerminalId(root.terminal_uuid)
        || normalizeCanonicalErpTerminalId(root.terminalUuid)
        || normalizeCanonicalErpTerminalId(terminal.uuid)
        || terminalId;
    const tenantId =
        normalizeOptional(String(operationalIdentity.tenant_id || root.tenant_id || terminal.tenant_id || ''))
        || null;
    const companyId =
        normalizeOptional(String(operationalIdentity.company_id || root.company_id || terminal.company_id || ''))
        || null;
    const storeId =
        normalizeOptional(String(operationalIdentity.store_id || root.store_id || terminal.store_id || ''))
        || null;
    const deviceId =
        normalizeOptional(String(root.device_id || root.deviceId || terminal.device_id || ''))
        || null;

    persistStoredErpSyncBinding({
        tenantId,
        terminalId,
        terminalUuid,
        companyId,
        storeId,
    });

    if (tenantId) {
        localStorage.setItem('active_tenant_id', tenantId);
        localStorage.setItem('clic_tenant_id', tenantId);
    }

    if (deviceId) {
        persistLocalDeviceId(deviceId);
    }

    return {
        terminalId,
        terminalUuid,
        tenantId,
        companyId,
        storeId,
        deviceId,
    };
};

export const erpSyncAuthRequiresFullBootstrap = (payload: unknown): boolean => {
    const root = asObject<Record<string, unknown>>(payload);
    const syncState = asObject<Record<string, unknown>>(root.sync_state);
    const resetReason = normalizeOptional(String(syncState.reset_reason || root.bootstrap_reason || '')).toUpperCase();

    return (
        root.requires_full_bootstrap === true
        || root.sync_reset_required === true
        || resetReason === 'TERMINAL_TAKEOVER'
    );
};

export const clearErpIncrementalSyncState = () => {
    const removeByPrefix = (storage: Storage, prefixes: string[]) => {
        const keys: string[] = [];
        for (let index = 0; index < storage.length; index += 1) {
            const key = storage.key(index);
            if (key && prefixes.some((prefix) => key.startsWith(prefix))) {
                keys.push(key);
            }
        }
        keys.forEach((key) => storage.removeItem(key));
    };

    removeByPrefix(localStorage, [
        'clic_pos_collection_timestamp_cursor:',
        'clic_pos_terminal_catalog_cursor:',
        'clic_pos_terminal_manifest_cursor_map:',
        'clic_pos_terminal_config_',
        'clic_erp_manifest_',
        'clic_erp_config_',
        'clic_erp_inventory_',
        'clic_erp_product_prices_',
        'erp_manifest_',
        'erp_inventory_',
        'erp_product_prices_',
    ]);

    removeByPrefix(sessionStorage, [
        'clic_pos_terminal_startup_manifest_synced:',
    ]);

    localStorage.removeItem(TERMINAL_CONFIG_PENDING_SNAPSHOT_KEY);
    localStorage.removeItem(TERMINAL_CONFIG_RESTART_NOTICE_KEY);
};

export const markErpFullBootstrapRequired = (payload: unknown) => {
    const root = asObject<Record<string, unknown>>(payload);
    const syncState = asObject<Record<string, unknown>>(root.sync_state);
    const reason =
        normalizeOptional(String(syncState.reset_reason || root.bootstrap_reason || 'TERMINAL_TAKEOVER'))
        || 'TERMINAL_TAKEOVER';

    const alreadyMarked =
        localStorage.getItem(ERP_FULL_BOOTSTRAP_REQUIRED_KEY) === 'true'
        && localStorage.getItem(ERP_FULL_BOOTSTRAP_REASON_KEY) === reason;

    localStorage.setItem(ERP_FULL_BOOTSTRAP_REQUIRED_KEY, 'true');
    localStorage.setItem(ERP_FULL_BOOTSTRAP_REASON_KEY, reason);
    if (alreadyMarked) return;

    window.dispatchEvent(new CustomEvent(ERP_FULL_BOOTSTRAP_REQUIRED_EVENT, {
        detail: {
            reason,
            payload,
        },
    }));
};

const clearBindingIfTenantChanged = (identity: TenantIdentity) => {
    const currentTenantId = normalizeOptional(identity.tenantId || null);
    const activeErpTenantId = normalizeOptional(localStorage.getItem('active_tenant_id'));
    const boundTenantId = normalizeOptional(localStorage.getItem(SYNC_BINDING_TENANT_KEY));

    const matchesRuntimeTenant =
        (currentTenantId && currentTenantId === boundTenantId) ||
        (activeErpTenantId && activeErpTenantId === boundTenantId);

    if (boundTenantId && !matchesRuntimeTenant && currentTenantId) {
        clearStoredErpSyncBinding();
    }
};

const buildDeviceHeaders = (deviceId?: unknown): Record<string, string> => {
    const resolvedDeviceId = normalizeOptional(String(deviceId || resolveLocalDeviceId() || ''));
    const credentials = readTerminalCredentialsSync();
    const deviceToken = normalizeOptional(getSyncDeviceToken() || credentials.deviceToken || '');
    return {
        ...buildTerminalSyncAuthHeaders(),
        ...(deviceToken ? { 'X-Device-Token': deviceToken } : {}),
        ...(resolvedDeviceId
        ? {
            'X-Device-Id': resolvedDeviceId,
            'X-POS-Device-Id': resolvedDeviceId,
        }
        : {}),
    };
};

let diagnosticRequestSequence = 0;
const fetchLifecycleRequest = async (input: string, init: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const timeoutId = globalThis.setTimeout(
        () => controller.abort(),
        ERP_SYNC_LIFECYCLE_REQUEST_TIMEOUT_MS,
    );
    let operation: string | undefined;
    try {
        const path = new URL(input).pathname;
        operation = path.endsWith('/outbox/pull') ? 'OUTBOX_PULL' : path.endsWith('/outbox/ack') ? 'OUTBOX_ACK'
            : path.includes('/config-snapshots/') ? 'CONFIG_SNAPSHOT' : undefined;
    } catch { /* Diagnostics must not change URL/error handling. */ }
    const requestSequence = ++diagnosticRequestSequence;
    const diagnosticStart = Date.now();
    if (operation) recordConfigPushNativeDiagnostic('HTTP_REQUEST_STARTED', {
        operation, request_sequence: requestSequence, status: 'STARTED',
    });

    try {
        const response = await fetch(input, {
            ...init,
            signal: controller.signal,
        });
        if (operation) recordConfigPushNativeDiagnostic('HTTP_REQUEST_COMPLETED', {
            operation, request_sequence: requestSequence, status: response.ok ? 'COMPLETED' : 'FAILED',
            http_status: response.status, duration_ms: Date.now() - diagnosticStart,
        });
        return response;
    } catch (error) {
        if (operation) recordConfigPushNativeDiagnostic('HTTP_REQUEST_COMPLETED', {
            operation, request_sequence: requestSequence, status: 'FAILED', http_status: 0,
            code: controller.signal.aborted ? 'ERP_SYNC_TIMEOUT' : 'ERP_SYNC_HTTP_NETWORK_ERROR',
            duration_ms: Date.now() - diagnosticStart,
        });
        if (controller.signal.aborted) {
            const timeoutError = new Error(
                `ERP sync lifecycle request timed out after ${ERP_SYNC_LIFECYCLE_REQUEST_TIMEOUT_MS}ms`,
            ) as SyncRequestError;
            timeoutError.code = 'ERP_SYNC_TIMEOUT';
            timeoutError.retryable = true;
            throw timeoutError;
        }
        throw error;
    } finally {
        globalThis.clearTimeout(timeoutId);
    }
};

const postJson = async <T>(path: string, body: Record<string, unknown>, expectedSuccessStatus?: number): Promise<T> => {
    const baseUrl = getSyncApiBase();
    if (!baseUrl) {
        throw new Error('ERP sync lifecycle URL is not configured');
    }

    const response = await fetchLifecycleRequest(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...buildDeviceHeaders(body.device_id as string | null | undefined),
        },
        body: JSON.stringify(body),
    });

    if (expectedSuccessStatus && response.ok && response.status !== expectedSuccessStatus) {
        throw new Error('CONFIG_PUSH_V2_ACK_RECEIPT_MISMATCH');
    }
    return readJson<T>(response);
};

const getJson = async <T>(path: string, query: Record<string, string | number | null | undefined>): Promise<T> => {
    const baseUrl = getSyncApiBase();
    if (!baseUrl) {
        throw new Error('ERP sync lifecycle URL is not configured');
    }

    const searchParams = new URLSearchParams();
    Object.entries(query).forEach(([key, value]) => {
        if (value === null || value === undefined || value === '') return;
        searchParams.set(key, String(value));
    });

    const response = await fetchLifecycleRequest(`${baseUrl}${path}?${searchParams.toString()}`, {
        method: 'GET',
        headers: {
            'Content-Type': 'application/json',
            ...buildDeviceHeaders(query.device_id as string | number | null | undefined),
        },
    });

    return readJson<T>(response);
};

const persistTerminalConfigRestartNotice = (event: SyncOutboxEvent) => {
    const payload = asObject<Record<string, unknown>>(event.payload);
    const terminalConfig = asObject<Record<string, unknown>>(payload.terminal_config);
    const terminalId =
        normalizeOptional(String(payload.terminalId || ''))
        || normalizeOptional(String(payload.terminal_id || ''))
        || normalizeOptional(String(terminalConfig.terminal_id || ''))
        || null;

    const notice = {
        receivedAt: new Date().toISOString(),
        eventId: normalizeOptional(event.id || null) || null,
        terminalId,
    };

    localStorage.setItem(TERMINAL_CONFIG_RESTART_NOTICE_KEY, JSON.stringify(notice));
    window.dispatchEvent(new CustomEvent('terminalConfigRestartRequired', { detail: notice }));
};

const persistPendingTerminalConfigSnapshot = (event: SyncOutboxEvent) => {
    const payload = asObject<Record<string, unknown>>(event.payload);
    const terminalConfig = asObject<Record<string, unknown>>(payload.terminal_config);
    const requestedScopes = extractTerminalConfigRequestedScopes(payload);
    const binding = getStoredErpSyncBinding();

    if (Object.keys(terminalConfig).length === 0) {
        if (requestedScopes.selective) {
            window.dispatchEvent(new CustomEvent('terminalConfigSyncRequested', {
                detail: {
                    source: 'erp_outbox',
                    eventId: normalizeOptional(event.id || null) || null,
                    terminalId:
                        normalizeOptional(String(payload.terminal_id || ''))
                        || normalizeOptional(String(payload.terminalId || ''))
                        || binding.terminalId
                        || null,
                    localTerminalId:
                        normalizeOptional(String(payload.local_terminal_id || ''))
                        || binding.localTerminalId
                        || null,
                    masterScopes: requestedScopes.masterScopes || [],
                    blockScopes: requestedScopes.blockScopes || [],
                    resolvedScopes: requestedScopes.resolvedScopes || [],
                    selective: true,
                },
            }));
        }
        return;
    }

    const pendingSnapshot = {
        receivedAt: new Date().toISOString(),
        eventId: normalizeOptional(event.id || null) || null,
        erpTerminalId:
            normalizeOptional(String(payload.terminal_id || ''))
            || normalizeOptional(String(terminalConfig.terminal_id || ''))
            || binding.terminalId
            || null,
        localTerminalId:
            normalizeOptional(String(payload.local_terminal_id || ''))
            || binding.localTerminalId
            || null,
        masterScopes: requestedScopes.selective ? (requestedScopes.masterScopes || []) : undefined,
        blockScopes: requestedScopes.selective ? (requestedScopes.blockScopes || []) : undefined,
        resolvedScopes: requestedScopes.selective ? (requestedScopes.resolvedScopes || []) : undefined,
        snapshot: sanitizeTerminalSnapshotFiscalSecrets(terminalConfig as TerminalConfigSnapshot),
    };

    localStorage.setItem(TERMINAL_CONFIG_PENDING_SNAPSHOT_KEY, JSON.stringify(pendingSnapshot));
    window.dispatchEvent(new CustomEvent('terminalConfigSyncRequested', {
        detail: {
            source: 'erp_outbox',
            eventId: normalizeOptional(event.id || null) || null,
            terminalId: pendingSnapshot.erpTerminalId,
            localTerminalId: pendingSnapshot.localTerminalId,
            ...(requestedScopes.selective ? {
                masterScopes: requestedScopes.masterScopes || [],
                blockScopes: requestedScopes.blockScopes || [],
                resolvedScopes: requestedScopes.resolvedScopes || [],
                selective: true,
            } : {}),
        },
    }));
};

const buildCompatibleDeviceRoleConfig = (
    currentRoleConfig: DeviceRoleConfig | null | undefined,
    incomingRoleConfig: unknown
): DeviceRoleConfig => {
    const current = currentRoleConfig && typeof currentRoleConfig === 'object'
        ? currentRoleConfig
        : null;
    const incoming = asObject<Record<string, unknown>>(incomingRoleConfig);
    const incomingUi = asObject<Record<string, unknown>>(incoming.uiSettings);
    const incomingHardware = asObject<Record<string, unknown>>(incoming.hardwareConfig);
    const role = resolveDeviceRole(incoming.role || current?.role || DeviceRole.STANDARD_POS);
    const defaults = getDefaultRoleConfig(role);
    const roleChanged = Boolean(current?.role) && current?.role !== role;
    const currentUi = !roleChanged ? asObject<Record<string, unknown>>(current?.uiSettings) : {};
    const currentHardware = !roleChanged ? asObject<Record<string, unknown>>(current?.hardwareConfig) : {};
    const currentEscapeHatch = !roleChanged
        ? asObject<Record<string, unknown>>(currentUi.escapeHatch)
        : {};
    const incomingEscapeHatch = asObject<Record<string, unknown>>(incomingUi.escapeHatch);
    const currentAdminPin = normalizeOptional(String(current?.uiSettings?.escapeHatch?.adminPin || ''));
    const allowedModules = normalizeAllowedModules(incoming.allowedModules);
    const currentAllowedModules = Array.isArray(current?.allowedModules)
        ? normalizeAllowedModules(current.allowedModules)
        : [];
    const defaultAllowedModules = normalizeAllowedModules(defaults.allowedModules);
    const resolvedAllowedModules = allowedModules.length > 0
        ? allowedModules
        : currentAllowedModules.length > 0 && !roleChanged
            ? currentAllowedModules
            : defaultAllowedModules;
    const roleChangedToHeadless = roleChanged && defaults.authLevel === AuthLevel.HEADLESS;
    const touchTargetSize = toFiniteNumber(
        incomingUi.touchTargetSize
        ?? (!roleChangedToHeadless ? incoming.touchTargetSize : undefined)
        ?? currentUi.touchTargetSize
        ?? defaults.uiSettings.touchTargetSize
    ) ?? defaults.uiSettings.touchTargetSize;
    const fullscreenForced = pickBoolean(
        incoming.fullscreenForced,
        incomingUi.fullscreenForced,
        currentUi.fullscreenForced,
        defaults.uiSettings.fullscreenForced
    ) ?? defaults.uiSettings.fullscreenForced;
    const navigationLocked = pickBoolean(
        incoming.navigationLocked,
        incomingUi.navigationLocked,
        currentUi.navigationLocked,
        defaults.uiSettings.navigationLocked
    ) ?? defaults.uiSettings.navigationLocked;
    const incomingAuthLevel = resolveAuthLevel(incoming.authLevel);
    const authLevel =
        roleChangedToHeadless && incomingAuthLevel === AuthLevel.USER_REQUIRED
            ? defaults.authLevel
            : incomingAuthLevel
            || (!roleChanged ? resolveAuthLevel(current?.authLevel) : null)
            || defaults.authLevel;
    const defaultRoute = normalizeOptional(String(incoming.defaultRoute || ''))
        || (!roleChanged ? normalizeOptional(String(current?.defaultRoute || '')) : '')
        || defaults.defaultRoute;
    const apiToken = normalizeOptional(String(incoming.apiToken || ''))
        || normalizeOptional(String(current?.apiToken || ''))
        || undefined;

    return {
        ...defaults,
        ...(roleChanged ? {} : current || {}),
        ...incoming,
        role,
        authLevel,
        defaultRoute,
        apiToken,
        allowedModules: resolvedAllowedModules,
        uiSettings: {
            ...defaults.uiSettings,
            ...currentUi,
            ...incomingUi,
            fullscreenForced,
            touchTargetSize,
            navigationLocked,
            escapeHatch: {
                ...defaults.uiSettings.escapeHatch,
                ...currentEscapeHatch,
                ...incomingEscapeHatch,
                ...(currentAdminPin && !normalizeOptional(String(incomingEscapeHatch.adminPin || ''))
                    ? { adminPin: currentAdminPin }
                    : {}),
            },
        },
        hardwareConfig: {
            ...defaults.hardwareConfig,
            ...currentHardware,
            ...incomingHardware,
        },
    };
};

const buildIncomingConfigPushDeviceRole = (
    snapshot: Record<string, unknown>,
    incomingConfig: Record<string, unknown>
): Record<string, unknown> => {
    const resolved = asObject<Record<string, unknown>>(snapshot.resolved);
    const resolvedIdentity = asObject<Record<string, unknown>>(resolved.identity);
    const resolvedTerminal = asObject<Record<string, unknown>>(resolved.terminal);
    const camelRole = asObject<Record<string, unknown>>(incomingConfig.deviceRole);
    const snakeRole = asObject<Record<string, unknown>>(incomingConfig.device_role);
    const resolvedCamelRole = asObject<Record<string, unknown>>(resolved.deviceRole);
    const resolvedSnakeRole = asObject<Record<string, unknown>>(resolved.device_role);
    const roleValue = resolveDeviceRoleValue([
        camelRole.role,
        camelRole.device_role,
        camelRole.deviceRole,
        camelRole.role_code,
        camelRole.device_role_code,
        snakeRole.role,
        snakeRole.device_role,
        snakeRole.deviceRole,
        snakeRole.role_code,
        snakeRole.device_role_code,
        incomingConfig.deviceRole,
        incomingConfig.device_role,
        incomingConfig.terminalType,
        incomingConfig.terminal_type,
        incomingConfig.deviceType,
        incomingConfig.device_type,
        resolvedCamelRole.role,
        resolvedCamelRole.device_role,
        resolvedCamelRole.deviceRole,
        resolvedCamelRole.role_code,
        resolvedCamelRole.device_role_code,
        resolvedSnakeRole.role,
        resolvedSnakeRole.device_role,
        resolvedSnakeRole.deviceRole,
        resolvedSnakeRole.role_code,
        resolvedSnakeRole.device_role_code,
        resolvedIdentity.deviceRole,
        resolvedIdentity.device_role,
        resolvedIdentity.role_code,
        resolvedIdentity.device_role_code,
        resolvedTerminal.deviceRole,
        resolvedTerminal.device_role,
        resolvedTerminal.terminalType,
        resolvedTerminal.terminal_type,
        resolvedTerminal.deviceType,
        resolvedTerminal.device_type,
        resolvedTerminal.role_code,
        resolvedTerminal.device_role_code,
        snapshot.deviceRole,
        snapshot.device_role,
        snapshot.role_code,
        snapshot.device_role_code,
        resolved.deviceRole,
        resolved.device_role,
        resolved.terminalType,
        resolved.terminal_type,
        resolved.deviceType,
        resolved.device_type,
        resolved.role_code,
        resolved.device_role_code,
        incomingConfig.device_role_code,
        resolvedIdentity.role,
        resolvedTerminal.role,
        snapshot.role,
        resolved.role,
        incomingConfig.role,
    ]);

    return {
        ...resolvedCamelRole,
        ...resolvedSnakeRole,
        ...camelRole,
        ...snakeRole,
        ...(roleValue ? { role: roleValue } : {}),
    };
};

const buildCompatibleInventoryScope = (
    currentInventoryScope: TerminalConfig['inventoryScope'],
    resolvedInventory: Record<string, unknown>
): TerminalConfig['inventoryScope'] => {
    const warehouses = Array.isArray(resolvedInventory.warehouses)
        ? resolvedInventory.warehouses as Array<Record<string, unknown>>
        : [];
    const visibleWarehouseIds = Array.from(
        new Set(
            warehouses
                .map((warehouse) => normalizeOptional(String(warehouse?.id || '')))
                .filter(Boolean)
        )
    );
    const defaultSalesWarehouseId = normalizeOptional(
        String(
            resolvedInventory.default_warehouse_id
            || asObject<Record<string, unknown>>(resolvedInventory.default_warehouse).id
            || ''
        )
    );

    if (!defaultSalesWarehouseId && visibleWarehouseIds.length === 0) {
        return {
            defaultSalesWarehouseId: '',
            visibleWarehouseIds: [],
        };
    }

    return {
        defaultSalesWarehouseId: defaultSalesWarehouseId || visibleWarehouseIds[0] || '',
        visibleWarehouseIds,
    };
};

const applyErpConfigPushToLocalTerminal = async ({
    deviceId,
    fallbackTerminalId,
    payload,
}: {
    deviceId: string;
    fallbackTerminalId?: string | null;
    payload: Record<string, unknown>;
}): Promise<boolean> => {
    const snapshot = asObject<SyncTerminalSnapshot>(payload.terminal_config);
    const snapshotRecord = snapshot as unknown as Record<string, unknown>;
    const incomingConfig = asObject<Record<string, unknown>>(snapshot.config);
    const incomingMasters = asObject<Record<string, unknown>>(snapshot.masters);
    const incomingResolved = asObject<Record<string, unknown>>(snapshot.resolved);
    const incomingIdentity = asObject<Record<string, unknown>>(incomingResolved.identity);
    const incomingTerminal = asObject<Record<string, unknown>>(incomingResolved.terminal);

    if (
        !snapshot.terminal_id &&
        Object.keys(incomingIdentity).length === 0 &&
        Object.keys(incomingTerminal).length === 0 &&
        Object.keys(incomingConfig).length === 0 &&
        Object.keys(incomingMasters).length === 0 &&
        Object.keys(incomingResolved).length === 0
    ) {
        return false;
    }

    const localConfigRaw = await db.get('config');
    if (!localConfigRaw || Array.isArray(localConfigRaw)) {
        return false;
    }

    const localConfig = localConfigRaw as BusinessConfig;
    if (!Array.isArray(localConfig.terminals)) {
        return false;
    }

    const resolvedTerminalId = normalizeOptional(String(
        snapshot.terminal_id ||
        incomingIdentity.terminal_id ||
        incomingIdentity.id ||
        incomingTerminal.terminal_id ||
        incomingTerminal.id ||
        fallbackTerminalId ||
        ''
    ));
    const resolvedDeviceId = normalizeOptional(String(
        snapshot.device_id ||
        incomingIdentity.device_id ||
        incomingTerminal.device_id ||
        incomingConfig.device_id ||
        ''
    ));
    const exactTargetIndex = localConfig.terminals.findIndex((terminal) =>
        (resolvedTerminalId && terminal.id === resolvedTerminalId)
        || (resolvedTerminalId && terminal.config?.erpTerminalId === resolvedTerminalId)
        || (resolvedTerminalId && terminal.config?.erpBinding?.terminalId === resolvedTerminalId)
    );
    const canFallbackToDevice = !resolvedTerminalId || !resolvedDeviceId || resolvedDeviceId === deviceId;
    const deviceTargetIndex = canFallbackToDevice
        ? localConfig.terminals.findIndex((terminal) => terminal.config?.currentDeviceId === deviceId)
        : -1;
    const targetIndex = exactTargetIndex !== -1 ? exactTargetIndex : deviceTargetIndex;

    if (targetIndex === -1) {
        return false;
    }

    const targetTerminal = localConfig.terminals[targetIndex];
    const localTerminalId = targetTerminal.id || resolvedTerminalId || fallbackTerminalId || '';
    const currentConfig: TerminalConfig = targetTerminal.config || ({} as TerminalConfig);
    const incomingOperational = asObject<Record<string, unknown>>(incomingConfig.operational);
    const incomingCatalog = asObject<Record<string, unknown>>(incomingConfig.catalog);
    const incomingPricing = asObject<Record<string, unknown>>(incomingConfig.pricing);
    const incomingDocuments = asObject<Record<string, unknown>>(incomingConfig.documents);
    const incomingDeviceRole = buildIncomingConfigPushDeviceRole(snapshotRecord, incomingConfig);
    const resolvedSnapshot = asObject<Record<string, unknown>>(snapshot.resolved);
    const resolvedInventory = asObject<Record<string, unknown>>(resolvedSnapshot.inventory);
    const allowedCategories = Array.isArray(incomingCatalog.allowedCategories)
        ? asStringList(incomingCatalog.allowedCategories)
        : [];
    const allowedTariffIds = Array.isArray(incomingPricing.allowedTariffIds)
        ? asStringList(incomingPricing.allowedTariffIds)
        : [];
    const defaultTariffId = normalizeOptional(
        String(incomingPricing.defaultTariffId || '')
    );
    const incomingAssignments = asObject<Record<string, string>>(incomingDocuments.assignments);
    const nextOperational = {
        ...(currentConfig.operational || {}),
        ...incomingOperational,
    } as TerminalConfig['operational'];
    const nextCatalog = {
        ...(currentConfig.catalog || {}),
        ...incomingCatalog,
        allowedCategories,
    } as NonNullable<TerminalConfig['catalog']>;
    const nextPricing = {
        ...(currentConfig.pricing || {}),
        ...incomingPricing,
        allowedTariffIds,
        defaultTariffId,
    } as TerminalConfig['pricing'];
    const nextDocumentAssignments = {
        ...DEFAULT_TERMINAL_DOCUMENT_ASSIGNMENTS,
        ...(currentConfig.documentAssignments || {}),
        ...incomingAssignments,
    } as NonNullable<TerminalConfig['documentAssignments']>;
    const existingSnapshot =
        currentConfig.erpSnapshot ||
        (localTerminalId ? localConfig.terminalSnapshots?.[localTerminalId] : null) ||
        (resolvedTerminalId ? localConfig.terminalSnapshots?.[resolvedTerminalId] : null) ||
        null;
    const nextErpSnapshot = sanitizeTerminalSnapshotFiscalSecrets(mergeTerminalConfigSnapshots(
        existingSnapshot,
        snapshot as TerminalConfigSnapshot
    ) || (snapshot as TerminalConfigSnapshot)) as TerminalConfigSnapshot;
    const terminalTypeContract = resolveOrderTakerContract({
        ...incomingConfig,
        ...incomingResolved,
        ...incomingIdentity,
        ...incomingTerminal,
        terminalType: incomingDeviceRole.role,
        config: {
            ...incomingConfig,
            ...incomingResolved,
            ...incomingIdentity,
            ...incomingTerminal,
        },
    });
    const deviceProfileContract = toDeviceProfileContract(resolveDeviceProfile([
        incomingTerminal.deviceProfile,
        incomingTerminal.device_profile,
        incomingIdentity.deviceProfile,
        incomingIdentity.device_profile,
        incomingResolved.deviceProfile,
        incomingResolved.device_profile,
        incomingConfig.deviceProfile,
        incomingConfig.device_profile,
        currentConfig.deviceProfile,
        currentConfig.device_profile,
    ], resolveDeviceRole(incomingDeviceRole.role)));
    const nextTerminalConfig: TerminalConfig = {
        ...currentConfig,
        fiscal: sanitizeFiscalConfigSecrets(currentConfig.fiscal),
        ...deviceProfileContract,
        terminalType: String(incomingDeviceRole.role || terminalTypeContract.terminalType),
        terminal_type: String(incomingDeviceRole.role || terminalTypeContract.terminalType),
        masterTerminalId: terminalTypeContract.masterTerminalId || currentConfig.masterTerminalId,
        master_terminal_id: terminalTypeContract.masterTerminalId || currentConfig.master_terminal_id,
        capabilities: terminalTypeContract.capabilities.length > 0
            ? terminalTypeContract.capabilities
            : currentConfig.capabilities,
        restrictions: terminalTypeContract.restrictions.length > 0
            ? terminalTypeContract.restrictions
            : currentConfig.restrictions,
        deviceRole: buildCompatibleDeviceRoleConfig(currentConfig.deviceRole, incomingDeviceRole),
        operational: nextOperational,
        catalog: nextCatalog,
        pricing: nextPricing,
        documentAssignments: nextDocumentAssignments,
        inventoryScope: buildCompatibleInventoryScope(currentConfig.inventoryScope, resolvedInventory),
        erpBinding: {
            ...(currentConfig.erpBinding || {}),
            terminalId: normalizeOptional(snapshot.terminal_id || currentConfig.erpBinding?.terminalId || null) || undefined,
            terminalName:
                normalizeOptional(snapshot.terminal_name || currentConfig.erpBinding?.terminalName || null) ||
                currentConfig.terminalName ||
                localTerminalId ||
                undefined,
            deviceId: normalizeOptional(snapshot.device_id || currentConfig.erpBinding?.deviceId || deviceId || null) || undefined,
            role:
                normalizeOptional(
                    String(
                        snapshot.role ||
                        snapshotRecord.device_role ||
                        snapshotRecord.role_code ||
                        snapshotRecord.device_role_code ||
                        incomingIdentity.role ||
                        incomingIdentity.device_role ||
                        incomingIdentity.deviceRole ||
                        incomingIdentity.role_code ||
                        incomingIdentity.device_role_code ||
                        incomingTerminal.role ||
                        incomingTerminal.device_role ||
                        incomingTerminal.deviceRole ||
                        incomingTerminal.role_code ||
                        incomingTerminal.device_role_code ||
                        incomingResolved.role ||
                        incomingResolved.device_role ||
                        incomingResolved.deviceRole ||
                        incomingResolved.role_code ||
                        incomingResolved.device_role_code ||
                        incomingDeviceRole.role ||
                        currentConfig.erpBinding?.role ||
                        ''
                    )
                ) || undefined,
        },
        erpSnapshot: nextErpSnapshot,
    };

    const nextTerminals = localConfig.terminals.map((terminal, index) => {
        const resolvedConfig = index === targetIndex ? nextTerminalConfig : terminal.config;
        return {
            ...terminal,
            ...(index === targetIndex ? { id: terminal.id || resolvedTerminalId } : {}),
            config: {
                ...resolvedConfig,
                fiscal: sanitizeFiscalConfigSecrets(resolvedConfig.fiscal),
                erpSnapshot: sanitizeTerminalSnapshotFiscalSecrets(resolvedConfig.erpSnapshot || null) || undefined,
            },
        };
    });

    const terminalSnapshots = {
        ...Object.fromEntries(
            Object.entries(localConfig.terminalSnapshots || {}).map(([key, value]) => [
                key,
                sanitizeTerminalSnapshotFiscalSecrets(value || null),
            ])
        ),
        ...(localTerminalId ? { [localTerminalId]: nextErpSnapshot } : {}),
        ...(resolvedTerminalId ? { [resolvedTerminalId]: nextErpSnapshot } : {}),
    };

    const nextConfig: BusinessConfig = {
        ...localConfig,
        terminals: nextTerminals,
        terminalSnapshots,
    };

    console.info('[ERP SYNC] CONFIG_PUSH terminal role applied', {
        localTerminalId,
        erpTerminalId: resolvedTerminalId || null,
        currentDeviceId: deviceId,
        incomingRole: incomingDeviceRole.role || null,
        appliedRole: nextTerminalConfig.deviceRole?.role || null,
    });

    await withErpLoyaltyConfigWrite(async () => {
        const binding = getStoredErpSyncBinding();
        const current = await db.get('config') as unknown as BusinessConfig;
        const retained = preserveErpLoyaltyFromLegacyConfig(current, nextConfig, {
            tenantId: binding.tenantId,
            terminalId: binding.terminalUuid || binding.terminalId,
            storeId: binding.storeId,
        });
        await db.save('config', retained);
        window.dispatchEvent(new CustomEvent('configUpdated', { detail: retained }));
    });

    return true;
};

const pullErpOutbox = async (bindingTerminalId: string | null, deviceId: string): Promise<SyncOutboxPullResponse | null> => {
    if (!isConfigured()) return null;
    if (!bindingTerminalId && !deviceId) return null;

    const binding = getStoredErpSyncBinding();
    return getJson<SyncOutboxPullResponse>('/outbox/pull', {
        tenant_id: binding.tenantId || undefined,
        terminal_id: bindingTerminalId || undefined,
        device_id: deviceId || undefined,
        limit: 20,
    });
};

const ackErpOutboxEvent = async (
    outboxId: string,
    status: 'APPLIED' | 'FAILED',
    errorDetail?: string,
    expectedSuccessStatus?: number
): Promise<SyncOutboxAckResponse | null> => {
    if (!outboxId) return null;

    const startedAt = Date.now();
    configPushV2Log('OUTBOX_ACK_STARTED', {
        outbox_id: outboxId,
        status,
    });
    try {
        const binding = getStoredErpSyncBinding();
        const deviceId = resolveLocalDeviceId();
        const response = await postJson<SyncOutboxAckResponse>('/outbox/ack', {
            outbox_id: outboxId,
            status,
            error_detail: errorDetail || null,
            tenant_id: binding.tenantId || null,
            terminal_id: binding.terminalId || null,
            device_id: deviceId || null,
        }, expectedSuccessStatus);
        configPushV2Log('OUTBOX_ACK_COMPLETED', {
            outbox_id: outboxId,
            status,
            http_status: 200,
            duration_ms: Date.now() - startedAt,
        });
        authenticatedActivityTracker.record('ACK');
        syncMetrics.increment('ack_total');
        syncMetrics.markAckFinished();
        return response;
    } catch (error) {
        const requestError = error as SyncRequestError;
        if (!requestError.status || requestError.status >= 500) {
            requestError.retryable = true;
        }
        configPushV2Log('OUTBOX_ACK_FAILED', {
            outbox_id: outboxId,
            status,
            http_status: requestError.status || 0,
            duration_ms: Date.now() - startedAt,
            error: compactErrorDetail(error),
        });
        throw error;
    }
};

export const clearStoredErpSyncBinding = () => {
    localStorage.removeItem(SYNC_BINDING_TENANT_KEY);
    localStorage.removeItem(SYNC_BINDING_TERMINAL_KEY);
    localStorage.removeItem(SYNC_BINDING_TERMINAL_UUID_KEY);
    localStorage.removeItem(SYNC_BINDING_LOCAL_TERMINAL_KEY);
    localStorage.removeItem(SYNC_BINDING_TERMINAL_NAME_KEY);
    localStorage.removeItem(SYNC_BINDING_COMPANY_KEY);
    localStorage.removeItem(SYNC_BINDING_STORE_KEY);
    localStorage.removeItem(SYNC_BINDING_LAST_SEEN_KEY);
    localStorage.removeItem(SYNC_BINDING_STATUS_KEY);
};

export const getStoredErpSyncBinding = () => ({
    tenantId: normalizeOptional(localStorage.getItem(SYNC_BINDING_TENANT_KEY)) || null,
    terminalId: normalizeCanonicalErpTerminalId(localStorage.getItem(SYNC_BINDING_TERMINAL_KEY)),
    terminalUuid: normalizeCanonicalErpTerminalId(localStorage.getItem(SYNC_BINDING_TERMINAL_UUID_KEY)),
    localTerminalId: normalizeOptional(localStorage.getItem(SYNC_BINDING_LOCAL_TERMINAL_KEY)) || null,
    terminalName: normalizeOptional(localStorage.getItem(SYNC_BINDING_TERMINAL_NAME_KEY)) || null,
    companyId: normalizeOptional(localStorage.getItem(SYNC_BINDING_COMPANY_KEY)) || null,
    storeId: normalizeOptional(localStorage.getItem(SYNC_BINDING_STORE_KEY)) || null,
    lastSeen: normalizeOptional(localStorage.getItem(SYNC_BINDING_LAST_SEEN_KEY)) || null,
    status: normalizeOptional(localStorage.getItem(SYNC_BINDING_STATUS_KEY)) || null,
});

export const bootstrapErpSyncLifecycle = async (
    deviceId: string,
    terminalId?: string | null,
): Promise<SyncBootstrapResponse | null> => {
    if (!isConfigured() || !deviceId) return null;

    const identity = getStoredTenantIdentity();
    if (!identity.tenantId && !identity.tenantSlug && !identity.tenantEmail) {
        return null;
    }

    clearBindingIfTenantChanged(identity);

    const payload = await postJson<SyncBootstrapResponse>('/bootstrap/check', {
        tenant_id: identity.tenantId || null,
        company_ref: identity.tenantSlug || null,
        email: identity.tenantEmail || null,
        device_id: deviceId,
        terminal_id: resolveCanonicalErpTerminalId(terminalId) || undefined,
        erp_terminal_id: resolveCanonicalErpTerminalId(terminalId) || undefined,
    });

    if (payload?.terminal) {
        persistBinding(payload.terminal, identity);
    }

    return payload;
};

export const registerErpSyncTerminal = async (params: EnsureLifecycleParams): Promise<SyncRegisterResponse | null> => {
    if (!isConfigured() || !params.deviceId) return null;

    const identity = getStoredTenantIdentity();
    if (!identity.tenantId && !identity.tenantSlug && !identity.tenantEmail) {
        return null;
    }

    clearBindingIfTenantChanged(identity);

	    const runtimeTelemetry = await resolveRuntimeTelemetry();
	    const storedBinding = getStoredErpSyncBinding();
	    const syncCapabilities = getSyncCapabilities();
        const existingCanonicalTerminalId = resolveCanonicalErpTerminalId(
            params.terminalId,
            storedBinding.terminalId,
            storedBinding.terminalUuid,
        );

	    const payload = await postJson<SyncRegisterResponse>('/terminals/register', {
	        device_id: params.deviceId,
        terminal_id: existingCanonicalTerminalId || undefined,
        erp_terminal_id: existingCanonicalTerminalId || undefined,
        tenant_id: identity.tenantId || null,
        company_ref: identity.tenantSlug || null,
        company_id: params.companyId || storedBinding.companyId || null,
        store_id: params.storeId || storedBinding.storeId || null,
        name: params.terminalName || params.localTerminalId || params.terminalId,
	        app_version: runtimeTelemetry.appVersion || null,
	        ip_address: runtimeTelemetry.ipAddress || null,
        sync_capabilities: syncCapabilities,
        capabilities: syncCapabilities,
	        capability_versions: POS_SYNC_CAPABILITY_VERSIONS,
	        metadata: {
	            source: 'CLIC_POS_APK',
            terminal_id: existingCanonicalTerminalId || undefined,
            erp_terminal_id: existingCanonicalTerminalId || undefined,
            terminal_code: params.localTerminalId || null,
            station_number: params.localTerminalId || null,
            terminal_name: params.terminalName || params.localTerminalId || params.terminalId,
            is_primary: params.isPrimary ?? true,
        },
    });

    const resolvedTerminalId = resolveCanonicalErpTerminalId(payload);
    if (!resolvedTerminalId) {
        throw new CanonicalErpTerminalIdError();
    }

    if (payload?.terminal) {
        persistBinding(payload.terminal, identity, {
            localTerminalId: params.localTerminalId || storedBinding.localTerminalId || null,
            terminalName: params.terminalName || storedBinding.terminalName || null,
        });
    }

    const registerAuth = extractErpRegisterAuth(payload);
    const deviceToken = resolveNormalizedRegisterDeviceToken(payload, registerAuth);
    if (deviceToken) {
        persistSyncDeviceToken(deviceToken, 'ERP_REGISTER', registerAuth.tokenExpiresAt);
    }
    if (registerAuth.syncToken) {
        localStorage.setItem('clic_erp_sync_token', registerAuth.syncToken);
        localStorage.setItem('clic_erp_sync_token_updated_at', new Date().toISOString());
        if (registerAuth.tokenExpiresAt) {
            localStorage.setItem('clic_erp_sync_token_expires_at', registerAuth.tokenExpiresAt);
        }
    }
    if (deviceToken || registerAuth.syncToken) {
        saveTerminalCredentialsSync({
            terminalId: resolvedTerminalId,
            erpTerminalId: resolvedTerminalId,
            deviceId: params.deviceId,
            tenantId: identity.tenantId || null,
            erpTenantId: identity.tenantId || null,
            cloudAdminTenantId: identity.tenantId || null,
            ...(deviceToken ? {
                deviceToken,
                deviceTokenSource: 'ERP_REGISTER',
                deviceTokenUpdatedAt: new Date().toISOString(),
                deviceTokenExpiresAt: registerAuth.tokenExpiresAt || null,
            } : {}),
            ...(registerAuth.syncToken ? {
                syncToken: registerAuth.syncToken,
                syncTokenUpdatedAt: new Date().toISOString(),
                syncTokenExpiresAt: registerAuth.tokenExpiresAt || null,
            } : {}),
        });
    }

    return payload;
};

export const heartbeatErpSyncTerminal = (
    params: EnsureLifecycleParams,
    fallbackDeviceId?: string
): Promise<SyncHeartbeatResponse | null> => {
    if (!isConfigured()) return Promise.resolve(null);
    if (heartbeatRequestPromise) return heartbeatRequestPromise;

    const operation = (async () => {
	    const runtimeTelemetry = await resolveRuntimeTelemetry();
	    const storedBinding = getStoredErpSyncBinding();
	    const resolvedDeviceId = params.deviceId || fallbackDeviceId || resolveLocalDeviceId();
	    const terminalRef = resolveCanonicalErpTerminalId(
            storedBinding.terminalId,
            storedBinding.terminalUuid,
            params.terminalId,
        ) || null;
	    const syncCapabilities = getSyncCapabilities();

        if (!terminalRef) {
            return null;
        }

	    let payload: SyncHeartbeatResponse;
	    try {
	        payload = await postJson<SyncHeartbeatResponse>('/terminals/heartbeat', {
	            tenant_id: storedBinding.tenantId || undefined,
	            company_id: storedBinding.companyId || params.companyId || undefined,
	            store_id: storedBinding.storeId || params.storeId || undefined,
	            terminal_id: terminalRef || undefined,
	            device_id: resolvedDeviceId || undefined,
	            app_version: runtimeTelemetry.appVersion || null,
	            ip_address: runtimeTelemetry.ipAddress || null,
	            pending_events: Math.max(params.pendingEvents || 0, getConfigPushV2PendingEventCount()),
            sync_capabilities: syncCapabilities,
            capabilities: syncCapabilities,
	            capability_versions: POS_SYNC_CAPABILITY_VERSIONS,
	        });
	    } catch (error) {
	        if (isDeviceSupersededError(error)) {
	            dispatchDeviceRevoked({
	                reason: 'DEVICE_SUPERSEDED',
	                message: getLifecycleBlockingMessageFromError(error) || DEVICE_SUPERSEDED_MESSAGE,
	                terminalId: terminalRef || params.terminalId,
	                previousDeviceId: resolvedDeviceId || params.deviceId,
	                payload: (error as SyncRequestError)?.payload || null,
	            });
	        }
	        throw error;
	    }

        if (payload?.terminal) {
            persistBinding(payload.terminal, undefined, {
                localTerminalId: params.localTerminalId || storedBinding.localTerminalId || null,
                terminalName: params.terminalName || storedBinding.terminalName || null,
            });
        }

        return payload;
    })();

    const trackedOperation = operation.finally(() => {
        if (heartbeatRequestPromise === trackedOperation) {
            heartbeatRequestPromise = null;
        }
    });
    heartbeatRequestPromise = trackedOperation;
    return trackedOperation;
};

export const processErpSyncOutbox = async (
    params: Pick<EnsureLifecycleParams, 'deviceId' | 'terminalId' | 'localTerminalId' | 'terminalName'>
): Promise<{ processed: number; applied: number; failed: number } | null> => {
    if (!isConfigured() || !params.deviceId) return null;

    if (outboxProcessingPromise) {
        return outboxProcessingPromise;
    }

    outboxProcessingPromise = (async () => {
        const startedAt = Date.now();
        const binding = getStoredErpSyncBinding();
        const inventoryAck = await bindConfigPushInventoryAck(params.deviceId);
        // Disabling new receipts must still allow a previous durable application
        // to close its ACK, even when the server's normal pull is already empty.
        const recordInventoryAck = isSyncFeatureEnabled('config_push_inventory_ack_recovery');
        let pendingInventoryReceipt: ConfigPushInventoryReceipt | null = null;
        let unresolvedAck: ConfigPushInventoryAckDisposition | undefined;
        let recoveredInventoryAck = 0;
        if (inventoryAck) {
            try {
                pendingInventoryReceipt = await inventoryAck.store.read(inventoryAck.binding);
                if (pendingInventoryReceipt) {
                    unresolvedAck = await acknowledgeConfigPushInventoryReceipt(inventoryAck, pendingInventoryReceipt);
                    recoveredInventoryAck = unresolvedAck ? 0 : 1;
                }
            } catch {
                configPushV2Log('config_push_v2_retry_scheduled', {
                    event_id: pendingInventoryReceipt?.eventId,
                    code: 'CONFIG_PUSH_V2_INVENTORY_ACK_PENDING',
                });
            }
        }
        const ackKey = configAckKey();
        const queued = new Set(pendingConfigAcks(ackKey));
        const [retryId] = queued;
        let recoveredConfigAck = 0;
        if (ackKey && retryId && params.deviceId === resolveLocalDeviceId()) {
            try {
                await confirmConfigAck(ackKey, retryId);
                recoveredConfigAck = 1;
            } catch {
                if (ackKey !== configAckKey()) throw new Error('CONFIG_PUSH_V2_BINDING_CHANGED');
                configPushV2Log('config_push_v2_retry_scheduled', { event_id: retryId, code: 'CONFIG_ACK_PENDING' });
            }
        }
        configPushV2Log('OUTBOX_PULL_STARTED', {
            tenant_id: binding.tenantId || null,
            terminal_id: binding.terminalId || params.terminalId || null,
            local_terminal_id: binding.localTerminalId || params.localTerminalId || null,
            device_id: params.deviceId,
        });
        let outbox: SyncOutboxPullResponse | null = null;
        try {
            outbox = await pullErpOutbox(binding.terminalId, params.deviceId);
        } catch (error) {
            const requestError = error as SyncRequestError;
            configPushV2Log('OUTBOX_PULL_COMPLETED', {
                terminal_id: binding.terminalId || params.terminalId || null,
                status: 'FAILED',
                http_status: requestError.status || 0,
                duration_ms: Date.now() - startedAt,
                error: compactErrorDetail(error),
            });
            throw error;
        }
        const events = Array.isArray(outbox?.events) ? outbox.events : [];

        configPushV2Log('OUTBOX_PULL_COMPLETED', {
            terminal_id: binding.terminalId || params.terminalId || null,
            status: 'COMPLETED',
            http_status: 200,
            count: events.length,
            duration_ms: Date.now() - startedAt,
        });

        if (ackKey !== configAckKey()) throw new Error('CONFIG_PUSH_V2_BINDING_CHANGED');
        const recovered = recoveredInventoryAck + recoveredConfigAck;
        if (events.length === 0) {
            return { processed: recovered, applied: recovered, failed: 0 };
        }

        let applied = 0;
        let failed = 0;

	        for (const event of events) {
	            const eventType = normalizeOptional(event.event_type || null).toUpperCase();
	            const eventPayload = asObject<ConfigPushV2Payload>(event.payload);
	            configPushV2Log('OUTBOX_EVENT_RECEIVED', {
	                outbox_id: event.id,
	                event_type: eventType || 'UNKNOWN',
	                snapshot_id: eventPayload.snapshot_id || null,
	                scopes: normalizeConfigPushV2Scopes(eventPayload.scopes),
	                status: event.status || null,
	            });

	            try {
	                if (eventType === 'CONFIG_PUSH_V2') {
                    // The receipt has already attempted this ACK in the same cycle.
                    if (event.id === pendingInventoryReceipt?.eventId || queued.has(event.id)) continue;
                    if (inventoryAck) {
                        try {
                            inventoryAck.assertBinding();
                            if (await inventoryAck.store.isSuperseded(inventoryAck.binding, event.id)) continue;
                            inventoryAck.assertBinding();
                        } catch {
                            continue;
                        }
                    }
                    const result = await processConfigPushV2Event(event, params, binding, inventoryAck, recordInventoryAck,
                        outbox?.status === 'success' ? unresolvedAck : undefined);
	                    if (result === 'APPLIED') {
	                        applied += 1;
	                    }
	                    continue;
	                }

	                if (eventType === 'CONFIG_PUSH') {
	                    const payload = asObject<Record<string, unknown>>(event.payload);
	                    const appliedLocally = await applyErpConfigPushToLocalTerminal({
                        deviceId: params.deviceId,
                        fallbackTerminalId: binding.terminalId || params.terminalId,
                        payload,
                    });

                    console.info(
                        appliedLocally
                            ? '[ERP SYNC] CONFIG_PUSH aplicado localmente y se marca reinicio requerido.'
                            : '[ERP SYNC] CONFIG_PUSH recibido sin cambios locales aplicables. Se marca reinicio requerido.'
                    );
                    persistPendingTerminalConfigSnapshot(event);
                    persistTerminalConfigRestartNotice(event);
                    syncMetrics.markApplyFinished();
                    await ackErpOutboxEvent(event.id, 'APPLIED');
                    applied += 1;
                    continue;
                }

                await ackErpOutboxEvent(event.id, 'FAILED', `Evento no soportado por el POS: ${eventType || 'UNKNOWN'}`);
	                failed += 1;
	            } catch (error: any) {
	                console.warn(`[ERP SYNC] Error procesando ${eventType || 'UNKNOWN'}:`, error);
	                if (eventType === 'CONFIG_PUSH_V2') {
	                    configPushV2Log('CONFIG_PUSH_V2_APPLY_FAILED', {
	                        outbox_id: event.id,
	                        event_type: eventType,
	                        snapshot_id: eventPayload.snapshot_id || null,
	                        scopes: normalizeConfigPushV2Scopes(eventPayload.scopes),
	                        status: error?.retryable ? 'RETRY' : 'FAILED',
	                        error: compactErrorDetail(error),
	                    });
	                }
	                if (error?.retryable || error?.message === 'CONFIG_PUSH_V2_BINDING_CHANGED' || error?.code === 'SYNC_V3_RUNTIME_VERSION_CHANGED') {
	                    continue;
	                }
	                await ackErpOutboxEvent(event.id, 'FAILED', error?.message || 'Error procesando evento ERP outbox');
	                if (eventType === 'CONFIG_PUSH_V2') {
	                    clearConfigPushV2InFlight();
	                }
	                failed += 1;
	            }
        }

        return {
            processed: events.length + Number(recoveredConfigAck && !events.some(event => event.id === retryId))
                + Number(recoveredInventoryAck && !events.some(event => event.id === pendingInventoryReceipt?.eventId)),
            applied: applied + recovered,
            failed,
        };
    })();

    try {
        return await outboxProcessingPromise;
    } finally {
        outboxProcessingPromise = null;
    }
};

export const triggerErpSyncOutbox = async (
    reason: 'manual_sync' | 'force_sync' | 'connection_restored' | 'app_resumed' | 'online' | 'periodic' | 'startup'
): Promise<{ processed: number; applied: number; failed: number } | null> => {
    const binding = getStoredErpSyncBinding();
    const deviceId = resolveLocalDeviceId();
    if (!deviceId) return null;

    configPushV2Log('OUTBOX_TRIGGERED', {
        reason,
        tenant_id: binding.tenantId,
        terminal_id: binding.terminalId,
        local_terminal_id: binding.localTerminalId,
        device_id: deviceId,
    });
    return processErpSyncOutbox({
        deviceId,
        terminalId: binding.terminalId || binding.localTerminalId || '',
        localTerminalId: binding.localTerminalId,
        terminalName: binding.terminalName,
    });
};

export const ensureErpSyncLifecycle = async (params: EnsureLifecycleParams): Promise<{
    bootstrap?: SyncBootstrapResponse | null;
    registered?: SyncRegisterResponse | null;
    heartbeat?: SyncHeartbeatResponse | null;
    outbox?: { processed: number; applied: number; failed: number } | null;
} | null> => {
    if (!isConfigured()) return null;

    const storedBinding = getStoredErpSyncBinding();
    const bootstrap = storedBinding.terminalId ? null : await bootstrapErpSyncLifecycle(params.deviceId);
    const activation = bootstrap?.activation;

    if (activation && activation.erp_enabled === false) {
        return { bootstrap, registered: null, heartbeat: null };
    }

    let registered: SyncRegisterResponse | null = null;

    if (!storedBinding.terminalId) {
        registered = await registerErpSyncTerminal({
            ...params,
            companyId: params.companyId || storedBinding.companyId,
            storeId: params.storeId || storedBinding.storeId,
        });
    }

    let heartbeat: SyncHeartbeatResponse | null = null;

    try {
        heartbeat = await heartbeatErpSyncTerminal(params, params.deviceId);
    } catch (error) {
        if (isDeviceSupersededError(error)) {
            throw error;
        }

        if (!shouldRecoverErpBinding(error)) {
            throw error;
        }

        console.warn('[ERP SYNC] binding obsoleto detectado, reintentando registro de terminal.', error);
        const rebound = await recoverErpSyncBinding({
            ...params,
            companyId: params.companyId || storedBinding.companyId,
            storeId: params.storeId || storedBinding.storeId,
        });

        heartbeat = rebound.heartbeat;
        registered = rebound.registered || registered;
    }

    const outbox = await processErpSyncOutbox(params);

    return { bootstrap, registered, heartbeat, outbox };
};
