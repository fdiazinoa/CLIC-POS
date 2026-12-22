import { readOperationalCatalogBindingProof, readOperationalTerminalBinding } from '../services/sync/OperationalTerminalConfig';
import { BaselineReferenceRowTooLargeError, REFERENCE_AUDIT_PAGE_BYTES } from '../services/diagnostics/BaselineReferenceInventory';
import { runBaselineReferenceExport } from '../services/diagnostics/SaveBaselineReferenceInventory';
import PendingOperationsRecoveryPanel from './PendingOperationsRecoveryPanel';
import React, { useState, useEffect } from 'react';
import { RefreshCw, CheckCircle2, AlertCircle, Clock, UploadCloud, DownloadCloud, Database, Server, ArrowRight, ShieldCheck, X, Wifi, WifiOff, Globe, Monitor, Laptop, Search, RotateCcw, Code, Copy, Check } from 'lucide-react';
import { syncManager } from '../services/sync/SyncManager';
import { permissionService } from '../services/sync/PermissionService';
import { backgroundSyncManager } from '../services/sync/BackgroundSyncManager';
import { BusinessConfig, RoleDefinition, User } from '../types';
import SyncProgressModal from './SyncProgressModal';
import { db } from '../utils/db';
import { dbAdapter } from '../services/db';
import { loadSyncProfile, resolveSyncTarget, SyncProfile, ResolvedSyncTarget } from '../services/sync/SyncProfile';
import { posCloudStagingService } from '../services/sync/PosCloudStagingService';
import { getConfigPushV2Diagnostics, triggerErpSyncOutbox } from '../utils/erpSyncLifecycle';
import { syncTriggerCoordinator } from '../services/sync/SyncTriggerCoordinator';
import { CATALOG_CONFLICT_PERMISSIONS, catalogEditQueue, hasCatalogConflictPermission, resolveCatalogConflict, shouldShowCatalogEditInSyncMonitor } from '../services/sync/catalogEdits';
import { waitForBackgroundSyncWindow, yieldBackgroundSyncChunk } from '../utils/backgroundSyncScheduler';
import { formatManualSyncFailure, type ManualSyncStage } from '../utils/manualSyncDiagnostic';

const collectionLabels: Record<string, string> = {
    transactions: 'Transacciones', reservations: 'Reservas', inventoryLedger: 'Movimientos de inventario',
    zReports: 'Cierres Z', cashMovements: 'Movimientos de caja', customerMutations: 'Cambios de clientes',
    posUserMutations: 'Cambios de usuarios', catalogEdits: 'Cambios del catálogo',
    wallet_transactions: 'Monedero', loyalty_events: 'Fidelidad',
    products: 'Artículos', customers: 'Clientes', suppliers: 'Proveedores', users: 'Usuarios',
    warehouses: 'Almacenes', paymentMethods: 'Formas de pago', internalSequences: 'Secuencias', productStocks: 'Existencias',
};

const catalogFieldLabels: Record<string, string> = {
    tax_ids: 'Impuestos',
    measurement_unit: 'Unidad de inventario',
    purchase_unit: 'Unidad de compra',
    department_id: 'Departamento',
    section_id: 'Sección',
    family_id: 'Familia',
    subfamily_id: 'Subfamilia',
    brand_id: 'Marca',
    pos_category_id: 'Categoría POS',
    precio_venta: 'Precio',
};

export const resolveSyncDocumentDisplayId = (collection: string, document: any): string => {
    if (collection === 'catalogEdits') {
        const label = String(document?.label || '').trim();
        const field = catalogFieldLabels[String(document?.mutation?.field || '')]
            || String(document?.mutation?.field || '').trim();
        if (label && field) return `${label} · ${field}`;
        if (label) return label;
    }
    return document?.sequenceNumber
        || document?.displayId
        || document?.code
        || document?.documentRef
        || document?.reference
        || document?.id;
};

interface SyncSettingsProps {
    config: BusinessConfig;
    currentUser: User | null;
    roles: RoleDefinition[];
    onClose: () => void;
}

const SyncSettings: React.FC<SyncSettingsProps> = ({ config, currentUser, roles, onClose }) => {
    const [isExportingReferences, setIsExportingReferences] = useState(false);
    const [referenceExportJson, setReferenceExportJson] = useState('');
    const [referenceExportMessage, setReferenceExportMessage] = useState('');
    const referenceExportController = React.useRef<AbortController | null>(null);
    const referenceExportMounted = React.useRef(true);
    useEffect(() => {
        referenceExportMounted.current = true;
        return () => { referenceExportMounted.current = false; referenceExportController.current?.abort(); };
    }, []);
    const [status, setStatus] = useState<any[]>([]);
    const [isSyncing, setIsSyncing] = useState(false);
    const [lastSyncTime, setLastSyncTime] = useState<Date | null>(null);
    const [syncFeedback, setSyncFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
    const [isMaster, setIsMaster] = useState(
        () => permissionService.isMasterTerminal() || loadSyncProfile().posRuntime === 'MASTER'
    );
    const [connectionStatus, setConnectionStatus] = useState<any>(null);
    const [masterUrl, setMasterUrl] = useState('');
    const [isTestingConnection, setIsTestingConnection] = useState(false);
    const [connectedTerminals, setConnectedTerminals] = useState<any[]>([]);
    const [activeTab, setActiveTab] = useState<'MONITOR' | 'TERMINALS' | 'CONFIG' | 'HELP'>('MONITOR');
    const [searchTerm, setSearchTerm] = useState('');
    const [statusFilter, setStatusFilter] = useState<'ALL' | 'PENDING' | 'ERROR'>('ALL');
    const [terminalFilter, setTerminalFilter] = useState('ALL');
    const [auditData, setAuditData] = useState<any[]>([]);
    const [auditLoadError, setAuditLoadError] = useState<string | null>(null);
    const [isLoadingAudit, setIsLoadingAudit] = useState(true);
    const [selectedJson, setSelectedJson] = useState<any>(null);
    const [isRefreshingAudit, setIsRefreshingAudit] = useState(false);
    const [erpForwardStatus, setErpForwardStatus] = useState<any>(null);
    const [isRetryingErpForward, setIsRetryingErpForward] = useState(false);
    const [jsonCopyStatus, setJsonCopyStatus] = useState<'COPIED' | 'ERROR' | null>(null);
    const retryInFlight = React.useRef(false);
    const auditLoadInFlight = React.useRef(false);
    const [retryingDocumentKey, setRetryingDocumentKey] = useState<string | null>(null);
    const [retryFeedback, setRetryFeedback] = useState<{ key: string; type: 'success' | 'error' | 'pending'; message: string } | null>(null);
    const [currentPage, setCurrentPage] = useState(1);
    const [rowsPerPage, setRowsPerPage] = useState(10);
    const [syncProfile, setSyncProfile] = useState<SyncProfile>(() => loadSyncProfile());
    const [syncTarget, setSyncTarget] = useState<ResolvedSyncTarget>(() => resolveSyncTarget());
    const [diagnosticCounts, setDiagnosticCounts] = useState<Record<string, number>>({});
    const [isSendingSnapshot, setIsSendingSnapshot] = useState(false);
    const [configPushDiagnostics, setConfigPushDiagnostics] = useState<{
        baseCurrency: string;
        enabledCurrencies: string[];
        versionHash: string | null;
        configVersion: number;
        appliedAt: string | null;
    } | null>(null);
    const [isRetryingConfigPush, setIsRetryingConfigPush] = useState(false);
    const [configPushRetryResult, setConfigPushRetryResult] = useState<{
        type: 'success' | 'error';
        message: string;
    } | null>(null);

    const nativePagination = typeof dbAdapter.getSyncMonitorPage === 'function';
    const [auditTotals, setAuditTotals] = useState({ total: 0, blocked: 0 });
    const auditReloadRequested = React.useRef(false);
    const activeAuditQuery = React.useRef<string | null>(null);
    const loadAuditRef = React.useRef<() => Promise<void>>(async () => {});
    const auditQueryKey = JSON.stringify([currentPage, rowsPerPage, searchTerm, statusFilter, terminalFilter]);
    const latestAuditQuery = React.useRef(auditQueryKey);
    latestAuditQuery.current = auditQueryKey;
    const localBlockedCount = nativePagination ? auditTotals.blocked : auditData.filter((item) => item.status === 'ERROR').length;
    const canViewCatalogConflicts = hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.view);
    const canRetryCatalogConflicts = canViewCatalogConflicts && hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.retry);
    const canDiscardCatalogConflicts = canViewCatalogConflicts && hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.discard);
    const canAcceptErpCatalogConflicts = canViewCatalogConflicts && hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.acceptErp);
    const canForceCatalogConflicts = canViewCatalogConflicts && hasCatalogConflictPermission(currentUser, roles, CATALOG_CONFLICT_PERMISSIONS.force);

    const resolveDocumentStatus = (raw: any): 'SYNCED' | 'PENDING' | 'ERROR' => {
        const status = String(raw?.syncStatus || raw?.cloudSyncStatus || '').toUpperCase();
        if (['COMPLETED', 'SYNCED', 'SYNCED_CLOUD', 'SYNCED_ACTIVE', 'SYNCED_MASTER', 'APPLIED_ERP'].includes(status)) return 'SYNCED';
        if (['ERROR', 'BLOCKED_FUNCTIONAL', 'FAILED_FINAL'].includes(status)) return 'ERROR';
        return 'PENDING';
    };

    const resolveDocumentError = (raw: any): string | undefined =>
        raw?.syncError || raw?.cloudSyncError || raw?.fiscalSyncError || undefined;

    const normalizeDocumentRef = (value: any): string => String(value || '').trim().toLowerCase();

    const collectDocumentRefs = (raw: any): string[] => [
        raw?.id,
        raw?.displayId,
        raw?.documentRef,
        raw?.reference,
        raw?.source_transaction_id,
        raw?.source_display_id,
        raw?.transactionId,
        raw?.saleId,
        raw?.ncf,
        raw?.electronicNcf
    ]
        .map(normalizeDocumentRef)
        .filter(Boolean);

    const isSaleInventoryMovement = (movement: any): boolean => {
        const concept = normalizeDocumentRef(movement?.concept || movement?.concepto || movement?.type);
        return concept === 'venta' || concept === 'sale';
    };

    const resolveRetryId = (item: any): string | undefined =>
        item?.raw?.source_transaction_id ||
        item?.raw?.id ||
        item?.raw?.displayId ||
        item?.id;

    const aggregateDocumentStatus = (items: any[]): 'SYNCED' | 'PENDING' | 'ERROR' => {
        const statuses = items.map(resolveDocumentStatus);
        if (statuses.includes('ERROR')) return 'ERROR';
        if (statuses.includes('PENDING')) return 'PENDING';
        return 'SYNCED';
    };

    const resolveTerminalDisplayName = (terminalId: any): string => {
        const rawId = String(terminalId || '').trim();
        if (!rawId || rawId === '-') return '-';
        const normalized = normalizeDocumentRef(rawId);
        const terminal = (config.terminals || []).find((candidate: any) => {
            const terminalConfig: any = candidate?.config || {};
            const refs = [
                candidate?.id,
                terminalConfig?.terminalName,
                terminalConfig?.terminalCode,
                terminalConfig?.stationNumber,
                terminalConfig?.erpTerminalId,
                terminalConfig?.erpBinding?.terminalId,
                terminalConfig?.erpBinding?.terminalName,
                terminalConfig?.erpBinding?.terminalCode,
            ].map(normalizeDocumentRef).filter(Boolean);
            return refs.includes(normalized);
        });
        const terminalConfig: any = terminal?.config || {};
        return String(
            terminalConfig?.terminalName ||
            terminalConfig?.erpBinding?.terminalName ||
            terminalConfig?.terminalCode ||
            terminalConfig?.stationNumber ||
            rawId
        ).trim();
    };

    const loadAuditData = async () => {
        if (activeTab !== 'MONITOR') return;
        if (auditLoadInFlight.current) {
            if (activeAuditQuery.current !== auditQueryKey) auditReloadRequested.current = true;
            return;
        }
        auditLoadInFlight.current = true;
        activeAuditQuery.current = auditQueryKey;
        setIsLoadingAudit(true);
        setAuditLoadError(null);
        try {
            // Load Audit Data for Data Monitor
            if (activeTab === 'MONITOR') {
                const page = nativePagination ? await dbAdapter.getSyncMonitorPage!({
                    page: currentPage, pageSize: rowsPerPage, search: searchTerm, status: statusFilter, terminal: terminalFilter,
                }) : null;
                if (auditQueryKey !== latestAuditQuery.current) return;
                if (page) {
                    setAuditTotals({ total: page.total, blocked: page.blocked });
                    const lastPage = Math.max(1, Math.ceil(page.total / rowsPerPage));
                    if (currentPage > lastPage) { setCurrentPage(lastPage); return; }
                }
                const readCollection = (name: string) => page ? Promise.resolve(page.collections[name] || []) : db.get(name as any);
                const [
                    txns,
                    reservations,
                    movements,
                    zReports,
                    cashMovements,
                    customerMutations,
                    posUserMutations,
                    catalogEdits,
                    walletTransactions,
                    loyaltyEvents,
                ] = await Promise.all([
                    readCollection('transactions'),
                    readCollection('reservations'),
                    readCollection('inventoryLedger'),
                    readCollection('zReports'),
                    readCollection('cashMovements'),
                    readCollection('customerMutations'),
                    readCollection('posUserMutations'),
                    readCollection('catalogEdits'),
                    readCollection('wallet_transactions'),
                    readCollection('loyalty_events'),
                ]);

                const transactionRefs = new Set<string>();
                (txns as any[] || []).forEach((t) => {
                    collectDocumentRefs(t).forEach((normalized) => transactionRefs.add(normalized));
                });

                const formattedTxns = (txns as any[] || []).map(t => ({
                    key: `transactions:${t.id}`,
                    collection: 'transactions',
                    id: t.displayId || t.id,
                    terminalId: t.terminalId || '-',
                    terminalLabel: resolveTerminalDisplayName(t.terminalId || t.source_terminal_id || '-'),
                    type: 'VENTA',
                    date: t.date || t.createdAt,
                    status: resolveDocumentStatus(t),
                    error: resolveDocumentError(t),
                    raw: t
                }));

                const formattedRes = (reservations as any[] || []).map(r => ({
                    key: `reservations:${r.id}`,
                    collection: 'reservations',
                    id: r.code || r.id,
                    terminalId: r.terminalId || '-',
                    terminalLabel: resolveTerminalDisplayName(r.terminalId || r.source_terminal_id || '-'),
                    type: 'RESERVA',
                    date: r.createdAt,
                    status: resolveDocumentStatus(r),
                    error: resolveDocumentError(r),
                    raw: r
                }));

                const inventoryGroups = new Map<string, any[]>();
                (movements as any[] || []).forEach((m) => {
                    const movementRefs = collectDocumentRefs(m);
                    const matchesKnownTransaction = movementRefs.some((movementRef) => {
                        if (transactionRefs.has(movementRef)) return true;
                        return Array.from(transactionRefs).some((transactionRef) =>
                            movementRef.length > transactionRef.length &&
                            (movementRef.startsWith(`${transactionRef}:`) ||
                                movementRef.startsWith(`${transactionRef}-`) ||
                                movementRef.startsWith(`${transactionRef}_`))
                        );
                    });

                    if (matchesKnownTransaction || isSaleInventoryMovement(m)) {
                        return;
                    }

                    const displayRef = m.documentRef || m.reference || m.source_display_id || m.id;
                    const normalizedGroupRef = normalizeDocumentRef(displayRef || m.id);
                    const normalizedTerminalId = normalizeDocumentRef(m.terminalId || '-');
                    const groupKey = `${normalizedGroupRef || normalizeDocumentRef(m.id)}::${normalizedTerminalId || '-'}`;
                    const group = inventoryGroups.get(groupKey) || [];
                    group.push(m);
                    inventoryGroups.set(groupKey, group);
                });

                const formattedMovs = Array.from(inventoryGroups.entries()).map(([groupKey, group]) => {
                    const first = group[0] || {};
                    const latest = group.reduce((current, movement) => {
                        const currentTime = new Date(current.createdAt || current.timestamp || 0).getTime();
                        const movementTime = new Date(movement.createdAt || movement.timestamp || 0).getTime();
                        return movementTime > currentTime ? movement : current;
                    }, first);
                    const id = first.documentRef || first.reference || first.source_display_id || first.id || groupKey;
                    return {
                        key: `inventoryLedger:${groupKey}`,
                        collection: 'inventoryLedger',
                        id,
                        terminalId: first.terminalId || '-',
                        terminalLabel: resolveTerminalDisplayName(first.terminalId || first.source_terminal_id || '-'),
                        type: 'INVENTARIO',
                        date: latest.createdAt || latest.timestamp || first.createdAt || first.timestamp,
                        status: aggregateDocumentStatus(group),
                        error: group.map(resolveDocumentError).find(Boolean),
                        movementCount: group.length,
                        raw: {
                            ...first,
                            id: first.id || groupKey,
                            documentRef: id,
                            movementCount: group.length,
                            movements: group
                        }
                    };
                });

                const formattedZs = (zReports as any[] || []).map(z => ({
                    key: `zReports:${z.id}`,
                    collection: 'zReports',
                    id: z.sequenceNumber || z.id,
                    terminalId: z.terminalId || '-',
                    terminalLabel: resolveTerminalDisplayName(z.terminalId || z.source_terminal_id || '-'),
                    type: 'CIERRE_Z',
                    date: z.closedAt,
                    status: resolveDocumentStatus(z),
                    error: resolveDocumentError(z),
                    raw: z
                }));

                const formatOperationalDocuments = (
                    collection: string,
                    type: string,
                    documents: any,
                ) => (Array.isArray(documents) ? documents : []).map((document: any) => ({
                    key: `${collection}:${document.id}`,
                    collection,
                    id: resolveSyncDocumentDisplayId(collection, document),
                    terminalId: document.terminalId || document.source_terminal_id || '-',
                    terminalLabel: resolveTerminalDisplayName(document.terminalId || document.source_terminal_id || '-'),
                    type,
                    date: document.syncBlockedAt
                        || document.updatedAt
                        || document.createdAt
                        || document.timestamp
                        || document.date
                        || '1970-01-01T00:00:00.000Z',
                    status: resolveDocumentStatus(document),
                    error: resolveDocumentError(document),
                    raw: document,
                }));

                const formattedOperational = [
                    ...formatOperationalDocuments('cashMovements', 'EFECTIVO', cashMovements),
                    ...formatOperationalDocuments('customerMutations', 'CLIENTE', customerMutations),
                    ...formatOperationalDocuments('posUserMutations', 'USUARIO', posUserMutations),
                    ...formatOperationalDocuments('catalogEdits', 'CATÁLOGO', (catalogEdits as any[] || []).filter(edit =>
                        shouldShowCatalogEditInSyncMonitor(edit, canViewCatalogConflicts)
                    )),
                    ...formatOperationalDocuments('wallet_transactions', 'WALLET', walletTransactions),
                    ...formatOperationalDocuments('loyalty_events', 'LEALTAD', loyaltyEvents),
                ];

                const combined = [...formattedTxns, ...formattedRes, ...formattedMovs, ...formattedZs, ...formattedOperational]
                    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

                setAuditData(combined);
            }
        } catch (error) {
            console.error('Error loading local sync documents:', error);
            setAuditLoadError('No se pudieron cargar los documentos locales. Pulsa Refrescar lista para reintentar.');
        } finally {
            auditLoadInFlight.current = false;
            activeAuditQuery.current = null;
            setIsLoadingAudit(false);
            if (auditReloadRequested.current) {
                auditReloadRequested.current = false;
                void loadAuditRef.current();
            }
        }
    };

    loadAuditRef.current = loadAuditData;

    const loadStatus = async () => {
        // Local documents must remain available when remote diagnostics fail or stall.
        await loadAuditData();
        try {
            const statuses = await syncManager.getSyncStatus();
            setStatus(statuses);
            const profile = loadSyncProfile();
            const target = resolveSyncTarget(profile);
            setSyncProfile(profile);
            setSyncTarget(target);
            const persistedValue = await db.get('config');
            const persistedConfig = persistedValue && !Array.isArray(persistedValue)
                ? persistedValue as unknown as BusinessConfig
                : null;
            const effectiveConfig = persistedConfig || config;
            const enabledCurrencies = (effectiveConfig.currencies || [])
                .filter((currency) => currency.isEnabled)
                .map((currency) => currency.code);
            const baseCurrency = (effectiveConfig.currencies || [])
                .find((currency) => currency.isBase)?.code
                || enabledCurrencies[0]
                || 'DOP';
            const configPushState = getConfigPushV2Diagnostics();
            setConfigPushDiagnostics({
                baseCurrency,
                enabledCurrencies,
                versionHash: configPushState.versionHash,
                configVersion: Number(configPushState.domainVersions.config || 0),
                appliedAt: configPushState.appliedAt,
            });

            // Get connection status
            const connStatus = syncManager.getSyncConnectionStatus();
            setConnectionStatus(connStatus);
            const effectiveIsMaster = permissionService.isMasterTerminal()
                || profile.posRuntime === 'MASTER'
                || String(connStatus?.mode || '').toUpperCase() === 'MASTER';
            setIsMaster(effectiveIsMaster);

            // Load connected terminals if Master
            let opStatus: any = null;
            if (effectiveIsMaster) {
                const terminals = await syncManager.getConnectedTerminals();
                opStatus = await syncManager.getOperationalStatus();
                setErpForwardStatus(opStatus?.erpForward || null);

                const allTerminalIds = new Set([
                    ...terminals.map(t => t.terminalId),
                    ...(opStatus?.terminals?.map((t: any) => t.terminalId) || [])
                ]);
                const [
                    products,
                    customers,
                    suppliers,
                    users,
                    warehouses,
                    paymentMethods,
                    internalSequences,
                    productStocks
                ] = await Promise.all([
                    db.get('products'),
                    db.get('customers'),
                    db.get('suppliers'),
                    db.get('users'),
                    db.get('warehouses'),
                    db.get('paymentMethods'),
                    db.get('internalSequences'),
                    db.get('productStocks')
                ]);
                setDiagnosticCounts({
                    products: Array.isArray(products) ? products.length : 0,
                    customers: Array.isArray(customers) ? customers.length : 0,
                    suppliers: Array.isArray(suppliers) ? suppliers.length : 0,
                    users: Array.isArray(users) ? users.length : 0,
                    warehouses: Array.isArray(warehouses) ? warehouses.length : 0,
                    paymentMethods: Array.isArray(paymentMethods) ? paymentMethods.length : 0,
                    internalSequences: Array.isArray(internalSequences) ? internalSequences.length : 0,
                    productStocks: Array.isArray(productStocks) ? productStocks.length : 0,
                });

                const mergedTerminals = Array.from(allTerminalIds)
                    .filter(tid => /^t\d+$/i.test(tid)) // Only show "real" terminals (t1, t2, t3...)
                    .map(tid => {
                        const connectedInfo = terminals.find(t => t.terminalId === tid);
                        const opInfo = opStatus?.terminals?.find((t: any) => t.terminalId === tid);
                        const isLocal = tid === permissionService.getTerminalId();

                        return {
                            terminalId: tid,
                            ip: isLocal ? 'Localhost' : (connectedInfo?.ip || '-'),
                            lastSeen: isLocal ? new Date().toISOString() : (connectedInfo?.lastSeen || null),
                            ...(connectedInfo || {}),
                            ...(opInfo || {}),
                            status: isLocal ? 'MASTER' : (connectedInfo?.status || 'OFFLINE')
                        };
                    });

                setConnectedTerminals(mergedTerminals);
            } else {
                setErpForwardStatus(null);
            }

        } catch (error) {
            console.error('Error loading sync status:', error);
        }
    };

    const initialLoadDone = React.useRef(false);

    // Initial load
    useEffect(() => {
        if (initialLoadDone.current) return;

        const connStatus = syncManager.getSyncConnectionStatus();
        if (!permissionService.isMasterTerminal() && connStatus.masterUrl) {
            setMasterUrl(connStatus.masterUrl);
        }
        loadStatus();
        initialLoadDone.current = true;
    }, []);

    // Memoized Filtered Content
    const filteredAuditData = React.useMemo(() => {
        if (nativePagination) return auditData;
        return auditData.filter(item => {
            const itemId = String(item.id || '').toLowerCase();
            const matchesSearch = itemId.includes(searchTerm.toLowerCase()) ||
                (item.raw?.ncf || '').toLowerCase().includes(searchTerm.toLowerCase());
            const matchesStatus = statusFilter === 'ALL' || item.status === statusFilter;
            const matchesTerminal = terminalFilter === 'ALL' || item.terminalId === terminalFilter;
            return matchesSearch && matchesStatus && matchesTerminal;
        });
    }, [auditData, searchTerm, statusFilter, terminalFilter]);

    // Reset pagination when filters change
    useEffect(() => {
        setCurrentPage(1);
    }, [searchTerm, statusFilter, terminalFilter, rowsPerPage]);

    const selectedJsonText = React.useMemo(() => {
        if (!selectedJson) return '';
        return JSON.stringify(selectedJson, null, 2);
    }, [selectedJson]);

    useEffect(() => {
        setJsonCopyStatus(null);
    }, [selectedJson]);

    const copyTextToClipboard = async (text: string): Promise<boolean> => {
        if (!text) return false;

        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch {
            // Fallback below handles Android WebView cases without Clipboard API permission.
        }

        try {
            const textarea = document.createElement('textarea');
            textarea.value = text;
            textarea.setAttribute('readonly', 'true');
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            textarea.style.left = '-9999px';
            document.body.appendChild(textarea);
            textarea.focus();
            textarea.select();
            const copied = document.execCommand('copy');
            document.body.removeChild(textarea);
            return copied;
        } catch {
            return false;
        }
    };

    const handleCopySelectedJson = async () => {
        const copied = await copyTextToClipboard(selectedJsonText);
        setJsonCopyStatus(copied ? 'COPIED' : 'ERROR');
    };

    const resolveRetryResult = async (item: any): Promise<{ status: 'SYNCED' | 'PENDING' | 'ERROR'; error?: string }> => {
        if (!item?.collection) return { status: 'PENDING' };

        if (item.collection === 'inventoryLedger' && Array.isArray(item.raw?.movements)) {
            const movementIds = new Set(item.raw.movements.map((movement: any) => movement.id).filter(Boolean));
            const movements = (await Promise.all(Array.from(movementIds).map(id => db.getDocument('inventoryLedger', String(id))))).filter(Boolean);
            return {
                status: aggregateDocumentStatus(movements),
                error: movements.map(resolveDocumentError).find(Boolean)
            };
        }

        const document = await db.getDocument(item.collection as any, item.raw?.id);
        if (!document) return { status: 'PENDING' };

        return {
            status: resolveDocumentStatus(document),
            error: resolveDocumentError(document)
        };
    };

    // Pagination Logic
    const auditTotal = nativePagination ? auditTotals.total : filteredAuditData.length;
    const totalPages = Math.ceil(auditTotal / rowsPerPage);
    const paginatedData = nativePagination ? filteredAuditData : filteredAuditData.slice(
        (currentPage - 1) * rowsPerPage,
        currentPage * rowsPerPage
    );

    const startIndex = (currentPage - 1) * rowsPerPage;
    const endIndex = Math.min(startIndex + rowsPerPage, auditTotal);

    // Periodic polling
    useEffect(() => {
        const interval = setInterval(() => {
            if (!retryInFlight.current) void loadAuditData();
        }, 30000);
        return () => clearInterval(interval);
    }, [activeTab, currentPage, rowsPerPage, searchTerm, statusFilter, terminalFilter]);

    const firstAuditQuery = React.useRef(true);
    useEffect(() => {
        if (firstAuditQuery.current) { firstAuditQuery.current = false; return; }
        if (!nativePagination || activeTab !== 'MONITOR') return;
        const timer = window.setTimeout(() => void loadAuditRef.current(), 200);
        return () => window.clearTimeout(timer);
    }, [activeTab, currentPage, rowsPerPage, searchTerm, statusFilter, terminalFilter]);



    const handleSync = () => {
        if (isSyncing) return;
        setIsSyncing(true);
        setSyncFeedback(null);

        // Detach the batch from the click handler. Every phase enters through
        // the same idle gate as automatic sync, so downloads, applies and
        // uploads cannot compete with an operator transition.
        void (async () => {
            let stage: ManualSyncStage = 'ESPERA';
            try {
                await waitForBackgroundSyncWindow();
                if (!syncManager.isUsingConfigPushV2Primary()) {
                    stage = 'CONFIGURACION';
                    await syncTriggerCoordinator.request({ reason: 'MANUAL' });
                }
                await yieldBackgroundSyncChunk();
                stage = 'SINCRONIZAR_TODO';
                await syncManager.manualSyncAll();

                setLastSyncTime(new Date());
                setSyncFeedback({
                    type: 'success',
                    message: 'Sincronización completada en segundo plano.',
                });
                await yieldBackgroundSyncChunk();
                stage = 'MONITOR';
                await loadStatus();
            } catch (error) {
                console.error('Sync error:', error);
                setSyncFeedback({
                    type: 'error',
                    message: formatManualSyncFailure(error, stage),
                });
            } finally {
                setIsSyncing(false);
            }
        })();
    };

    const handleExportReferences = async () => {
        if (isExportingReferences || isSyncing || referenceExportController.current) return;
        const controller = new AbortController();
        referenceExportController.current = controller;
        setIsExportingReferences(true); setReferenceExportJson('');
        setReferenceExportMessage('Preparando archivo local. No se modifica la base de datos.');
        try {
            if (!dbAdapter.masterSyncV3Store?.readBaselineReferenceInventory) throw new Error('SYNC_V3_NATIVE_STORE_UNAVAILABLE');
            const result = await runBaselineReferenceExport({
                read: options => dbAdapter.masterSyncV3Store!.readBaselineReferenceInventory!(options),
                readBinding: readOperationalTerminalBinding,
                readIdentity: readOperationalCatalogBindingProof,
                signal: controller.signal,
                onProgress: progress => {
                    if (referenceExportMounted.current) setReferenceExportMessage(`${progress.table} · ${progress.rows} filas · ${progress.references} referencias. No realices cobros durante la lectura.`);
                },
                onPreview: preview => { if (referenceExportMounted.current) setReferenceExportJson(preview); },
            });
            if (referenceExportMounted.current) setReferenceExportMessage(`${result.summary.referenceCount} referencias · ${result.summary.tableCount} tablas · ${result.summary.issueCount} incidencias. ${result.summary.referenceInventoryComplete ? 'Censo completado.' : 'Cobertura incompleta: revisar incidencias.'} Archivo: ${result.path}`);
        } catch (error) {
            if (referenceExportMounted.current) setReferenceExportMessage(error instanceof BaselineReferenceRowTooLargeError
                ? `Exportación detenida sin recortar datos: tabla ${error.table}, fila de ${error.rowBytes} bytes; límite seguro ${REFERENCE_AUDIT_PAGE_BYTES} bytes. Necesita diagnóstico específico para esa tabla. No se publicó un reporte final.`
                : error instanceof Error && error.message === 'REFERENCE_AUDIT_REPORT_CLEANUP_FAILED'
                ? 'Exportación no completada. No se pudo confirmar la limpieza del archivo de diagnóstico; no lo uses como censo válido. Los datos del POS no se modificaron.'
                : error instanceof Error && error.message === 'REFERENCE_AUDIT_CANCELLED'
                ? 'Exportación cancelada. No se publicó un reporte final; datos conservados.'
                : `Exportación no completada. ${formatManualSyncFailure(error, 'MONITOR')} No se publicó un reporte final. Revisa espacio y permisos de archivos; no borres datos del POS.`);
        } finally {
            referenceExportController.current = null;
            if (referenceExportMounted.current) setIsExportingReferences(false);
        }
    };

    const handleCopyReferenceJson = async () => {
        try {
            if (!navigator.clipboard?.writeText) throw new Error('CLIPBOARD_UNAVAILABLE');
            await navigator.clipboard.writeText(referenceExportJson);
            setReferenceExportMessage('Vista parcial copiada. El censo completo está en el archivo JSONL.');
        } catch { setReferenceExportMessage('Selecciona el texto del reporte y cópialo manualmente.'); }
    };

    const handleRetryConfigPush = async () => {
        setIsRetryingConfigPush(true);
        setConfigPushRetryResult(null);
        try {
            const result = await triggerErpSyncOutbox('manual_sync');
            await loadStatus();
            if (!result) {
                throw new Error('La terminal no tiene una identidad ERP activa para consultar configuración.');
            }
            if (result.failed > 0) {
                throw new Error(`${result.failed} evento(s) de configuración terminaron con error.`);
            }
            setConfigPushRetryResult({
                type: 'success',
                message: result.applied > 0
                    ? `Configuración aplicada correctamente (${result.applied} evento(s)).`
                    : 'Sin cambios pendientes. La configuración local ya está actualizada.',
            });
        } catch (error) {
            setConfigPushRetryResult({
                type: 'error',
                message: error instanceof Error ? error.message : 'No se pudo sincronizar la configuración.',
            });
        } finally {
            setIsRetryingConfigPush(false);
        }
    };

    const handleRetryDocument = async (item: any) => {
        if (retryInFlight.current) return;
        retryInFlight.current = true;
        const feedbackKey = item?.key || `${item?.collection || 'document'}:${item?.id || item?.raw?.id || Date.now()}`;
        try {
            if (!item?.collection || !item?.raw?.id) return;
            setRetryingDocumentKey(feedbackKey);
            setRetryFeedback({ key: feedbackKey, type: 'pending', message: 'Reintentando envio...' });

            if (item.collection === 'catalogEdits') {
                if (!canRetryCatalogConflicts) throw new Error('Tu rol no permite reintentar cambios de catálogo.');
                await db.saveDocument('catalogEdits', {
                    ...item.raw, status: 'PENDING', syncStatus: 'PENDING', syncError: undefined,
                    nextAttemptAt: 0, message: 'Reintento solicitado por un usuario autorizado.',
                });
                await catalogEditQueue.process();
            } else if (item.collection === 'zReports') {
                await backgroundSyncManager.retryZReport(item.raw.id);
            } else {
                if (item.collection === 'inventoryLedger' && Array.isArray(item.raw.movements)) {
                    await Promise.all(item.raw.movements.map((movement: any) =>
                        db.saveDocument('inventoryLedger' as any, {
                            ...movement,
                            syncStatus: 'PENDING',
                            syncError: undefined,
                            cloudSyncStatus: undefined,
                            cloudSyncError: undefined,
                            erpSyncStatus: undefined,
                            erpSyncResponse: undefined,
                            erpSyncedAt: undefined,
                            syncRetryAfter: undefined,
                            syncStartedAt: undefined,
                            syncBlockedReason: undefined,
                            syncBlockedAt: undefined
                        })
                    ));
                } else {
                    await db.saveDocument(item.collection as any, {
                        ...item.raw,
                        syncStatus: 'PENDING',
                        syncError: undefined,
                        cloudSyncStatus: undefined,
                        cloudSyncError: undefined,
                        syncResponse: undefined,
                        syncedAt: undefined,
                        erpSyncStatus: undefined,
                        erpSyncResponse: undefined,
                        erpSyncedAt: undefined,
                        syncRetryAfter: undefined,
                        syncStartedAt: undefined,
                        syncBlockedReason: undefined,
                        syncBlockedAt: undefined,
                        _forceSyncReplay: item.collection === 'transactions' ? true : item.raw?._forceSyncReplay
                    });
                }

                await backgroundSyncManager.triggerSyncAndWait();

                if (
                    item.collection === 'transactions' &&
                    permissionService.isMasterTerminal() &&
                    !syncManager.isUsingErpOperationalTarget()
                ) {
                    try {
                        await syncManager.retryErpForwardQueue([resolveRetryId(item)].filter(Boolean) as string[]);
                    } catch (error) {
                        console.warn('ERP forward queue retry failed after local requeue:', error);
                    }
                }

            }
            await loadAuditData();

            const result = await resolveRetryResult(item);
            if (result.status === 'SYNCED') {
                setRetryFeedback({ key: feedbackKey, type: 'success', message: 'Documento enviado correctamente.' });
            } else if (result.status === 'ERROR') {
                const message = result.error || 'El reintento termino con error.';
                setRetryFeedback({ key: feedbackKey, type: 'error', message });

            } else {
                setRetryFeedback({ key: feedbackKey, type: 'pending', message: 'Reintento solicitado. El documento sigue pendiente.' });

            }
        } catch (error) {
            console.error('Error retrying document sync:', error);
            setRetryFeedback({
                key: feedbackKey,
                type: 'error',
                message: error instanceof Error ? error.message : 'Error desconocido'
            });
            await loadAuditData();
        } finally {
            retryInFlight.current = false;
            setRetryingDocumentKey(null);
        }
    };

    const handleCatalogConflictAction = async (item: any, action: 'RETRY' | 'DISCARD' | 'ACCEPT_ERP' | 'FORCE') => {
        const permissions = {
            RETRY: canRetryCatalogConflicts,
            DISCARD: canDiscardCatalogConflicts,
            ACCEPT_ERP: canAcceptErpCatalogConflicts,
            FORCE: canForceCatalogConflicts,
        };
        if (!permissions[action] || !currentUser?.id) {
            setRetryFeedback({ key: item.key, type: 'error', message: 'Tu rol no permite ejecutar esta acción.' });
            return;
        }
        const warning = action === 'FORCE'
            ? 'Se intentará reemplazar el valor actual del ERP con el valor local. ¿Continuar?'
            : action === 'ACCEPT_ERP'
                ? 'Se abandonará el cambio local y se descargará el valor vigente del ERP. ¿Continuar?'
                : action === 'DISCARD'
                    ? 'Se descartará este cambio local pendiente. ¿Continuar?'
                    : null;
        if (warning && !window.confirm(warning)) return;
        setRetryingDocumentKey(item.key);
        setRetryFeedback({ key: item.key, type: 'pending', message: 'Resolviendo conflicto...' });
        try {
            await resolveCatalogConflict(item.raw, action, currentUser.id);
            if (action === 'ACCEPT_ERP') await triggerErpSyncOutbox('manual_sync');
            await loadAuditData();
            setRetryFeedback({ key: item.key, type: 'success', message: action === 'ACCEPT_ERP'
                ? 'Valor del ERP aceptado y actualización solicitada.'
                : action === 'DISCARD' ? 'Cambio local descartado.' : 'Nuevo intento guardado en la cola durable.' });
        } catch (error) {
            setRetryFeedback({ key: item.key, type: 'error', message: error instanceof Error ? error.message : 'No se pudo resolver el conflicto.' });
            await loadAuditData();
        } finally {
            setRetryingDocumentKey(null);
        }
    };

    const handleRefreshAudit = async () => {
        setIsRefreshingAudit(true);
        try {
            await loadAuditData();
        } finally {
            setIsRefreshingAudit(false);
        }
    };

    const handleRetryErpForward = async () => {
        setIsRetryingErpForward(true);
        try {
            if (syncManager.isUsingErpOperationalTarget()) {
                const requeued = await backgroundSyncManager.requeueBlockedOperationalDocuments();
                await backgroundSyncManager.triggerSyncAndWait();
                await loadStatus();
                alert(`✅ Reintento ejecutado. Documentos reencolados: ${requeued}. Revisa el monitor para confirmar si quedaron pendientes o con error.`);
                return;
            }

            const result = await syncManager.retryErpForwardQueue();
            await loadStatus();
            alert(`✅ Reintento ERP solicitado. En cola: ${result?.pending ?? 0}`);
        } catch (error) {
            console.error('Error retrying ERP forward:', error);
            alert('❌ No se pudo reintentar la cola ERP: ' + (error instanceof Error ? error.message : 'Error desconocido'));
        } finally {
            setIsRetryingErpForward(false);
        }
    };

    const handleSendCloudSnapshot = async () => {
        setIsSendingSnapshot(true);
        try {
            const result = await posCloudStagingService.sendSnapshot('MANUAL_SYNC_SETTINGS');
            await loadStatus();
            const pushed = Object.entries(result.pushed)
                .map(([collection, count]) => `${collection}: ${count}`)
                .join(', ');
            alert(pushed
                ? `✅ Snapshot enviado a cloud staging.\n${pushed}`
                : `ℹ️ No se envió snapshot. Canal actual: ${result.targetKind}`);
        } catch (error) {
            console.error('Cloud staging snapshot failed:', error);
            alert('❌ No se pudo enviar snapshot de maestros: ' + (error instanceof Error ? error.message : 'Error desconocido'));
        } finally {
            setIsSendingSnapshot(false);
        }
    };

    const handleTestConnection = async () => {
        if (!masterUrl) {
            alert('⚠️ Por favor ingresa la URL del Master terminal');
            return;
        }

        // Normalize URL (handle Https:// and trailing slashes)
        const normalizedUrl = masterUrl.trim().replace(/\/$/, '');
        const isHttpsOrigin = window.location.protocol === 'https:';
        const isTargetHttps = normalizedUrl.toLowerCase().startsWith('https:');
        const isTargetPort3001 = normalizedUrl.includes(':3001');

        // Mixed Content / Proxy Warning
        if (isHttpsOrigin && isTargetPort3001) {
            const usePort3000 = await clicConfirm(
                '⚠️ Estás usando HTTPS en el puerto 3001.\n\n' +
                'Debido a restricciones de seguridad (Mixed Content), es probable que la conexión falle directamente al puerto 3001.\n\n' +
                '¿Deseas intentar usar el puerto 3000? (Recomendado para usar el proxy de seguridad)'
            );
            if (usePort3000) {
                const newUrl = normalizedUrl.replace(':3001', ':3000');
                setMasterUrl(newUrl);
                alert(`URL actualizada a: ${newUrl}. Intenta probar la conexión de nuevo.`);
                return;
            }
        }

        setIsTestingConnection(true);
        try {
            // 1. Ping test
            const isReachable = await syncManager.testConnection(normalizedUrl);
            if (!isReachable) {
                let extraInfo = '';
                if (isHttpsOrigin && !isTargetHttps) {
                    extraInfo = '\n\n⚠️ NOTA: Tu App usa HTTPS, pero intentas conectar vía HTTP. El navegador bloqueará esta conexión por seguridad.';
                } else if (isTargetHttps && normalizedUrl.includes('192.168.')) {
                    extraInfo = '\n\n⚠️ NOTA: Usar HTTPS con IPs locales suele requerir certificados válidos o aceptar el riesgo en el navegador.';
                }

                alert(`❌ No se detecta el servidor en ${normalizedUrl}.\n\nAsegúrate de que:\n1. La IP es correcta (ej. 192.168.x.x)\n2. El puerto es 3000 (recomendado) o 3001\n3. El servidor backend está corriendo${extraInfo}`);
                return;
            }

            // 2. Auth test
            const response = await fetch(`${normalizedUrl}/api/sync/auth`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    terminalId: permissionService.getTerminalId() || 'test-conn',
                    deviceToken: 'test-probe'
                })
            });

            if (response.ok) {
                alert('✅ Conexión exitosa con el Master terminal (Ping + Auth OK)!');
            } else {
                alert(`⚠️ El servidor en ${normalizedUrl} responde, pero la autenticación falló: ${response.status} ${response.statusText}`);
            }
        } catch (error) {
            console.error('Connection test error:', error);
            alert(`❌ Error de conexión intentando contactar a ${normalizedUrl}:\n` +
                (error instanceof Error ? error.message : 'No se puede alcanzar el servidor') +
                '\n\nTip: Si usas HTTPS, intenta usar el puerto 3000 en lugar del 3001.');
        } finally {
            setIsTestingConnection(false);
        }
    };

    // Sync Progress State
    const [showProgressModal, setShowProgressModal] = useState(false);
    const [syncModules, setSyncModules] = useState<any[]>([]);

    useEffect(() => {
        const handleSyncStart = (e: CustomEvent) => {
            setSyncModules(e.detail.modules.map((m: any) => ({ ...m, status: 'PENDING' })));
            setShowProgressModal(true);
        };

        const handleSyncProgress = (e: CustomEvent) => {
            setSyncModules(prev => prev.map(m => {
                if (m.id === e.detail.id) {
                    return { ...m, status: e.detail.status, message: e.detail.message, count: e.detail.count };
                }
                return m;
            }));
        };

        window.addEventListener('syncStart', handleSyncStart as EventListener);
        window.addEventListener('syncProgress', handleSyncProgress as EventListener);

        return () => {
            window.removeEventListener('syncStart', handleSyncStart as EventListener);
            window.removeEventListener('syncProgress', handleSyncProgress as EventListener);
        };
    }, []);

    const handleForcePull = async () => {
        if (!await clicConfirm('⚠️ ¿Estás seguro? Esto reiniciará la sincronización y descargará TODO del servidor nuevamente.')) return;

        // Modal will open via event listener
        try {
            await syncManager.forcePullAll();
            // Wait a bit before closing to let user see success
            // Modal handles its own close button which reloads
        } catch (error) {
            console.error('Force pull error:', error);
            alert('❌ Error crítico: ' + (error instanceof Error ? error.message : 'Error desconocido'));
        }
    };


    const connected = connectionStatus?.isOnline && (isMaster || connectionStatus.isAuthenticated);
    const connectionLabel = !connectionStatus ? 'Comprobando conexión…'
        : connected ? (isMaster ? 'Servidor activo' : 'Conectada a la maestra')
        : 'Sin conexión';

    return (
        <div className="flex flex-col h-full min-h-0 min-w-0 bg-white text-slate-900 relative">
            <SyncProgressModal
                isOpen={showProgressModal}
                onClose={() => window.location.reload()}
                modules={syncModules}
            />


            <header className="shrink-0 border-b border-slate-200 bg-white">
                <div className="mx-auto flex max-w-7xl items-center px-3 py-3 sm:px-6 sm:py-4">
                    <span className="mr-3 hidden h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-violet-100 text-violet-700 sm:flex">
                        <RefreshCw size={23} className={isSyncing ? 'animate-spin' : ''} />
                    </span>
                    <div className="min-w-0 flex-1">
                        <h1 className="text-base font-black leading-tight tracking-tight sm:text-xl">Centro de sincronización</h1>
                        <div className="mt-1 flex flex-wrap items-center text-xs font-semibold text-slate-600">
                            <span className="mr-2 inline-flex items-center">
                                {isMaster ? <Server size={14} className="mr-1" /> : <Monitor size={14} className="mr-1" />}
                                {isMaster ? 'Caja maestra' : 'Caja cliente'}
                            </span>
                            <span role="status" className={`inline-flex items-center rounded-full px-2 py-1 text-xs font-bold ${!connectionStatus ? 'text-slate-500' : connected ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>
                                {connectionStatus && (connected ? <Wifi className="mr-1" size={14} /> : <WifiOff className="mr-1" size={14} />)}
                                {connectionLabel}
                            </span>
                            {lastSyncTime && <span className="ml-2 hidden lg:inline">Última sincronización manual · {lastSyncTime.toLocaleTimeString()}</span>}
                        </div>
                    </div>
                    <button type="button" onClick={handleSync} disabled={isSyncing}
                        className="ml-2 inline-flex h-11 shrink-0 appearance-none items-center justify-center rounded-xl bg-violet-700 px-3 text-sm font-bold text-white shadow-sm hover:bg-violet-800 disabled:opacity-60 sm:px-5">
                        <RefreshCw size={17} className={`mr-2 hidden sm:block ${isSyncing ? 'animate-spin' : ''}`} />
                        {isSyncing ? 'Procesando…' : 'Sincronizar'}
                    </button>
                    <button type="button" onClick={onClose} aria-label="Cerrar centro de sincronización"
                        className="ml-2 flex h-11 w-11 shrink-0 appearance-none items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-violet-50"><X size={20} /></button>
                </div>
            </header>

            <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
                <div className="mx-auto max-w-7xl px-3 pb-6 sm:px-6">
                    <PendingOperationsRecoveryPanel />
                    {syncFeedback && (
                        <p role="status" className={`mt-3 whitespace-pre-wrap break-words rounded-xl px-4 py-3 text-sm font-semibold ${syncFeedback.type === 'error' ? 'bg-red-50 text-red-800' : 'bg-emerald-50 text-emerald-800'}`}>
                            {syncFeedback.message}
                        </p>
                    )}
                    <div>
                        <nav aria-label="Secciones de sincronización" className="mb-4 grid grid-cols-3 border-b border-slate-200 sm:flex">
                            {[
                                { id: 'MONITOR', label: 'Monitor', icon: Database },
                                { id: 'TERMINALS', label: 'Terminales', icon: Monitor, hidden: !isMaster },
                                { id: 'CONFIG', label: 'Conexión', icon: Globe, hidden: isMaster },
                                { id: 'HELP', label: 'Ayuda', icon: ShieldCheck },
                            ].filter(t => !t.hidden).map(tab => (
                                <button key={tab.id} type="button" aria-pressed={activeTab === tab.id}
                                    onClick={() => setActiveTab(tab.id as any)}
                                    className={`flex h-12 appearance-none items-center justify-center border-b-2 bg-white text-xs font-bold sm:px-6 sm:text-sm ${activeTab === tab.id
                                        ? 'border-violet-700 text-violet-700'
                                        : 'border-transparent text-slate-600 hover:text-violet-700'}`}>
                                    <tab.icon size={17} className="mr-2 hidden sm:block" />
                                    {tab.label}
                                </button>
                            ))}
                        </nav>

                        {activeTab === 'CONFIG' && !isMaster && (
                            <div className="mt-6 p-6 bg-blue-50 border border-blue-200 rounded-2xl">
                                <h3 className="font-black text-blue-900 mb-3 flex items-center justify-center space-x-2">
                                    <Globe size={18} /> Configuración de Conexión
                                </h3>
                                <p className="text-sm text-blue-700 mb-4">
                                    Ingresa la dirección de la caja maestra con el puerto <strong>3001</strong>.<br />
                                    Ejemplo: <code className="break-all bg-blue-100 px-2 py-0.5 rounded">https://192.168.1.100:3001</code>
                                </p>
                                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
                                    <input
                                        type="text"
                                        value={masterUrl}
                                        onChange={(e) => setMasterUrl(e.target.value)}
                                        placeholder="https://192.168.1.100:3001"
                                        className="w-full min-w-0 bg-white px-4 py-3 rounded-xl border-2 border-blue-200 focus:border-blue-500 focus:outline-none font-mono text-sm"
                                    />
                                    <button
                                        onClick={handleTestConnection}
                                        disabled={isTestingConnection || !masterUrl}
                                        className="px-4 py-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-xl font-bold transition-colors flex items-center justify-center space-x-2"
                                    >
                                        {isTestingConnection ? (
                                            <><RefreshCw className="animate-spin" size={16} /> Probando...</>
                                        ) : (
                                            <>Probar Conexión</>
                                        )}
                                    </button>
                                    <button
                                        onClick={async () => {
                                            try {
                                                await syncManager.setMasterUrl(masterUrl);
                                                alert('✅ Configuración guardada y conexión establecida exitosamente');
                                                await loadStatus();
                                            } catch (error) {
                                                console.error('Error saving config:', error);
                                                alert('⚠️ Configuración guardada, pero no se pudo conectar con el Master: ' + (error instanceof Error ? error.message : 'Error desconocido'));
                                                await loadStatus();
                                            }
                                        }}
                                        disabled={!masterUrl}
                                        className="px-4 py-3 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-xl font-bold transition-colors flex items-center justify-center space-x-2"
                                    >
                                        <CheckCircle2 size={16} /> Guardar
                                    </button>

                                </div>
                                {connectionStatus?.masterUrl && (
                                    <p className="break-all text-xs text-blue-600 mt-2">
                                        ✓ Configurado: {connectionStatus.masterUrl}
                                    </p>
                                )}

                                <div className="mt-10 pt-6 border-t border-blue-100">
                                    <p className="rounded-xl border border-blue-100 bg-blue-50 p-3 text-sm text-blue-800">
                                        La identidad del equipo se conserva fuera de la BD local. Limpiar la BD o actualizar el APK no cambia el dispositivo.
                                        Para cambiar de equipo, vincula el dispositivo nuevo mediante autorización administrativa.
                                    </p>
                                </div>
                            </div>
                        )}

                        {activeTab === 'MONITOR' && (

                            <div className="space-y-4">
                                <details className="rounded-xl border border-slate-200 bg-white">
                                    <summary className="cursor-pointer px-4 py-3 text-sm font-bold text-slate-700 hover:text-violet-700">
                                        Diagnóstico y recuperación
                                        <span className="ml-2 hidden font-normal text-slate-500 md:inline">Canal, datos locales y configuración</span>
                                        {configPushRetryResult?.type === 'error' && <span className="ml-2 text-red-700">Revisar configuración</span>}
                                    </summary>
                                    <div className="space-y-4 border-t border-slate-200 p-3 sm:p-4">
                                        <div className="rounded-2xl border border-slate-200 bg-slate-50 p-5 shadow-sm">
                                            <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                                                <div>
                                                    <h3 className="text-sm font-black uppercase tracking-widest text-slate-700">
                                                        Ruta de sincronización
                                                    </h3>
                                                    <p className="mt-1 text-sm font-semibold text-slate-500">
                                                        Destino configurado para los envíos de esta caja. Los recuentos corresponden a los datos locales.
                                                    </p>
                                                </div>
                                                <button
                                                    onClick={handleSendCloudSnapshot}
                                                    disabled={isSendingSnapshot || syncTarget.kind !== 'POS_CLOUD_STAGING'}
                                                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-3 text-xs font-black uppercase tracking-widest text-white shadow-sm transition-all hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                                                >
                                                    <UploadCloud size={16} className={isSendingSnapshot ? 'animate-pulse' : ''} />
                                                    Enviar snapshot maestros
                                                </button>
                                            </div>

                                            <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-4">
                                                {[
                                                    ['Producto contratado', syncProfile.contractedProduct],
                                                    ['Rol de caja', syncProfile.posRuntime],
                                                    ['Canal cloud', syncTarget.kind],
                                                    ['Fuente maestros', syncTarget.dataMaster],
                                                    ['Cliente ve ERP', syncTarget.customerErpAccess ? 'SI' : 'NO'],
                                                    ['Cloud staging', syncProfile.cloudStagingReady || syncTarget.kind === 'POS_CLOUD_STAGING' ? 'LISTO' : 'NO'],
                                                    ['ERP ventas', syncProfile.erpReadyForSales ? 'LISTO' : 'NO'],
                                                    ['Última copia', localStorage.getItem('clic_pos_cloud_staging_last_snapshot_at') || 'N/D'],
                                                ].map(([label, value]) => (
                                                    <div key={label} className="rounded-xl border border-slate-200 bg-white p-3">
                                                        <div className="text-[10px] font-black uppercase tracking-widest text-slate-400">{label}</div>
                                                        <div className="mt-1 break-words text-sm font-black text-slate-800">{value}</div>
                                                    </div>
                                                ))}
                                            </div>

                                            <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
                                                {Object.entries(diagnosticCounts).map(([collection, count]) => (
                                                    <div key={collection} className="rounded-lg bg-white px-3 py-2 text-center ring-1 ring-slate-100">
                                                        <div className="break-words text-xs font-semibold text-slate-600">{collectionLabels[collection] || collection}</div>
                                                        <div className="text-lg font-black text-slate-900">{count}</div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>

                                        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                                            <h3 className="font-bold">Inventario de referencias locales V3</h3>
                                            <p className="mt-2 text-sm">Recorre las referencias V3 y relaciones declaradas de todas las tablas de SQLite, sin modificar datos, vinculación ni protección. El archivo JSONL se escribe por partes. No realices cobros durante la lectura. Puedes cancelar y la protección permanece activa. El ticket en memoria queda fuera; no ejecuta migraciones ni envía información al servidor.</p>
                                            <button type="button" disabled={isExportingReferences || isSyncing} onClick={() => void handleExportReferences()} className="mt-3 rounded-xl bg-blue-600 px-4 py-3 font-bold text-white disabled:opacity-50">
                                                {isExportingReferences ? 'Generando inventario local…' : 'Exportar inventario local V3 (solo lectura)'}
                                            </button>
                                            {isExportingReferences && <button type="button" onClick={() => referenceExportController.current?.abort()} className="ml-3 appearance-none bg-white rounded border px-4 py-3">Cancelar exportación</button>}
                                            {referenceExportMessage && <p role="status" className="mt-3 break-words text-sm">{referenceExportMessage}</p>}
                                            {referenceExportJson && <>
                                                <div className="mt-3 flex gap-3">
                                                    <button type="button" onClick={() => void handleCopyReferenceJson()} className="appearance-none bg-white rounded border px-4 py-2">Copiar vista parcial</button>

                                                </div>
                                                <p className="mt-2 text-sm">Vista parcial limitada. Para el inventario completo, transfiere el archivo JSONL indicado al finalizar.</p>
                                                <textarea aria-label="Vista parcial de referencias locales V3" readOnly value={referenceExportJson} onFocus={event => event.currentTarget.select()} className="mt-3 h-64 w-full rounded border p-3 font-mono text-xs" />
                                            </>}
                                        </div>

                                        <div className="rounded-2xl border border-blue-200 bg-white p-5 shadow-sm">
                                            <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
                                                <div>
                                                    <h3 className="text-sm font-black uppercase tracking-widest text-slate-700">
                                                        Configuración recibida del ERP
                                                    </h3>
                                                    <p className="mt-1 text-sm font-semibold text-slate-500">
                                                        Estado local confirmado después del último CONFIG_PUSH_V2.
                                                    </p>
                                                </div>
                                                <button
                                                    onClick={handleRetryConfigPush}
                                                    disabled={isRetryingConfigPush}
                                                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-xs font-black uppercase tracking-widest text-white shadow-sm transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                                                >
                                                    <RotateCcw size={15} className={isRetryingConfigPush ? 'animate-spin' : ''} />
                                                    Reintentar sincronización de configuración
                                                </button>
                                            </div>
                                            <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                                                {[
                                                    ['Moneda base', configPushDiagnostics?.baseCurrency || 'N/D'],
                                                    ['Monedas habilitadas', configPushDiagnostics?.enabledCurrencies.join(', ') || 'N/D'],
                                                    ['Versión terminal_config', configPushDiagnostics?.configVersion || 'N/D'],
                                                    ['Última aplicación', configPushDiagnostics?.appliedAt
                                                        ? new Date(configPushDiagnostics.appliedAt).toLocaleString()
                                                        : 'N/D'],
                                                ].map(([label, value]) => (
                                                    <div key={label} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                                                        <div className="text-[10px] font-black uppercase tracking-widest text-slate-400">{label}</div>
                                                        <div className="mt-1 break-words text-sm font-black text-slate-800">{value}</div>
                                                    </div>
                                                ))}
                                            </div>
                                            <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
                                                <div className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                                                    Último hash CONFIG_PUSH_V2
                                                </div>
                                                <div className="mt-1 break-all font-mono text-xs font-bold text-slate-700">
                                                    {configPushDiagnostics?.versionHash || 'N/D'}
                                                </div>
                                            </div>
                                            {configPushRetryResult && (
                                                <div className={`mt-3 rounded-xl border px-4 py-3 text-sm font-bold ${
                                                    configPushRetryResult.type === 'success'
                                                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                                        : 'border-red-200 bg-red-50 text-red-800'
                                                }`}>
                                                    {configPushRetryResult.message}
                                                </div>
                                            )}
                                        </div>

                                        <div className="rounded-xl border border-amber-200 p-4">
                                            <h3 className="font-bold text-slate-900">Recuperación de datos</h3>
                                            <p className="mt-1 text-sm text-slate-600">Reinicia la sincronización y vuelve a descargar todos los datos del servidor. Los cambios locales pueden sobrescribirse.</p>
                                            <button type="button" onClick={handleForcePull} disabled={isSyncing}
                                                className="mt-3 inline-flex min-h-[44px] appearance-none items-center rounded-xl border border-amber-300 bg-white px-4 py-2 text-sm font-bold text-amber-900 disabled:opacity-50">
                                                <DownloadCloud size={16} className="mr-2" />
                                                {isMaster ? 'Restaurar respaldo del servidor' : 'Forzar descarga completa'}
                                            </button>
                                        </div>
                                    </div>
                                </details>
                                {isMaster && erpForwardStatus && (
                                    <div className={`rounded-2xl border p-4 shadow-sm ${erpForwardStatus.pending !== 0 || localBlockedCount > 0 || erpForwardStatus.lastError ? 'bg-amber-50 border-amber-200' : 'bg-emerald-50 border-emerald-200'}`}>
                                        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
                                            <div>
                                                <h3 className={`text-sm font-black uppercase tracking-widest ${erpForwardStatus.pending !== 0 || localBlockedCount > 0 || erpForwardStatus.lastError ? 'text-amber-800' : 'text-emerald-800'}`}>
                                                    Envíos al ERP
                                                </h3>
                                                <p className={`mt-1 text-sm font-bold ${erpForwardStatus.pending !== 0 || localBlockedCount > 0 || erpForwardStatus.lastError ? 'text-amber-700' : 'text-emerald-700'}`}>
                                                    {erpForwardStatus.pending > 0
                                                        ? `Pendientes de envío · ${erpForwardStatus.pending}`
                                                        : erpForwardStatus.pending === 0 ? 'Sin envíos pendientes' : 'Consultando cola…'}
                                                </p>
                                                {erpForwardStatus.lastError && (
                                                    <p className="mt-2 max-w-3xl break-words text-xs font-mono text-red-700" title={erpForwardStatus.lastError}>
                                                        Último error registrado · {erpForwardStatus.lastError}
                                                    </p>
                                                )}
                                            </div>
                                            <button
                                                onClick={handleRetryErpForward}
                                                disabled={isRetryingErpForward}
                                                className="inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2 text-xs font-black uppercase tracking-widest text-white shadow-sm transition-all hover:bg-slate-800 disabled:opacity-50"
                                            >
                                                <RotateCcw size={14} className={isRetryingErpForward ? 'animate-spin' : ''} />
                                                Reintentar ERP
                                            </button>
                                        </div>
                                    </div>
                                )}

                                {localBlockedCount > 0 && (
                                    <button
                                        onClick={() => {
                                            setSearchTerm('');
                                            setTerminalFilter('ALL');
                                            setStatusFilter('ERROR');
                                            setCurrentPage(1);
                                            document.querySelector('.audit-table-container')?.scrollTo({ top: 0 });
                                        }}
                                        className="w-full rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-left text-sm font-bold text-red-700 hover:bg-red-100"
                                    >
                                        {localBlockedCount} documento(s) bloqueado(s) o con error · Revisar
                                    </button>
                                )}

                                <div className="flex flex-wrap items-center justify-between">
                                    <div className="mr-3 flex items-center">
                                        <h2 className="text-lg font-black tracking-tight">Documentos</h2>
                                        {!isLoadingAudit && !auditLoadError && (
                                            <span className="ml-2 rounded-full bg-violet-50 px-2 py-1 text-xs font-bold text-violet-800" aria-label="Resultados del filtro">{auditTotal}</span>
                                        )}
                                    </div>
                                    <div role="group" aria-label="Filtrar documentos por estado" className="my-1 grid grid-cols-3 gap-1 rounded-xl border border-slate-200 bg-white p-1">
                                        {([
                                            { id: 'ALL', label: 'Todos' },
                                            { id: 'PENDING', label: 'Pendientes' },
                                            { id: 'ERROR', label: 'Errores' },
                                        ] as const).map(filter => (
                                            <button key={filter.id} type="button" aria-pressed={statusFilter === filter.id}
                                                onClick={() => setStatusFilter(filter.id)}
                                                className={`h-10 appearance-none rounded-lg px-2 text-xs font-bold sm:px-4 sm:text-sm ${statusFilter === filter.id
                                                    ? 'bg-violet-700 text-white'
                                                    : 'bg-white text-slate-600 hover:bg-violet-50'}`}>
                                                {filter.label}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                                <div className="grid grid-cols-[minmax(0,1fr)_44px] gap-2 sm:grid-cols-[minmax(0,1fr)_200px_44px]">
                                    <div className="relative col-span-2 sm:col-span-1">
                                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={18} />
                                        <input type="text" aria-label="Buscar por ID o NCF" placeholder="Buscar por ID o NCF…"
                                            value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)}
                                            className="h-11 w-full rounded-xl border border-slate-200 bg-white pl-10 pr-4 text-sm focus:ring-2 focus:ring-violet-500" />
                                    </div>
                                    <select aria-label="Filtrar por terminal" value={terminalFilter}
                                        onChange={(e) => setTerminalFilter(e.target.value)}
                                        className="h-11 min-w-0 rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-700">
                                        <option value="ALL">Todas las terminales</option>
                                        {connectedTerminals.map(t => (
                                            <option key={t.terminalId} value={t.terminalId}>{t.terminalId}</option>
                                        ))}
                                    </select>
                                    <button type="button" onClick={handleRefreshAudit} aria-label="Actualizar lista de documentos" title="Actualizar lista de documentos"
                                        className="flex h-11 appearance-none items-center justify-center rounded-xl border border-slate-200 bg-white text-violet-700 hover:bg-violet-50">
                                        <RotateCcw size={18} className={isRefreshingAudit ? 'animate-spin' : ''} />
                                    </button>
                                </div>

                                {auditLoadError && (
                                    <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-bold text-red-700">
                                        {auditLoadError}
                                    </p>
                                )}

                                {/* Audit Table */}
                                <div className="audit-table-container overflow-auto rounded-2xl border border-gray-100 bg-white shadow-sm max-h-[600px]">
                                    <table className="w-full min-w-[720px] border-collapse">
                                        <thead className="bg-slate-50 border-b border-slate-200">
                                            <tr>
                                                <th className="text-left py-4 px-6 text-xs font-bold text-gray-400 uppercase">Documento</th>
                                                <th className="text-center py-4 px-6 text-xs font-bold text-gray-400 uppercase">Terminal</th>
                                                <th className="text-center py-4 px-6 text-xs font-bold text-gray-400 uppercase">Tipo</th>
                                                <th className="text-center py-4 px-6 text-xs font-bold text-gray-400 uppercase">Fecha Local</th>
                                                <th className="text-center py-4 px-6 text-xs font-bold text-gray-400 uppercase">Estado</th>
                                                <th className="sticky right-0 z-10 bg-gray-50 text-right py-4 px-3 text-xs font-bold text-gray-400 uppercase">Acciones</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-gray-50">
                                            {paginatedData.map((item, idx) => {
                                                const rowKey = item.key || item.raw.id || `${item.collection}-${idx}`;
                                                const isRetryingThisDocument = retryingDocumentKey === rowKey;
                                                const rowRetryFeedback = retryFeedback?.key === rowKey ? retryFeedback : null;
                                                const isCatalogDocument = item.collection === 'catalogEdits';
                                                const isCatalogConflict = isCatalogDocument
                                                    && ['CONFLICT', 'REJECTED'].includes(String(item.raw?.status || '').toUpperCase())
                                                    && !item.raw?.resolution;
                                                const isDiscardableCatalogFailure = isCatalogDocument
                                                    && String(item.raw?.status || '').toUpperCase() === 'PENDING'
                                                    && Boolean(item.error);

                                                return (
                                                <tr key={rowKey} className="hover:bg-gray-50/50 transition-colors">
                                                    <td className="py-4 px-6">
                                                        <div className="min-w-[110px] max-w-[240px] break-all font-bold text-gray-700 font-mono text-sm">{item.id}</div>
                                                        <div className="mt-1 text-xs font-semibold text-slate-500">
                                                            {collectionLabels[item.collection] || item.collection}
                                                        </div>
                                                        <div className={`mt-1 text-xs font-bold sm:hidden ${item.status === 'SYNCED' ? 'text-emerald-700' : item.status === 'ERROR' ? 'text-red-700' : 'text-amber-800'}`}>
                                                            {item.status === 'SYNCED' ? 'Sincronizado' : item.status === 'ERROR' ? 'Error' : 'Pendiente'}
                                                        </div>
                                                        {item.movementCount > 1 && (
                                                            <div className="text-[10px] text-slate-400 font-bold mt-0.5">
                                                                {item.movementCount} movimientos agrupados
                                                            </div>
                                                        )}
                                                        {item.raw?.ncf && (
                                                            <div className="text-[10px] text-blue-600 font-bold mt-0.5">{item.raw.ncf}</div>
                                                        )}
                                                        {item.error && (
                                                            <div className="mt-1 max-w-[360px] break-words text-[10px] font-semibold text-red-600">
                                                                {item.error}
                                                            </div>
                                                        )}
                                                    </td>
                                                    <td className="py-4 px-6 text-center">
                                                        <div className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-gray-100 text-gray-600 font-bold text-xs">
                                                            <Monitor className="mr-1" size={12} /> {item.terminalLabel || item.terminalId}
                                                        </div>
                                                    </td>
                                                    <td className="py-4 px-6 text-center">
                                                        <span className={`text-[10px] font-black px-2 py-0.5 rounded-full ${item.type === 'VENTA' ? 'bg-emerald-100 text-emerald-700' :
                                                            item.type === 'RESERVA' ? 'bg-amber-100 text-amber-700' :
                                                                item.type === 'INVENTARIO' ? 'bg-blue-100 text-blue-700' :
                                                                    'bg-purple-100 text-purple-700'
                                                            }`}>
                                                            {item.type}
                                                        </span>
                                                    </td>
                                                    <td className="py-4 px-6 text-center">
                                                        <div className="text-xs text-gray-600 font-medium">
                                                            {new Date(item.date).toLocaleDateString()}
                                                        </div>
                                                        <div className="text-[10px] text-gray-400">
                                                            {new Date(item.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                                                        </div>
                                                    </td>
                                                    <td className="py-4 px-6 text-center">
                                                        <div className="flex items-center justify-center gap-2">
                                                            {item.status === 'SYNCED' ? (
                                                                <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-emerald-100 text-emerald-700 text-[10px] font-black uppercase">
                                                                    <CheckCircle2 className="mr-1" size={12} /> Sincronizado
                                                                </span>
                                                            ) : item.status === 'ERROR' ? (
                                                                <span
                                                                    className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-red-100 text-red-700 text-[10px] font-black uppercase cursor-help"
                                                                    title={item.error || 'Error desconocido'}
                                                                >
                                                                    <AlertCircle className="mr-1" size={12} /> Error
                                                                </span>
                                                            ) : (
                                                                <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-amber-50 text-amber-800 text-[10px] font-black uppercase">
                                                                    <Clock className="mr-1" size={12} /> Pendiente
                                                                </span>
                                                            )}
                                                        </div>
                                                    </td>
                                                    <td className="sticky right-0 bg-white py-4 px-3 text-right border-l border-gray-100">
                                                        <div className="flex flex-col items-stretch justify-end space-y-2 lg:flex-row lg:space-x-2 lg:space-y-0">
                                                            <button
                                                                onClick={() => setSelectedJson(item.raw)}
                                                                className="inline-flex items-center justify-center rounded-lg border border-blue-700 bg-blue-600 px-3 py-2 text-[10px] font-black uppercase tracking-wider text-white shadow-sm transition-all hover:bg-blue-700"
                                                                title="Ver JSON"
                                                            >
                                                                <Code className="mr-1.5" size={14} /> JSON
                                                            </button>
                                                            {item.status !== 'SYNCED' && (!isCatalogDocument || (!isCatalogConflict && canRetryCatalogConflicts)) && (
                                                                <button
                                                                    onClick={() => handleRetryDocument(item)}
                                                                    disabled={retryingDocumentKey !== null}
                                                                    className={`inline-flex items-center justify-center rounded-lg border px-3 py-2 text-[10px] font-black uppercase tracking-wider shadow-sm transition-all ${
                                                                        isRetryingThisDocument
                                                                            ? 'border-slate-300 bg-slate-200 text-slate-500'
                                                                            : item.status === 'ERROR'
                                                                            ? 'border-red-700 bg-red-600 text-white hover:bg-red-700'
                                                                            : 'border-amber-600 bg-amber-500 text-white hover:bg-amber-600'
                                                                    }`}
                                                                    title="Reintentar envío"
                                                                >
                                                                    <RotateCcw size={14} className={isRetryingThisDocument ? 'mr-1.5 animate-spin' : 'mr-1.5'} />
                                                                    {isRetryingThisDocument ? 'Enviando...' : 'Reenviar'}
                                                                </button>
                                                            )}
                                                            {isCatalogConflict && canRetryCatalogConflicts && (
                                                                <button onClick={() => void handleCatalogConflictAction(item, 'RETRY')} disabled={retryingDocumentKey !== null}
                                                                    className="inline-flex items-center justify-center rounded-lg border border-amber-600 bg-amber-500 px-3 py-2 text-[10px] font-black uppercase tracking-wider text-white hover:bg-amber-600 disabled:opacity-50">
                                                                    Reintentar
                                                                </button>
                                                            )}
                                                            {(isCatalogConflict || isDiscardableCatalogFailure) && canDiscardCatalogConflicts && (
                                                                <button onClick={() => void handleCatalogConflictAction(item, 'DISCARD')} disabled={retryingDocumentKey !== null}
                                                                    className="inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white px-3 py-2 text-[10px] font-black uppercase tracking-wider text-slate-700 hover:bg-slate-100 disabled:opacity-50">
                                                                    Descartar
                                                                </button>
                                                            )}
                                                            {isCatalogConflict && canAcceptErpCatalogConflicts && (
                                                                <button onClick={() => void handleCatalogConflictAction(item, 'ACCEPT_ERP')} disabled={retryingDocumentKey !== null}
                                                                    className="inline-flex items-center justify-center rounded-lg border border-blue-700 bg-blue-600 px-3 py-2 text-[10px] font-black uppercase tracking-wider text-white hover:bg-blue-700 disabled:opacity-50">
                                                                    Aceptar ERP
                                                                </button>
                                                            )}
                                                            {isCatalogConflict && canForceCatalogConflicts && (
                                                                <button onClick={() => void handleCatalogConflictAction(item, 'FORCE')} disabled={retryingDocumentKey !== null || item.raw?.conflictCurrent === undefined}
                                                                    className="inline-flex items-center justify-center rounded-lg border border-red-800 bg-red-700 px-3 py-2 text-[10px] font-black uppercase tracking-wider text-white hover:bg-red-800 disabled:opacity-40"
                                                                    title={item.raw?.conflictCurrent === undefined ? 'Refresca el conflicto para obtener el valor vigente del ERP.' : 'Forzar el valor local'}>
                                                                    Forzar
                                                                </button>
                                                            )}
                                                        </div>
                                                        {rowRetryFeedback && (
                                                            <div
                                                                className={`mt-2 text-[10px] font-bold ${
                                                                    rowRetryFeedback.type === 'success'
                                                                        ? 'text-emerald-600'
                                                                        : rowRetryFeedback.type === 'error'
                                                                            ? 'text-red-600'
                                                                            : 'text-amber-600'
                                                                }`}
                                                            >
                                                                {rowRetryFeedback.message}
                                                            </div>
                                                        )}
                                                    </td>
                                                </tr>
                                                );
                                            })}
                                            {filteredAuditData.length === 0 && (
                                                <tr>
                                                    <td colSpan={6} className="py-12 text-center text-gray-400 italic">
                                                        {isLoadingAudit ? 'Cargando documentos locales...' : auditLoadError ? 'Lista de documentos no disponible.' : 'No se encontraron documentos procesados.'}
                                                    </td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>

                                {/* Pagination Controls */}
                                {filteredAuditData.length > 0 && (
                                    <div className="flex flex-col md:flex-row items-center justify-between gap-4 py-2 px-2 animate-in fade-in slide-in-from-bottom-2 duration-500">
                                        {/* Records Summary */}
                                        <div className="text-sm font-medium text-gray-400">
                                            Mostrando <span className="text-gray-700 font-bold">{filteredAuditData.length > 0 ? startIndex + 1 : 0}</span> - <span className="text-gray-700 font-bold">{endIndex}</span> de <span className="text-gray-700 font-bold">{auditTotal}</span> documentos
                                        </div>

                                        {/* Navigation and Density */}
                                        <div className="flex items-center gap-6">
                                            {/* Density Selector */}
                                            <div className="flex items-center gap-2">
                                                <span className="text-xs font-black text-gray-400 uppercase tracking-widest">Filas:</span>
                                                <div className="flex rounded-xl border border-slate-200 bg-white p-1">
                                                    {[10, 25, 50].map(val => (
                                                        <button
                                                            key={val}
                                                            onClick={() => setRowsPerPage(val)}
                                                            className={`px-3 py-1 rounded-lg text-xs font-black transition-all ${rowsPerPage === val
                                                                ? 'bg-violet-700 text-white'
                                                                : 'bg-white text-gray-500 hover:text-gray-700'}`}
                                                        >
                                                            {val}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>

                                            {/* Navigation Buttons */}
                                            <div className="flex items-center gap-3">
                                                <button
                                                    disabled={currentPage === 1}
                                                    onClick={() => {
                                                        setCurrentPage(prev => Math.max(1, prev - 1));
                                                        document.querySelector('.audit-table-container')?.scrollTo({ top: 0, behavior: 'smooth' });
                                                    }}
                                                    className="p-2 bg-white border border-gray-200 rounded-xl text-gray-600 hover:bg-gray-50 hover:text-blue-600 disabled:opacity-30 disabled:hover:bg-white disabled:hover:text-gray-600 transition-all font-bold group"
                                                >
                                                    <ArrowRight size={18} className="rotate-180 group-active:-translate-x-1 transition-transform" />
                                                </button>

                                                <div className="px-3 py-2 text-xs font-bold text-slate-600">
                                                    Página <span className="text-blue-600 font-bold">{currentPage}</span> de <span className="text-gray-800 font-bold">{totalPages || 1}</span>
                                                </div>

                                                <button
                                                    disabled={currentPage >= totalPages}
                                                    onClick={() => {
                                                        setCurrentPage(prev => Math.min(totalPages, prev + 1));
                                                        document.querySelector('.audit-table-container')?.scrollTo({ top: 0, behavior: 'smooth' });
                                                    }}
                                                    className="p-2 bg-white border border-gray-200 rounded-xl text-gray-600 hover:bg-gray-50 hover:text-blue-600 disabled:opacity-30 disabled:hover:bg-white disabled:hover:text-gray-600 transition-all font-bold group"
                                                >
                                                    <ArrowRight size={18} className="group-active:translate-x-1 transition-transform" />
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

                        {activeTab === 'TERMINALS' && isMaster && (
                            <div className="space-y-8 animate-in slide-in-from-bottom-4 duration-300">
                                {/* Connected Terminals (Master Only) */}
                                <div className="mt-8 space-y-8">
                                    {/* Operational Stats Section */}
                                    <div>
                                        <h3 className="text-xl font-bold text-gray-800 mb-4 flex items-center gap-2">
                                            <Database size={24} className="text-blue-600" /> Documentos Recibidos por Terminal
                                        </h3>
                                        <div className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
                                            <table className="w-full">
                                                <thead className="bg-blue-50 border-b border-blue-100">
                                                    <tr>
                                                        <th className="text-left py-4 px-6 text-xs font-bold text-blue-800 uppercase">Terminal</th>
                                                        <th className="text-center py-4 px-6 text-xs font-bold text-blue-800 uppercase">Ventas (Txns)</th>
                                                        <th className="text-center py-4 px-6 text-xs font-bold text-blue-800 uppercase">Mov. Inventario</th>
                                                        <th className="text-center py-4 px-6 text-xs font-bold text-blue-800 uppercase">Cierres (Z)</th>
                                                        <th className="text-center py-4 px-6 text-xs font-bold text-blue-800 uppercase">Pendientes</th>
                                                        <th className="text-center py-4 px-6 text-xs font-bold text-blue-800 uppercase">Errores</th>
                                                        <th className="text-right py-4 px-6 text-xs font-bold text-blue-800 uppercase">Última Actividad</th>
                                                    </tr>
                                                </thead>
                                                <tbody className="divide-y divide-gray-50">
                                                    {connectedTerminals.length === 0 ? (
                                                        <tr>
                                                            <td colSpan={7} className="py-8 text-center text-gray-400 italic">
                                                                No hay datos operativos recibidos aún.
                                                            </td>
                                                        </tr>
                                                    ) : (
                                                        connectedTerminals.map((t) => (
                                                            <tr key={t.terminalId} className="hover:bg-gray-50/50 transition-colors">
                                                                <td className="py-4 px-6">
                                                                    <div className="font-bold text-gray-700 flex items-center gap-2">
                                                                        <Monitor size={16} className="text-gray-400" />
                                                                        {t.terminalId}
                                                                    </div>
                                                                </td>
                                                                <td className="py-4 px-6 text-center">
                                                                    <span className="px-3 py-1 rounded-full bg-emerald-100 text-emerald-700 font-bold text-sm">
                                                                        {t.transactions || 0}
                                                                    </span>
                                                                </td>
                                                                <td className="py-4 px-6 text-center">
                                                                    <span className="px-3 py-1 rounded-full bg-blue-100 text-blue-700 font-bold text-sm">
                                                                        {t.movements || 0}
                                                                    </span>
                                                                </td>
                                                                <td className="py-4 px-6 text-center">
                                                                    <span className="px-3 py-1 rounded-full bg-purple-100 text-purple-700 font-bold text-sm">
                                                                        {t.zReports || 0}
                                                                    </span>
                                                                </td>
                                                                <td className="py-4 px-6 text-center">
                                                                    <span className={`px-3 py-1 rounded-full font-bold text-sm ${t.pending > 0 ? 'bg-yellow-100 text-yellow-700' : 'bg-gray-100 text-gray-400'}`}>
                                                                        {t.pending || 0}
                                                                    </span>
                                                                </td>
                                                                <td className="py-4 px-6 text-center">
                                                                    <span className={`px-3 py-1 rounded-full font-bold text-sm ${t.errors > 0 ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-400'}`}>
                                                                        {t.errors || 0}
                                                                    </span>
                                                                </td>
                                                                <td className="py-4 px-6 text-right">
                                                                    <div className="text-sm font-medium text-gray-700">
                                                                        {t.lastActivity ? new Date(t.lastActivity).toLocaleString() : 'Nunca'}
                                                                    </div>
                                                                </td>
                                                            </tr>
                                                        ))
                                                    )}
                                                </tbody>
                                            </table>
                                        </div>
                                    </div>

                                    {/* Connection Status Section */}
                                    <div>
                                        <h3 className="text-xl font-bold text-gray-800 mb-4 flex items-center gap-2">
                                            <Monitor size={24} className="text-purple-600" /> Estado de Conexión de Terminales
                                        </h3>
                                        <div className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
                                            <table className="w-full">
                                                <thead className="bg-purple-50 border-b border-purple-100">
                                                    <tr>
                                                        <th className="text-left py-4 px-6 text-xs font-bold text-purple-800 uppercase">Terminal ID</th>
                                                        <th className="text-left py-4 px-6 text-xs font-bold text-purple-800 uppercase">Dirección IP</th>
                                                        <th className="text-center py-4 px-6 text-xs font-bold text-purple-800 uppercase">Última Conexión</th>
                                                        <th className="text-right py-4 px-6 text-xs font-bold text-purple-800 uppercase">Estado</th>
                                                    </tr>
                                                </thead>
                                                <tbody className="divide-y divide-gray-50">
                                                    {connectedTerminals.map((t) => (
                                                        <tr key={t.terminalId} className="hover:bg-gray-50/50 transition-colors">
                                                            <td className="py-4 px-6">
                                                                <div className="font-bold text-gray-700 flex items-center gap-2">
                                                                    <Laptop size={16} className="text-gray-400" />
                                                                    {t.terminalId}
                                                                </div>
                                                            </td>
                                                            <td className="py-4 px-6 font-mono text-sm text-gray-600">
                                                                {t.ip}
                                                            </td>
                                                            <td className="py-4 px-6 text-center">
                                                                <div className="flex flex-col items-center">
                                                                    <span className="text-sm font-medium text-gray-700">
                                                                        {new Date(t.lastSeen).toLocaleTimeString()}
                                                                    </span>
                                                                    <span className="text-xs text-gray-400">
                                                                        Hace {Math.floor((Date.now() - new Date(t.lastSeen).getTime()) / 60000)} min
                                                                    </span>
                                                                </div>
                                                            </td>
                                                            <td className="py-4 px-6 text-right">
                                                                <div className="flex justify-end">
                                                                    <span className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold ${t.status === 'MASTER'
                                                                        ? 'bg-purple-100 text-purple-700'
                                                                        : t.status === 'ONLINE'
                                                                            ? 'bg-emerald-100 text-emerald-700'
                                                                            : 'bg-gray-100 text-gray-500'
                                                                        }`}>
                                                                        {t.status === 'MASTER' ? (
                                                                            <><Server size={14} /> Local (Master)</>
                                                                        ) : t.status === 'ONLINE' ? (
                                                                            <><Wifi size={14} /> En Línea</>
                                                                        ) : (
                                                                            <><WifiOff size={14} /> Desconectado</>
                                                                        )}
                                                                    </span>
                                                                </div>
                                                            </td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        )}

                        {activeTab === 'HELP' && (
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 animate-in slide-in-from-bottom-4 duration-300">
                                {/* Help Section */}
                                <div className="bg-blue-50 rounded-2xl p-6 border border-blue-100">
                                    <h3 className="font-bold text-blue-800 mb-2 flex items-center gap-2">
                                        <ShieldCheck className="mr-2" size={18} /> Cómo sincronizar
                                    </h3>
                                    <p className="text-sm text-blue-600 leading-relaxed">
                                        Abre el monitor y revisa los documentos pendientes. Pulsa <strong>Sincronizar</strong> una vez.
                                        Espera el resultado antes de volver a intentarlo.
                                    </p>
                                </div>
                                <div className="bg-orange-50 rounded-2xl p-6 border border-orange-100">
                                    <h3 className="font-bold text-orange-800 mb-2 flex items-center gap-2">
                                        <AlertCircle className="mr-2" size={18} /> Si hay errores
                                    </h3>
                                    <p className="text-sm text-orange-600 leading-relaxed">
                                        Comprueba la conexión. Si usas una red local, verifica que las cajas estén en la misma red.
                                        Si el error persiste, localiza el documento en <strong>Errores</strong> y comunica su identificador a soporte.
                                    </p>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            </div>

            {/* JSON Modal */}
            {selectedJson && (
                <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[100] flex items-center justify-center p-6 animate-in fade-in duration-200">
                    <div className="bg-white rounded-3xl w-full max-w-2xl shadow-2xl overflow-hidden animate-in zoom-in-95 duration-200">
                        <div className="px-8 py-6 border-b flex justify-between items-center bg-gray-50">
                            <div>
                                <h3 className="text-xl font-black text-gray-800">Detalles del Documento</h3>
                                <p className="text-xs text-gray-500 mt-1">JSON editable para seleccionar, copiar y enviar: {selectedJson.displayId || selectedJson.id || selectedJson.code}</p>
                            </div>
                            <div className="flex items-center gap-2">
                                <button
                                    onClick={handleCopySelectedJson}
                                    className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-black uppercase tracking-wider transition-all ${
                                        jsonCopyStatus === 'COPIED'
                                            ? 'bg-emerald-100 text-emerald-700'
                                            : jsonCopyStatus === 'ERROR'
                                                ? 'bg-red-100 text-red-700'
                                                : 'bg-blue-600 text-white hover:bg-blue-700'
                                    }`}
                                >
                                    {jsonCopyStatus === 'COPIED' ? <Check size={16} /> : <Copy size={16} />}
                                    {jsonCopyStatus === 'COPIED' ? 'Copiado' : jsonCopyStatus === 'ERROR' ? 'No copió' : 'Copiar JSON'}
                                </button>
                                <button onClick={() => setSelectedJson(null)} className="p-2 hover:bg-gray-200 rounded-full transition-colors text-gray-400"><X /></button>
                            </div>
                        </div>
                        <div className="p-8">
                            <textarea
                                key={selectedJson.displayId || selectedJson.id || selectedJson.code || selectedJsonText.length}
                                defaultValue={selectedJsonText}
                                spellCheck={false}
                                onFocus={(event) => event.currentTarget.select()}
                                className="h-[500px] w-full resize-none rounded-2xl border border-slate-800 bg-slate-950 p-6 font-mono text-sm leading-relaxed text-emerald-300 outline-none ring-0 selection:bg-emerald-200 selection:text-slate-950"
                                style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
                            />
                            <div className="mt-8">
                                <button
                                    onClick={() => setSelectedJson(null)}
                                    className="w-full py-4 bg-slate-900 text-white font-black rounded-2xl active:scale-95 transition-all shadow-lg shadow-slate-200"
                                >
                                    Cerrar Vista Técnica
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default SyncSettings;
