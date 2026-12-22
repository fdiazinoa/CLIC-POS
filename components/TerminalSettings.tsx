
import React, { useState, useMemo, useEffect } from 'react';
import './handheldPOS.css';
import { Capacitor } from '@capacitor/core';
import {
   Database, Clock, WifiOff, X, Save, Image as ImageIcon,
   Receipt, Monitor, Plus, Trash2, Smartphone, CheckCircle2,
   ChevronRight, ChevronLeft, Settings as SettingsIcon, AlertCircle,
   LayoutGrid, ShieldCheck, Zap, Lock, ShieldAlert,
   ArrowRight, Users, FileText, Hash, Type, RotateCcw, Tag,
   DollarSign, Check, Percent, Calculator, Coins, Box, ArrowRightLeft,
   Link2Off, MonitorOff, Cloud, RefreshCw, Activity, Wifi, Server, AlertTriangle,
   Circle, CheckCircle, ChevronDown, Landmark, Link, Shield, Globe, HardDrive,
   Building2, Printer, Settings2, Info, Unlink, BarChart3, ShieldQuestion,
   ToggleLeft, ToggleRight, Radio, Power, Scale, Tv, Mail, ShoppingBag, Truck,
   Package, Layers, Crown, ListOrdered, Link2, Sparkles, Palette, MousePointer2, Banknote, ListChecks,
   Sun, ScanBarcode, Layout, Minus, ArrowDownCircle, ArrowUpCircle, Wallet, UserCheck, User, CreditCard, Fingerprint, UserCircle
} from 'lucide-react';
import { BusinessConfig, TerminalConfig, DocumentSeries, Tariff, TaxDefinition, Warehouse, NCFType, NCFConfig, Transaction, ScaleDevice, Product, DeviceRole, AuthLevel, Room, User as PosUser, CloseReportSection, DeviceFormFactor, DeviceOrientation } from '../types';
import { DEFAULT_DOCUMENT_SERIES, DEFAULT_TERMINAL_CONFIG } from '../constants';
import { db } from '../utils/db';
import { syncManager } from '../services/sync/SyncManager';
import { getDefaultRoleConfig, getRoleDisplayInfo, getAllModules } from '../utils/deviceRoleHelpers';
import AccessibilityToggle from './AccessibilityToggle';
import SettingsOperational from './SettingsOperational';
import { mergeDocumentSeriesCollection } from '../utils/documentSeriesIdentity';
import { isPartialXReportAllowed } from '../utils/seriesValidation';
import { Z_SALES_REPORTS } from '../utils/zSalesReports';
import { CLOSE_REPORT_SECTION_OPTIONS, type CloseReportType } from '../utils/closeReportOptions';
import { resolveDeviceProfile } from '../utils/deviceProfile';
import ServiceTaxPolicyEditor from './ServiceTaxPolicyEditor';
import { clicAlert } from '../services/dialog/ClicDialogService';
import { canVerifyFiscalKeyChainQa, verifyFiscalKeyChainQa } from '../services/fiscal/FiscalSigningKeyChainQa';

interface TerminalSettingsProps {
   config: BusinessConfig;
   onUpdateConfig: (newConfig: BusinessConfig) => void;
   onClose: () => void;
   warehouses?: Warehouse[];
   products?: Product[];
   canManageTerminal?: boolean;
   currentDeviceId?: string;
   users?: PosUser[];
}

type ConfiguredTerminal = BusinessConfig['terminals'][number];

const resolveTerminalDisplayName = (terminal: ConfiguredTerminal) => (
   String(
      terminal.config?.terminalName
      || (terminal as any)?.name
      || terminal.config?.erpBinding?.terminalName
      || terminal.config?.stationNumber
      || terminal.config?.erpTerminalId
      || terminal.id
      || 'Terminal'
   ).trim()
);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{12}$/i;
const looksLikeUuid = (value?: string | null): boolean => UUID_PATTERN.test(String(value || '').trim());
const resolveTerminalErpIdentity = (terminal?: ConfiguredTerminal | null): string => (
   String(
      terminal?.config?.erpTerminalId
      || terminal?.config?.erpBinding?.terminalId
      || (looksLikeUuid(terminal?.id) ? terminal?.id : '')
      || ''
   ).trim()
);

const normalizeTerminalAlias = (value?: string | null): string =>
   String(value || '').trim().toLowerCase();

const resolveTerminalDedupeKey = (terminal: ConfiguredTerminal): string => {
   const erpIdentity = resolveTerminalErpIdentity(terminal);
   if (looksLikeUuid(erpIdentity)) return `erp:${erpIdentity.toLowerCase()}`;
   const displayName = normalizeTerminalAlias(resolveTerminalDisplayName(terminal));
   if (displayName) return `alias:${displayName}`;
   return `id:${normalizeTerminalAlias(terminal.id)}`;
};

const terminalCompletenessScore = (terminal: ConfiguredTerminal): number => {
   let score = 0;
   if (looksLikeUuid(resolveTerminalErpIdentity(terminal))) score += 1000;
   if (terminal.config?.erpSnapshot) score += 300;
   if (terminal.config?.erpBinding) score += 250;
   if (terminal.config?.erpTerminalId) score += 200;
   if (Array.isArray(terminal.config?.documentSeries) && terminal.config.documentSeries.length > 0) score += 60;
   if (terminal.config?.documentAssignments && Object.keys(terminal.config.documentAssignments).length > 0) score += 45;
   if (terminal.config?.inventoryScope) score += 40;
   if (terminal.config?.pricing) score += 35;
   if (terminal.config?.fiscal) score += 30;
   if (terminal.config?.currentDeviceId) score += 15;
   return score;
};

const mergeTerminalRecords = (base: ConfiguredTerminal, incoming: ConfiguredTerminal): ConfiguredTerminal => {
   const winner = terminalCompletenessScore(incoming) > terminalCompletenessScore(base) ? incoming : base;
   const fallback = winner === incoming ? base : incoming;
   return {
      ...fallback,
      ...winner,
      id: winner.id || fallback.id,
      config: {
         ...DEFAULT_TERMINAL_CONFIG,
         ...(fallback.config || {}),
         ...(winner.config || {}),
         erpTerminalId: resolveTerminalErpIdentity(winner) || resolveTerminalErpIdentity(fallback) || winner.config?.erpTerminalId || fallback.config?.erpTerminalId,
         terminalName: winner.config?.terminalName || fallback.config?.terminalName || resolveTerminalDisplayName(winner) || resolveTerminalDisplayName(fallback),
         currentDeviceId: winner.config?.currentDeviceId || fallback.config?.currentDeviceId,
         deviceBindingToken: winner.config?.deviceBindingToken || fallback.config?.deviceBindingToken || DEFAULT_TERMINAL_CONFIG.deviceBindingToken,
         erpBinding: winner.config?.erpBinding || fallback.config?.erpBinding,
         erpSnapshot: winner.config?.erpSnapshot || fallback.config?.erpSnapshot,
      },
   };
};

const dedupeConfiguredTerminals = (items: ConfiguredTerminal[]): ConfiguredTerminal[] => {
   const byKey = new Map<string, ConfiguredTerminal>();
   const aliasToErpKey = new Map<string, string>();

   for (const terminal of items || []) {
      const erpIdentity = resolveTerminalErpIdentity(terminal);
      const alias = normalizeTerminalAlias(resolveTerminalDisplayName(terminal));
      const key = looksLikeUuid(erpIdentity)
         ? `erp:${erpIdentity.toLowerCase()}`
         : (aliasToErpKey.get(alias) || resolveTerminalDedupeKey(terminal));

      if (looksLikeUuid(erpIdentity) && alias) {
         aliasToErpKey.set(alias, key);
         const aliasKey = `alias:${alias}`;
         const aliasExisting = byKey.get(aliasKey);
         if (aliasExisting) {
            byKey.delete(aliasKey);
            byKey.set(key, mergeTerminalRecords(aliasExisting, terminal));
            continue;
         }
      }

      const existing = byKey.get(key);
      byKey.set(key, existing ? mergeTerminalRecords(existing, terminal) : terminal);
   }

   return Array.from(byKey.values());
};

const PRINTER_ROLES = [
   { id: 'TICKET', label: 'Ticket de Venta', icon: Receipt },
   { id: 'LABEL', label: 'Etiquetas', icon: Tag },
   { id: 'KITCHEN', label: 'Cocina', icon: ShoppingBag },
   { id: 'LOGISTICS', label: 'Logística', icon: Truck },
];

const DOCUMENT_ROLES = [
   { id: 'TICKET', label: 'Ticket de Venta (POS)', description: 'Secuencia principal para cobros estándar.', icon: Receipt, category: 'Ventas' },
   { id: 'REFUND', label: 'Notas de Crédito (Devoluciones)', description: 'Documento legal para abonos y retornos.', icon: RotateCcw, category: 'Ventas' },
   { id: 'VOID', label: 'Anulación', description: 'Anulación de transacciones', icon: X, category: 'Ventas' },
   { id: 'TRANSFER', label: 'Notas de Traspaso', description: 'Comprobantes de movimiento entre almacenes.', icon: ArrowRightLeft, category: 'Inventario' },
   { id: 'ADJUSTMENT_IN', label: 'Ajuste Positivo', description: 'Incremento de inventario', icon: Plus, category: 'Inventario' },
   { id: 'ADJUSTMENT_OUT', label: 'Ajuste Negativo', description: 'Reducción de inventario', icon: Minus, category: 'Inventario' },
   { id: 'PURCHASE', label: 'Compra a Proveedor', description: 'Entrada de mercancía', icon: ShoppingBag, category: 'Inventario' },
   { id: 'PRODUCTION', label: 'Producción/Ensamblaje', description: 'Productos manufacturados', icon: Box, category: 'Inventario' },
   { id: 'CASH_IN', label: 'Entrada de Efectivo', description: 'Ingreso de dinero a caja', icon: ArrowDownCircle, category: 'Efectivo' },
   { id: 'CASH_OUT', label: 'Salida de Efectivo', description: 'Egreso de dinero de caja', icon: ArrowUpCircle, category: 'Efectivo' },
   { id: 'CASH_DEPOSIT', label: 'Depósito Bancario', description: 'Depósito en banco', icon: Landmark, category: 'Efectivo' },
   { id: 'CASH_WITHDRAWAL', label: 'Retiro de Caja', description: 'Retiro para gastos', icon: Wallet, category: 'Efectivo' },
   { id: 'Z_REPORT', label: 'Cierre de Caja (Z)', description: 'Cierre fiscal diario', icon: Lock, category: 'Cierres' },
   { id: 'X_REPORT', label: 'Corte Parcial (X)', description: 'Reporte intermedio', icon: FileText, category: 'Cierres' },
   { id: 'RECEIVABLE', label: 'Cuenta por Cobrar', description: 'Venta a crédito', icon: UserCheck, category: 'Cuentas' },
   { id: 'PAYABLE', label: 'Cuenta por Pagar', description: 'Compra a crédito', icon: User, category: 'Cuentas' },
   { id: 'PAYMENT_IN', label: 'Cobro Recibido', description: 'Pago de cliente', icon: DollarSign, category: 'Cuentas' },
   { id: 'PAYMENT_OUT', label: 'Pago Realizado', description: 'Pago a proveedor', icon: CreditCard, category: 'Cuentas' }
];

const DEVICE_ROLE_OPTIONS = [
   { role: DeviceRole.STANDARD_POS, label: 'POS estándar', description: 'Caja de venta completa.', icon: Monitor },
   { role: DeviceRole.ORDER_TAKER, label: 'Toma de pedidos', description: 'Registra comandas conectada a una caja maestra.', icon: ListOrdered },
   { role: DeviceRole.KITCHEN_DISPLAY, label: 'Pantalla cocina', description: 'KDS para órdenes y preparación.', icon: Tv },
   { role: DeviceRole.SELF_CHECKOUT, label: 'SelfCheckout', description: 'Kiosco de autoservicio.', icon: ShoppingBag },
   { role: DeviceRole.PRICE_CHECKER, label: 'Verificador precio', description: 'Consulta de precios por código.', icon: ScanBarcode },
   { role: DeviceRole.HANDHELD_INVENTORY, label: 'Inventario móvil', description: 'Conteo, recepción y etiquetas.', icon: Smartphone },
];

const DEVICE_FORM_FACTOR_OPTIONS = [
   { value: DeviceFormFactor.DESKTOP_POS, label: 'POS normal', description: 'Equipo fijo, teclado o pantalla táctil.', icon: Monitor },
   { value: DeviceFormFactor.TABLET, label: 'Tablet', description: 'Interfaz táctil adaptable en vertical u horizontal.', icon: Smartphone },
   { value: DeviceFormFactor.HANDHELD, label: 'Móvil / PDA', description: 'Pantalla compacta para operación de mano.', icon: Smartphone },
   { value: DeviceFormFactor.KIOSK, label: 'Kiosco', description: 'Pantalla fija de autoservicio.', icon: Tv },
];

type TerminalTab = 'IDENTITY' | 'OPERATIONAL' | 'SERVICE_TYPES' | 'FISCAL' | 'SECURITY' | 'SESSION' | 'DOCUMENTS' | 'OFFLINE' | 'INVENTORY' | 'LAN_BINDING' | 'CATALOG' | 'DEVICE_ROLE';

const NCF_LABELS: Record<NCFType, string> = {
   'B01': 'Crédito Fiscal',
   'B02': 'Consumo',
   'B04': 'Nota de Crédito',
   'B14': 'Reg. Especiales',
   'B15': 'Gubernamentales'
};

const TerminalSettings: React.FC<TerminalSettingsProps> = ({ config, onUpdateConfig, onClose, warehouses = [], products = [], canManageTerminal = false, currentDeviceId, users = [] }) => {
   const isNativeAndroid = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
   const [checkingFiscalCertificate, setCheckingFiscalCertificate] = useState(false);
   const [terminals, setTerminals] = useState(() => dedupeConfiguredTerminals(config.terminals || []));

   const [selectedTerminalId, setSelectedTerminalId] = useState<string>(() => {
      if (currentDeviceId) {
         const activeTerminalId = localStorage.getItem('active_terminal_id') || localStorage.getItem('CLIC_POS_TERMINAL_ID') || '';
         const currentCandidates = terminals.filter(t => t.config.currentDeviceId === currentDeviceId);
         const current = [...currentCandidates].sort((left, right) => {
            const leftErp = resolveTerminalErpIdentity(left);
            const rightErp = resolveTerminalErpIdentity(right);
            const leftScore =
               (looksLikeUuid(leftErp) ? 100 : 0) +
               (activeTerminalId && (left.id === activeTerminalId || leftErp === activeTerminalId) ? (looksLikeUuid(activeTerminalId) ? 80 : 15) : 0) +
               (resolveTerminalDisplayName(left) !== left.id ? 10 : 0);
            const rightScore =
               (looksLikeUuid(rightErp) ? 100 : 0) +
               (activeTerminalId && (right.id === activeTerminalId || rightErp === activeTerminalId) ? (looksLikeUuid(activeTerminalId) ? 80 : 15) : 0) +
               (resolveTerminalDisplayName(right) !== right.id ? 10 : 0);
            return rightScore - leftScore;
         })[0];
         if (current) return current.id;
      }
      return terminals[0]?.id || '';
   });

   const [activeTab, setActiveTab] = useState<TerminalTab>('IDENTITY');
   const [showConflictModal, setShowConflictModal] = useState<string | null>(null);
   const [masterSequences, setMasterSequences] = useState<DocumentSeries[]>([]);
   const [isSyncing, setIsSyncing] = useState(false);
   const [lastSyncTime, setLastSyncTime] = useState<Date | null>(null);
   const [allRooms, setAllRooms] = useState<Room[]>([]);
   const [closeOptionsUserId, setCloseOptionsUserId] = useState<string>(() => users[0]?.id || '');

   useEffect(() => {
      if (users.length === 0) {
         setCloseOptionsUserId('');
         return;
      }
      if (!users.some(user => user.id === closeOptionsUserId)) {
         setCloseOptionsUserId(users[0].id);
      }
   }, [users, closeOptionsUserId]);

   useEffect(() => {
      const loadSequences = async () => {
         const [seqsRaw, documentSeriesRaw] = await Promise.all([
            db.get('internalSequences'),
            db.get('documentSeries' as any)
         ]);
         const seqs = (Array.isArray(seqsRaw) ? seqsRaw : []) as DocumentSeries[];
         const erpSeries = (Array.isArray(documentSeriesRaw) ? documentSeriesRaw : []) as DocumentSeries[];
         const configSeries = (config.terminals || [])
            .flatMap(t => (Array.isArray(t.config?.documentSeries) ? t.config.documentSeries : []))
            .filter((s: any) => !!s?.id && !!s?.documentType) as DocumentSeries[];

         const merged = mergeDocumentSeriesCollection([...seqs, ...erpSeries, ...configSeries]);
         if (merged.length !== seqs.length) {
            await db.save('internalSequences', merged);
         }

         setMasterSequences(merged);
         const rooms = (await db.get('rooms') || []) as Room[];
         setAllRooms(rooms);
      };
      loadSequences();
      const handleSeriesUpdate = () => loadSequences();
      window.addEventListener('seriesUpdated', handleSeriesUpdate);
      window.addEventListener('documentSeriesUpdated', handleSeriesUpdate);
      return () => {
         window.removeEventListener('seriesUpdated', handleSeriesUpdate);
         window.removeEventListener('documentSeriesUpdated', handleSeriesUpdate);
      };
   }, [config.terminals]);

   const activeTerminal = useMemo(() =>
      terminals.find(t => t.id === selectedTerminalId),
      [terminals, selectedTerminalId]);

   const fiscalEnvironment = activeTerminal?.config.fiscal?.environment;
   const canCheckFiscalCertificate = Boolean(canManageTerminal && canVerifyFiscalKeyChainQa() && currentDeviceId
      && activeTerminal?.config.currentDeviceId === currentDeviceId
      && (fiscalEnvironment === 0 || fiscalEnvironment === 1) && resolveTerminalErpIdentity(activeTerminal));

   const checkFiscalCertificate = async () => {
      if (!activeTerminal || !canCheckFiscalCertificate || checkingFiscalCertificate
         || (fiscalEnvironment !== 0 && fiscalEnvironment !== 1)) return;
      const issuerRnc = String(activeTerminal.config.fiscal?.credentialKey || config.companyInfo?.rnc || '')
         .trim().replace(/[ -]/g, '');
      setCheckingFiscalCertificate(true);
      try {
         await verifyFiscalKeyChainQa(resolveTerminalErpIdentity(activeTerminal), issuerRnc, fiscalEnvironment);
         await clicAlert('Android comprobó que esta caja tiene acceso a la clave del certificado aprobado.', {
            title: 'Certificado verificado', tone: 'success',
         });
      } catch (error) {
         const code = error instanceof Error ? error.message : '';
         const messages: Record<string, string> = {
            FISCAL_SIGNING_CERTIFICATE_AUTHORITY_REQUIRED: 'El ERP todavía no aprobó un certificado para esta caja.',
            FISCAL_SIGNING_CERTIFICATE_AUTHORITY_CHANGED: 'La autorización cambió. Vuelve a verificar el certificado.',
            FISCAL_SIGNING_CERTIFICATE_NOT_SELECTED: 'Android no recibió una selección. Comprueba que el certificado esté instalado.',
            FISCAL_SIGNING_CERTIFICATE_FINGERPRINT_MISMATCH: 'El certificado seleccionado es distinto al que aprobó el ERP.',
            FISCAL_SIGNING_CERTIFICATE_INVALID: 'Android no pudo validar la vigencia del certificado seleccionado.',
            FISCAL_SIGNING_TERMINAL_CHANGED: 'Selecciona la terminal vinculada a este dispositivo.',
         };
         await clicAlert(messages[code] || 'No se pudo completar la comprobación del certificado.', {
            title: 'Certificado sin verificar', tone: 'warning',
         });
      } finally {
         setCheckingFiscalCertificate(false);
      }
   };

   const masterTerminalOptions = useMemo(() => terminals.filter((terminal) => {
      if (terminal.id === selectedTerminalId) return false;
      const role = terminal.config.deviceRole?.role || terminal.config.terminalType || terminal.config.terminal_type;
      return role !== DeviceRole.ORDER_TAKER
         && Boolean(terminal.config.isPrimaryNode || !terminal.config.governedByMaster);
   }), [selectedTerminalId, terminals]);

   const isReadOnly = useMemo(() => {
      if (!activeTerminal) return false;
      return activeTerminal.config.governedByMaster &&
         activeTerminal.config.currentDeviceId === currentDeviceId &&
         !activeTerminal.config.isPrimaryNode;
   }, [activeTerminal, currentDeviceId]);

   const erpSalesPolicy = Boolean(activeTerminal?.config.erpBinding?.terminalId || activeTerminal?.config.erpTerminalId);
   const salesPolicyReadOnly = isReadOnly || erpSalesPolicy || !canManageTerminal;

   const clampInteger = (rawValue: string, min: number, max?: number) => {
      const parsed = Number.parseInt(rawValue || String(min), 10);
      const safeValue = Number.isFinite(parsed) ? parsed : min;
      return typeof max === 'number' ? Math.max(min, Math.min(max, safeValue)) : Math.max(min, safeValue);
   };

   const handleUpdateActiveConfig = (sectionPath: string, key: string, value: any) => {
      if (!activeTerminal) return;
      setTerminals(prev => prev.map(t => {
         if (t.id === selectedTerminalId) {
            const newConfig = JSON.parse(JSON.stringify(t.config));
            if (!sectionPath) {
               newConfig[key] = value;
            } else {
               const parts = sectionPath.split('.');
               let current: any = newConfig;
               for (const part of parts) {
                  if (!current[part] || typeof current[part] !== 'object') {
                     current[part] = {};
                  }
                  current = current[part];
               }
               current[key] = value;
            }
            return { ...t, config: newConfig };
         }
         return t;
      }));
   };

   const handleToggleCloseReportSection = (
      userId: string,
      reportType: CloseReportType,
      section: CloseReportSection,
   ) => {
      if (!activeTerminal || isReadOnly || !userId) return;
      const currentByUser = activeTerminal.config.workflow.session.closeReportOptionsByUser || {};
      const currentByType = currentByUser[userId] || {};
      const currentSections = currentByType[reportType] || [];
      const nextSections = currentSections.includes(section)
         ? currentSections.filter(item => item !== section)
         : [...currentSections, section];
      handleUpdateActiveConfig('workflow.session', 'closeReportOptionsByUser', {
         ...currentByUser,
         [userId]: {
            ...currentByType,
            [reportType]: nextSections,
         },
      });
   };

   const handleToggleZReportPaymentDeclaration = (methodId: string) => {
      if (!activeTerminal || isReadOnly) return;
      const current = activeTerminal.config.workflow.session.zReportDeclaredPaymentMethodIds || [];
      const next = current.includes(methodId)
         ? current.filter(id => id !== methodId)
         : [...current, methodId];
      handleUpdateActiveConfig('workflow.session', 'zReportDeclaredPaymentMethodIds', next);
   };

   const handleUpdateDeviceRole = (role: DeviceRole) => {
      if (!activeTerminal || isReadOnly) return;
      const currentRoleConfig = activeTerminal.config.deviceRole;
      const defaultRoleConfig = getDefaultRoleConfig(role);
      const nextRoleConfig = {
         ...defaultRoleConfig,
         apiToken: currentRoleConfig?.apiToken || defaultRoleConfig.apiToken,
         uiSettings: {
            ...defaultRoleConfig.uiSettings,
            escapeHatch: {
               ...defaultRoleConfig.uiSettings.escapeHatch,
               adminPin: currentRoleConfig?.uiSettings?.escapeHatch?.adminPin || defaultRoleConfig.uiSettings.escapeHatch?.adminPin,
            }
         }
      };

      setTerminals(prev => prev.map((terminal) => {
         if (terminal.id !== selectedTerminalId) return terminal;
         const selectedMaster = role === DeviceRole.ORDER_TAKER
            ? (terminal.config.masterTerminalId || terminal.config.master_terminal_id)
            : undefined;
         return {
            ...terminal,
            config: {
               ...terminal.config,
               deviceRole: nextRoleConfig,
               terminalType: role,
               terminal_type: role,
               masterTerminalId: selectedMaster,
               master_terminal_id: selectedMaster,
            },
         };
      }));
   };

   const handleAssignOrderTakerMaster = (masterTerminalId: string) => {
      if (!activeTerminal || isReadOnly) return;
      setTerminals(prev => prev.map((terminal) => terminal.id === selectedTerminalId
         ? {
            ...terminal,
            config: {
               ...terminal.config,
               masterTerminalId: masterTerminalId || undefined,
               master_terminal_id: masterTerminalId || undefined,
            },
         }
         : terminal));
   };

   const handleUpdateDeviceProfile = (
      updates: Partial<{ formFactor: DeviceFormFactor; orientation: DeviceOrientation; touchOptimized: boolean }>,
   ) => {
      if (!activeTerminal || isReadOnly) return;
      const role = activeTerminal.config.deviceRole?.role || DeviceRole.STANDARD_POS;
      const currentProfile = resolveDeviceProfile([activeTerminal.config], role);
      const nextProfile = { ...currentProfile, ...updates };
      setTerminals(prev => prev.map(terminal => {
         if (terminal.id !== selectedTerminalId) return terminal;
         const currentRole = terminal.config.deviceRole || getDefaultRoleConfig(role);
         const currentTouchTarget = Number(currentRole.uiSettings?.touchTargetSize || 0);
         const recommendedTouchTarget = nextProfile.formFactor === DeviceFormFactor.TABLET
            ? 52
            : nextProfile.formFactor === DeviceFormFactor.HANDHELD
               ? 48
               : getDefaultRoleConfig(role).uiSettings.touchTargetSize || 44;
         return {
            ...terminal,
            config: {
               ...terminal.config,
               deviceProfile: nextProfile,
               deviceRole: {
                  ...currentRole,
                  uiSettings: {
                     ...currentRole.uiSettings,
                     touchTargetSize: nextProfile.touchOptimized
                        ? Math.max(currentTouchTarget, recommendedTouchTarget)
                        : recommendedTouchTarget,
                  },
               },
            },
         };
      }));
   };

   const handleToggleMasterNode = (enabled: boolean) => {
      if (!activeTerminal) return;
      if (enabled) {
         const currentMaster = terminals.find(t => t.config.isPrimaryNode && t.id !== activeTerminal.id);
         if (currentMaster) {
            setShowConflictModal(currentMaster.id);
            return;
         }
      }
      setTerminals(prev => prev.map(t => ({
         ...t,
         config: {
            ...t.config,
            isPrimaryNode: t.id === activeTerminal.id ? enabled : (enabled ? false : t.config.isPrimaryNode)
         }
      })));
   };

   const confirmMasterTransfer = () => {
      if (!activeTerminal) return;
      setTerminals(prev => prev.map(t => ({
         ...t,
         config: {
            ...t.config,
            isPrimaryNode: t.id === activeTerminal.id
         }
      })));
      setShowConflictModal(null);
   };

   const handleSyncSeries = async () => {
      setIsSyncing(true);
      try {
         await syncManager.pullCatalog('internalSequences');
         await syncManager.pullCatalog('documentSeries');
         const [seqsRaw, documentSeriesRaw] = await Promise.all([
            db.get('internalSequences'),
            db.get('documentSeries' as any)
         ]);
         const seqs = (Array.isArray(seqsRaw) ? seqsRaw : []) as DocumentSeries[];
         const erpSeries = (Array.isArray(documentSeriesRaw) ? documentSeriesRaw : []) as DocumentSeries[];
         const merged = mergeDocumentSeriesCollection([...seqs, ...erpSeries]);
         setMasterSequences(merged);
         setLastSyncTime(new Date());
      } catch (error) {
         console.error('Error syncing series:', error);
      } finally {
         setIsSyncing(false);
      }
   };

   const handleAssignSequence = (roleId: string, sequenceId: string) => {
      if (!activeTerminal) return;
      if (roleId === 'X_REPORT' && !isPartialXReportAllowed(activeTerminal.config)) return;
      const currentAssignments = activeTerminal.config.documentAssignments || {};
      const newAssignments = { ...currentAssignments, [roleId]: sequenceId };
      const startSeries = masterSequences.find(s => s.id === sequenceId);
      let newDocumentSeries = [...(activeTerminal.config.documentSeries || [])];
      if (sequenceId && startSeries) {
         const existingIndex = newDocumentSeries.findIndex(s => s.id === sequenceId);
         if (existingIndex >= 0) newDocumentSeries[existingIndex] = startSeries;
         else newDocumentSeries.push(startSeries);
      }
      setTerminals(prev => prev.map(t => {
         if (t.id === selectedTerminalId) {
            return { ...t, config: { ...t.config, documentAssignments: newAssignments, documentSeries: newDocumentSeries } };
         }
         return t;
      }));
   };

   const documentRolesForUi = useMemo(() => {
      if (!activeTerminal) return DOCUMENT_ROLES;
      const allowX = isPartialXReportAllowed(activeTerminal.config);
      return DOCUMENT_ROLES.filter((r) => r.id !== 'X_REPORT' || allowX);
   }, [activeTerminal]);

   const handleSave = () => {
      const invalidOrderTaker = terminals.find((terminal) => {
         const role = terminal.config.deviceRole?.role || terminal.config.terminalType || terminal.config.terminal_type;
         return role === DeviceRole.ORDER_TAKER
            && !String(terminal.config.masterTerminalId || terminal.config.master_terminal_id || '').trim();
      });
      if (invalidOrderTaker) {
         setSelectedTerminalId(invalidOrderTaker.id);
         setActiveTab('OPERATIONAL');
         alert(`Selecciona la terminal Master para ${resolveTerminalDisplayName(invalidOrderTaker)}.`);
         return;
      }
      const cleanedTerminals = dedupeConfiguredTerminals(terminals).map((t) => {
         if (isPartialXReportAllowed(t.config)) return t;
         const da = { ...(t.config.documentAssignments || {}) };
         delete da.X_REPORT;
         return { ...t, config: { ...t.config, documentAssignments: da } };
      });
      onUpdateConfig({ ...config, terminals: cleanedTerminals });
      onClose();
   };

   const Toggle = ({ label, description, checked, onChange, danger = false, icon: Icon, disabled = false }: any) => (
      <div
         onClick={() => !disabled && onChange(!checked)}
         className={`p-5 rounded-2xl border-2 flex justify-between items-center transition-all group ${disabled ? 'opacity-60 cursor-not-allowed bg-gray-50 border-gray-100' : 'cursor-pointer'} ${checked ? (danger ? 'bg-red-50 border-red-500 shadow-sm' : 'bg-blue-50 border-blue-500 shadow-sm') : 'bg-white border-gray-100 hover:border-gray-300'}`}
      >
         <div className="flex items-start gap-4 flex-1 pr-4">
            {Icon && <div className={`p-2 rounded-lg shrink-0 ${checked ? (danger ? 'bg-red-100 text-red-600' : 'bg-blue-100 text-blue-600') : 'bg-gray-100 text-gray-400'}`}><Icon size={20} /></div>}
            <div>
               <h4 className={`font-bold text-sm ${checked ? (danger ? 'text-red-700' : 'text-blue-700') : 'text-gray-700 group-hover:text-gray-900'}`}>{label}</h4>
               <p className="text-[11px] text-gray-400 mt-1 leading-relaxed">{description}</p>
            </div>
         </div>
         <div className={`w-12 h-6 rounded-full relative transition-colors shrink-0 ${checked ? (danger ? 'bg-red-500' : 'bg-blue-600') : 'bg-gray-300'}`}>
            <div className={`absolute top-1 w-4 h-4 bg-white rounded-full transition-all duration-300 ${checked ? 'left-7' : 'left-1'}`} />
         </div>
      </div>
   );

   const operatingTerminal = (currentDeviceId ? terminals.find(terminal => terminal.config.currentDeviceId === currentDeviceId) : undefined) || activeTerminal;
   const compactHandheldSettings = resolveDeviceProfile([operatingTerminal?.config], operatingTerminal?.config.deviceRole?.role).formFactor === DeviceFormFactor.HANDHELD;

   return (
      <div data-handheld-settings={compactHandheldSettings ? 'true' : undefined} className={`responsive-shell flex h-full bg-gray-50 animate-in fade-in overflow-hidden relative flex-col lg:flex-row`}>
         <div className="responsive-content flex-1 flex flex-col min-w-0 h-full">
            <header className="handheld-settings-header bg-white px-8 py-6 border-b border-gray-100 flex flex-col md:flex-row md:items-center justify-between gap-6 shrink-0 z-30 shadow-sm relative">
               <div className="flex items-center gap-5">
                  <div className="p-3 bg-blue-600 text-white rounded-[1.25rem] shadow-xl shadow-blue-200/50">
                     <Monitor size={32} strokeWidth={2.5} />
                  </div>
                  <div>
                     <h2 className="text-3xl font-black text-slate-800 tracking-tight flex items-center gap-3">
                        Terminal: <span className="text-blue-600">{activeTerminal ? resolveTerminalDisplayName(activeTerminal) : selectedTerminalId}</span>
                     </h2>
                     <p className="text-xs font-bold text-slate-400 uppercase tracking-[0.2em] mt-1">Gestión de Estaciones</p>
                  </div>
               </div>
               <div className="flex items-center gap-4">
                  <button onClick={handleSave} className="px-8 py-4 bg-blue-600 text-white rounded-2xl font-black flex items-center gap-3 shadow-xl">
                     <Save size={20} /> Guardar
                  </button>
                  <button onClick={onClose} className="p-4 bg-slate-100 text-slate-500 hover:bg-slate-200 rounded-2xl">
                     <X size={24} />
                  </button>
               </div>
            </header>

            <div className="handheld-terminal-picker bg-white border-b border-gray-100 p-6 z-20 overflow-x-auto no-scrollbar">
               <div className="flex gap-4">
                  {terminals.map((t) => (
                     <div key={t.id} onClick={() => setSelectedTerminalId(t.id)} className={`min-w-[200px] p-4 rounded-3xl border-2 transition-all cursor-pointer ${selectedTerminalId === t.id ? 'bg-blue-600 border-blue-600 text-white shadow-xl' : 'bg-white border-slate-100'}`}>
                        <div className="flex items-center gap-3">
                           <Monitor size={20} />
                           <span className="font-black">{resolveTerminalDisplayName(t)}</span>
                        </div>
                     </div>
                  ))}
                  <button onClick={() => {
                     const nextId = `t${terminals.length + 1}`;
                     setTerminals([...terminals, { id: nextId, config: JSON.parse(JSON.stringify(DEFAULT_TERMINAL_CONFIG)) }]);
                     setSelectedTerminalId(nextId);
                  }} className="min-w-[100px] p-4 rounded-3xl border-2 border-dashed border-slate-200 flex flex-col items-center gap-1 text-slate-400">
                     <Plus size={20} />
                     <span className="text-[10px] font-black uppercase">Nueva</span>
                  </button>
               </div>
            </div>

            <div className="handheld-settings-tabs bg-white border-b border-gray-100 px-6 py-4 shrink-0 z-10 overflow-x-auto no-scrollbar">
               <div className="flex min-w-max gap-3">
               {[
                  { id: 'IDENTITY', label: 'Identidad', icon: UserCircle },
                  { id: 'OPERATIONAL', label: 'Operación', icon: Zap },
                  { id: 'SERVICE_TYPES', label: 'Tipo de servicio', icon: ShoppingBag },
                  { id: 'FISCAL', label: 'Fiscal', icon: Landmark },
                  { id: 'DOCUMENTS', label: 'Documentos', icon: FileText },
                  { id: 'SESSION', label: 'Sesión', icon: Clock },
                  { id: 'SECURITY', label: 'Seguridad', icon: ShieldCheck },
                  { id: 'OFFLINE', label: 'Red/Nube', icon: Cloud },
               ].map(tab => (
                  <button
                     key={tab.id}
                     onClick={() => setActiveTab(tab.id as TerminalTab)}
                     className={`px-5 py-3 text-xs font-black flex items-center gap-2 rounded-2xl border-2 uppercase whitespace-nowrap transition-all shadow-sm ${
                        activeTab === tab.id
                           ? 'bg-white border-blue-200 text-blue-600 shadow-blue-100'
                           : 'bg-white border-slate-200 text-slate-900 hover:border-slate-400 hover:text-black'
                     }`}
                  >
                     <tab.icon size={16} /> {tab.label}
                  </button>
               ))}
               </div>
            </div>

            <div className="handheld-settings-body flex-1 overflow-y-auto p-8 bg-slate-50/50">
               {activeTerminal ? (
                  <div className="max-w-5xl mx-auto space-y-8 animate-in fade-in slide-in-from-bottom-4">
                     <div className="handheld-settings-panel bg-white rounded-[2.5rem] border border-slate-200 shadow-2xl p-10 overflow-hidden">
                        
                        {activeTab === 'IDENTITY' && (
                           <div className="space-y-8">
                              <h3 className="text-2xl font-black text-slate-800 flex items-center gap-3"><UserCircle className="text-blue-600" /> Identidad</h3>
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                                 <div className="space-y-2">
                                    <label className="text-[10px] font-black text-slate-400 uppercase">Identificador operativo</label>
                                    <input type="text" value={resolveTerminalDisplayName(activeTerminal)} readOnly className="w-full p-4 bg-slate-50 rounded-2xl font-bold" />
                                 </div>
                                 <div className="space-y-2">
                                    <label className="text-[10px] font-black text-slate-400 uppercase">Número Estación</label>
                                    <input type="number" value={activeTerminal.config.stationNumber || 1} onChange={(e) => handleUpdateActiveConfig('', 'stationNumber', parseInt(e.target.value))} className="w-full p-4 bg-slate-50 rounded-2xl font-bold" />
                                 </div>
                              </div>
                              <div className="p-6 bg-slate-50 rounded-3xl space-y-4">
                                 <h4 className="text-xs font-black uppercase text-slate-800">Seguridad Rápida</h4>
                                 <Toggle label="PIN para Anulaciones" checked={activeTerminal.config.security.requirePinForVoid} onChange={(v: boolean) => handleUpdateActiveConfig('security', 'requirePinForVoid', v)} icon={Lock} />
                                 <Toggle label="PIN para Descuentos" checked={activeTerminal.config.security.requirePinForDiscount} onChange={(v: boolean) => handleUpdateActiveConfig('security', 'requirePinForDiscount', v)} icon={Percent} />
                              </div>
                           </div>
                        )}

                        {activeTab === 'OPERATIONAL' && (
                           <div className="handheld-operational-tab space-y-8">
                              <h3 className="text-2xl font-black text-slate-800 flex items-center gap-3"><Zap className="text-yellow-500" /> Operativa</h3>
                              <Toggle label="Terminal Principal" description="Actúa como servidor local." checked={activeTerminal.config.isPrimaryNode} onChange={handleToggleMasterNode} icon={Crown} disabled={activeTerminal.config.governedByMaster} />
                              {!activeTerminal.config.isPrimaryNode && <Toggle label="Gobernado por Maestra" checked={activeTerminal.config.governedByMaster} onChange={(v: boolean) => handleUpdateActiveConfig('', 'governedByMaster', v)} icon={ShieldCheck} />}
                              <div className="p-6 bg-slate-50 rounded-[2rem] border border-slate-100 space-y-4">
                                 <div className="flex items-start gap-4">
                                    <div className="p-3 rounded-2xl bg-white text-blue-600 shadow-sm">
                                       <Monitor size={20} />
                                    </div>
                                    <div>
                                       <h4 className="text-sm font-black text-slate-800 uppercase tracking-[0.18em]">Tipo de terminal</h4>
                                       <p className="text-xs font-medium text-slate-500 mt-1">
                                          Define qué experiencia abre esta estación local al iniciar el POS.
                                       </p>
                                    </div>
                                 </div>
                                 <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                                    {DEVICE_ROLE_OPTIONS.map(option => {
                                       const selected = (activeTerminal.config.deviceRole?.role || DeviceRole.STANDARD_POS) === option.role;
                                       return (
                                          <button
                                             type="button"
                                             key={option.role}
                                             onClick={() => handleUpdateDeviceRole(option.role)}
                                             disabled={isReadOnly}
                                             className={`p-4 rounded-2xl border-2 text-left transition-all ${selected ? 'bg-blue-50 border-blue-500 text-blue-900 shadow-sm' : 'bg-white border-slate-100 text-slate-600 hover:border-slate-300'} ${isReadOnly ? 'opacity-60 cursor-not-allowed' : ''}`}
                                          >
                                             <div className="flex items-center gap-3">
                                                <div className={`p-2 rounded-xl ${selected ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-400'}`}>
                                                   <option.icon size={18} />
                                                </div>
                                                <div>
                                                   <p className="text-sm font-black">{option.label}</p>
                                                   <p className="text-[11px] font-bold opacity-70">{option.description}</p>
                                                </div>
                                             </div>
                                          </button>
                                       );
                                    })}
                                 </div>
                                 {(activeTerminal.config.deviceRole?.role || activeTerminal.config.terminalType || activeTerminal.config.terminal_type) === DeviceRole.ORDER_TAKER && (
                                    <div className="rounded-2xl border border-blue-200 bg-blue-50 p-5">
                                       <label className="text-[10px] font-black uppercase tracking-[0.18em] text-blue-700">Terminal Master vinculada</label>
                                       <p className="mt-1 text-xs font-medium text-blue-700/80">Esta tableta enviará pedidos y consultará mesas únicamente en la Master seleccionada.</p>
                                       <select
                                          value={activeTerminal.config.masterTerminalId || activeTerminal.config.master_terminal_id || ''}
                                          onChange={(event) => handleAssignOrderTakerMaster(event.target.value)}
                                          disabled={isReadOnly}
                                          className="mt-3 w-full rounded-xl border border-blue-200 bg-white p-3 font-bold text-slate-800 outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
                                       >
                                          <option value="">Seleccionar terminal Master…</option>
                                          {masterTerminalOptions.map((terminal) => {
                                             const value = resolveTerminalErpIdentity(terminal) || terminal.id;
                                             return <option key={terminal.id} value={value}>{resolveTerminalDisplayName(terminal)}</option>;
                                          })}
                                       </select>
                                       {masterTerminalOptions.length === 0 && (
                                          <p className="mt-2 text-xs font-bold text-amber-700">No hay otra terminal Master disponible en esta configuración.</p>
                                       )}
                                    </div>
                                 )}
                              </div>
                              <div className="handheld-device-options p-6 bg-slate-50 rounded-[2rem] border border-slate-100 space-y-5">
                                 <div className="flex items-start gap-4">
                                    <div className="p-3 rounded-2xl bg-white text-indigo-600 shadow-sm">
                                       <Smartphone size={20} />
                                    </div>
                                    <div>
                                       <h4 className="text-sm font-black text-slate-800 uppercase tracking-[0.18em]">Tipo de dispositivo</h4>
                                       <p className="text-xs font-medium text-slate-500 mt-1">
                                          Define el formato físico sin cambiar las funciones del tipo de terminal.
                                       </p>
                                    </div>
                                 </div>
                                 <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                                    {DEVICE_FORM_FACTOR_OPTIONS.map(option => {
                                       const profile = resolveDeviceProfile([activeTerminal.config], activeTerminal.config.deviceRole?.role);
                                       const selected = profile.formFactor === option.value;
                                       return (
                                          <button
                                             type="button"
                                             key={option.value}
                                             onClick={() => handleUpdateDeviceProfile({ formFactor: option.value })}
                                             aria-pressed={selected}
                                             disabled={isReadOnly}
                                             className={`p-4 rounded-2xl border-2 text-left transition-all ${selected ? 'bg-indigo-50 border-indigo-500 text-indigo-900 shadow-sm' : 'bg-white border-slate-100 text-slate-600 hover:border-slate-300'} ${isReadOnly ? 'opacity-60 cursor-not-allowed' : ''}`}
                                          >
                                             <div className="flex items-start gap-3">
                                                <option.icon size={18} className={selected ? 'text-indigo-600' : 'text-slate-400'} />
                                                <div>
                                                   <p className="text-sm font-black">{option.label}</p>
                                                   <p className="text-[11px] font-bold opacity-70 mt-1">{option.description}</p>
                                                </div>
                                             </div>
                                          </button>
                                       );
                                    })}
                                 </div>
                                 <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                    <label className="space-y-2">
                                       <span className="block text-[10px] font-black uppercase tracking-[0.18em] text-slate-400">Orientación</span>
                                       <select
                                          value={resolveDeviceProfile([activeTerminal.config], activeTerminal.config.deviceRole?.role).orientation}
                                          onChange={(event) => handleUpdateDeviceProfile({ orientation: event.target.value as DeviceOrientation })}
                                          disabled={isReadOnly}
                                          className="w-full rounded-2xl border border-slate-200 bg-white p-4 text-sm font-black text-slate-700 outline-none focus:border-indigo-500 disabled:opacity-60"
                                       >
                                          <option value={DeviceOrientation.AUTO}>Automática</option>
                                          <option value={DeviceOrientation.PORTRAIT}>Vertical</option>
                                          <option value={DeviceOrientation.LANDSCAPE}>Horizontal</option>
                                       </select>
                                    </label>
                                    <div className="rounded-2xl border border-slate-200 bg-white px-4">
                                       <Toggle
                                          label="Optimizado para táctil"
                                          description="Amplía los objetivos táctiles y activa el corte adaptable para tablets."
                                          checked={resolveDeviceProfile([activeTerminal.config], activeTerminal.config.deviceRole?.role).touchOptimized}
                                          onChange={(value: boolean) => handleUpdateDeviceProfile({ touchOptimized: value })}
                                          icon={MousePointer2}
                                          disabled={isReadOnly}
                                       />
                                    </div>
                                 </div>
                              </div>
                              <SettingsOperational config={activeTerminal.config} onUpdate={handleUpdateActiveConfig} isReadOnly={isReadOnly} />
                              <div className="p-6 bg-slate-50 rounded-[2rem] border border-slate-100 space-y-4">
                                 <div className="flex items-start gap-4">
                                    <div className="p-3 rounded-2xl bg-white text-slate-700 shadow-sm">
                                       <Truck size={20} />
                                    </div>
                                    <div>
                                       <h4 className="text-sm font-black text-slate-800 uppercase tracking-[0.18em]">Delivery y Marketplaces</h4>
                                       <p className="text-xs font-medium text-slate-500 mt-1">
                                          Configura esta caja para recibir alertas automáticas de Uber Eats y abrir el modal de pedidos solo si está dedicada a delivery.
                                       </p>
                                    </div>
                                 </div>
                                 <Toggle
                                    label="Caja asignada a Delivery"
                                    description="Marca esta terminal como la caja operativa para pedidos de delivery y marketplaces."
                                    checked={Boolean(activeTerminal.config.operational?.deliveryAlerts?.isDeliveryTerminal)}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('operational.deliveryAlerts', 'isDeliveryTerminal', v)}
                                    icon={Package}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Toast al llegar pedido Uber Eats"
                                    description="Muestra una alerta visual corta cuando entra una orden nueva marcada como PUSHED_TO_POS."
                                    checked={activeTerminal.config.operational?.deliveryAlerts?.showUberEatsToast !== false}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('operational.deliveryAlerts', 'showUberEatsToast', v)}
                                    icon={ShoppingBag}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Abrir modal automático de pedidos"
                                    description="Al detectar una orden nueva, abre automáticamente la ventana de Reservas y Pedidos. Recomendado solo para la caja de delivery."
                                    checked={Boolean(activeTerminal.config.operational?.deliveryAlerts?.autoOpenUberEatsModal)}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('operational.deliveryAlerts', 'autoOpenUberEatsModal', v)}
                                    icon={Monitor}
                                    disabled={isReadOnly || !activeTerminal.config.operational?.deliveryAlerts?.isDeliveryTerminal}
                                 />
                              </div>
                           </div>
                        )}

                        {activeTab === 'DOCUMENTS' && (
                           <div className="space-y-8">
                              <div className="flex justify-between items-center">
                                 <h3 className="text-2xl font-black text-slate-800 flex items-center gap-3"><FileText className="text-blue-500" /> Secuencias</h3>
                                 <button onClick={handleSyncSeries} disabled={isSyncing} className="p-3 bg-blue-100 text-blue-600 rounded-xl flex items-center gap-2 font-bold text-xs"><RefreshCw size={14} className={isSyncing ? 'animate-spin' : ''} /> Sync</button>
                              </div>
                              <div className="space-y-4">
                                 {documentRolesForUi.map(role => (
                                    <div key={role.id} className="p-6 bg-slate-50 rounded-3xl flex items-center justify-between gap-6">
                                       <div className="flex items-center gap-4">
                                          <div className="p-3 bg-white rounded-2xl text-blue-600 shadow-sm"><role.icon size={20} /></div>
                                          <div><p className="font-black text-slate-800">{role.label}</p><p className="text-[10px] text-slate-400 uppercase">{role.description}</p></div>
                                       </div>
                                       <select value={activeTerminal.config.documentAssignments?.[role.id] || ''} onChange={(e) => handleAssignSequence(role.id, e.target.value)} disabled={activeTerminal.config.governedByMaster} className="p-3 bg-white border border-slate-200 rounded-xl font-bold outline-none text-sm w-48">
                                          <option value="">-- Sin Vincular --</option>
                                          {masterSequences.filter(s => s.documentType === role.id).map(s => <option key={s.id} value={s.id}>{s.name} ({s.prefix})</option>)}
                                       </select>
                                    </div>
                                 ))}
                              </div>
                           </div>
                        )}

                        {activeTab === 'SECURITY' && (
                           <div className="space-y-6">
                              <h3 className="text-2xl font-black text-slate-800 flex items-center gap-3"><ShieldCheck className="text-red-500" /> Seguridad</h3>
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                 <Toggle label="PIN Anulaciones" checked={activeTerminal.config.security.requirePinForVoid} onChange={(v: boolean) => handleUpdateActiveConfig('security', 'requirePinForVoid', v)} icon={ShieldAlert} />
                                 <Toggle label="PIN Descuentos" checked={activeTerminal.config.security.requirePinForDiscount} onChange={(v: boolean) => handleUpdateActiveConfig('security', 'requirePinForDiscount', v)} icon={Percent} />
                                 <Toggle label="Reembolsos Gerente" checked={activeTerminal.config.security.requireManagerForRefunds} onChange={(v: boolean) => handleUpdateActiveConfig('security', 'requireManagerForRefunds', v)} icon={RotateCcw} />
                                 <Toggle label="TouchID/Biometría" checked={activeTerminal.config.security.allowBiometrics || false} onChange={(v: boolean) => handleUpdateActiveConfig('security', 'allowBiometrics', v)} icon={Fingerprint} />
                              </div>
                           </div>
                        )}

                        {activeTab === 'SESSION' && (
                           <div className="space-y-6">
                              <h3 className="text-2xl font-black text-slate-800 flex items-center gap-3"><Clock className="text-purple-500" /> Sesión y Cierre Z</h3>
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                 <Toggle
                                    label="Requiere apertura de sesión"
                                    description="La terminal debe abrir turno antes de vender."
                                    checked={activeTerminal.config.workflow.session.allowSalesWithOpenZ === false}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'allowSalesWithOpenZ', !v)}
                                    icon={Power}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Permitir reporte X parcial"
                                    description="Muestra el monitor Reporte X en Finanzas y permite asignar su serie."
                                    checked={activeTerminal.config.workflow.session.allowPartialXReport !== false}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'allowPartialXReport', v)}
                                    icon={FileText}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Requiere cierre Z"
                                    description="Marca el cierre formal como obligatorio antes de terminar jornada."
                                    checked={Boolean(activeTerminal.config.workflow.session.forceZChange)}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'forceZChange', v)}
                                    icon={Lock}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Impresión automática del Z"
                                    description="Tras confirmar el cierre Z, envía el reporte a la impresora configurada."
                                    checked={Boolean(activeTerminal.config.workflow.session.autoPrintZReport)}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'autoPrintZReport', v)}
                                    icon={Printer}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Imprimir comprobante de entrada/salida"
                                    description="Imprime un recibo después de registrar un movimiento de efectivo."
                                    checked={Boolean(activeTerminal.config.workflow.session.autoPrintCashMovementReceipt)}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'autoPrintCashMovementReceipt', v)}
                                    icon={Receipt}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Enviar Z por correo"
                                    description="Habilita el envío por email según los destinatarios configurados."
                                    checked={Boolean(activeTerminal.config.workflow.session.emailZReport)}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'emailZReport', v)}
                                    icon={Mail}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Cierre Ciego"
                                    description="Permite cerrar la caja sin exigir arqueo visible al cajero."
                                    checked={activeTerminal.config.workflow.session.blindClose}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'blindClose', v)}
                                    icon={ShieldQuestion}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Validar Mesas"
                                    description="Verifica órdenes abiertas o pendientes antes del cierre operativo."
                                    checked={activeTerminal.config.workflow.session.checkOpenOrders}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'checkOpenOrders', v)}
                                    icon={ListChecks}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Conteo por Denominación"
                                    description="Exige declarar cantidades por billete/moneda durante el Cierre Z."
                                    checked={Boolean(activeTerminal.config.workflow.session.forceDenominationCount)}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'forceDenominationCount', v)}
                                    icon={Coins}
                                    disabled={isReadOnly}
                                 />
                                 <Toggle
                                    label="Solicitar fianza en Z"
                                    description="Pide confirmar el fondo de caja que debe quedar reservado al realizar el Cierre Z."
                                    checked={Boolean(activeTerminal.config.workflow.session.requireCashFundOnZ)}
                                    onChange={(v: boolean) => handleUpdateActiveConfig('workflow.session', 'requireCashFundOnZ', v)}
                                    icon={Banknote}
                                    disabled={isReadOnly}
                                 />
                              </div>
                              <section className="rounded-[2rem] border border-slate-200 bg-white p-5 md:p-6 shadow-sm space-y-4">
                                 <div>
                                    <h4 className="text-lg font-black text-slate-800">Formas de pago a declarar</h4>
                                    <p className="text-xs font-medium text-slate-500">El efectivo siempre se cuenta aparte. Selecciona los demás medios que el cajero debe declarar manualmente al cerrar.</p>
                                 </div>
                                 <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                    {(config.paymentMethods || [])
                                       .filter(method => method.isEnabled !== false && !['CASH', 'CREDIT', 'PENDING', 'PENDIENTE'].includes(String(method.type || '').toUpperCase()))
                                       .map(method => {
                                          const checked = (activeTerminal.config.workflow.session.zReportDeclaredPaymentMethodIds || []).includes(method.id);
                                          return (
                                             <label key={method.id} className={`flex items-center gap-3 rounded-2xl border p-4 transition ${checked ? 'border-indigo-300 bg-indigo-50' : 'border-slate-200 bg-slate-50'} ${isReadOnly ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
                                                <input
                                                   type="checkbox"
                                                   checked={checked}
                                                   onChange={() => handleToggleZReportPaymentDeclaration(method.id)}
                                                   disabled={isReadOnly}
                                                   className="h-5 w-5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                                                />
                                                <span>
                                                   <span className="block text-sm font-black text-slate-800">{method.name}</span>
                                                   <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">{method.type}</span>
                                                </span>
                                             </label>
                                          );
                                       })}
                                    {(config.paymentMethods || []).filter(method => method.isEnabled !== false && !['CASH', 'CREDIT', 'PENDING', 'PENDIENTE'].includes(String(method.type || '').toUpperCase())).length === 0 && (
                                       <p className="text-sm text-slate-400">No hay formas no efectivas habilitadas.</p>
                                    )}
                                 </div>
                              </section>
                              <section className="rounded-[2rem] border border-slate-200 bg-white p-5 md:p-6 shadow-sm space-y-3">
                                 <h4 className="text-lg font-black text-slate-800">Reportes adicionales del cierre Z</h4>
                                 <p className="text-xs font-medium text-slate-500">
                                    Cada reporte requiere permiso del rol POS. Imprimir lo incluye al imprimir o repetir el Z.
                                    {erpSalesPolicy && ' Esta terminal se configura desde el ERP.'}
                                 </p>
                                 <div className="grid grid-cols-[1fr_4rem_4rem] items-center gap-3 text-center text-xs font-bold text-slate-600">
                                    <span className="text-left">Reporte</span><span>Activar</span><span>Imprimir</span>
                                    {Z_SALES_REPORTS.map(({ id, label }) => {
                                       const reports = activeTerminal.config.workflow.session.zSalesReports;
                                       const enabled = reports?.[id]?.enabled === true;
                                       const print = enabled && reports?.[id]?.print === true;
                                       const update = (active: boolean, include: boolean) => {
                                          if (salesPolicyReadOnly) return;
                                          handleUpdateActiveConfig('workflow.session', 'zSalesReports', {
                                             ...reports, [id]: { enabled: active, print: active && include },
                                          });
                                       };
                                       return (
                                          <React.Fragment key={id}>
                                             <span className="text-left text-sm text-slate-800">{label}</span>
                                             <input type="checkbox" className="h-5 w-5 justify-self-center accent-indigo-600"
                                                aria-label={`Activar ${label}`} checked={enabled} disabled={salesPolicyReadOnly}
                                                onChange={event => update(event.target.checked, false)} />
                                             <input type="checkbox" className="h-5 w-5 justify-self-center accent-indigo-600"
                                                aria-label={`Imprimir ${label}`} checked={print} disabled={salesPolicyReadOnly || !enabled}
                                                onChange={event => update(enabled, event.target.checked)} />
                                          </React.Fragment>
                                       );
                                    })}
                                 </div>
                              </section>
                              <section className="rounded-[2rem] border border-slate-200 bg-white p-5 md:p-6 shadow-sm space-y-5">
                                 <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
                                    <div>
                                       <div className="flex items-center gap-3">
                                          <div className="rounded-2xl bg-indigo-50 p-3 text-indigo-600"><BarChart3 size={22} /></div>
                                          <div>
                                             <h4 className="text-lg font-black text-slate-800">Contenido de cierres por usuario</h4>
                                             <p className="text-xs font-medium text-slate-500">Selecciona qué anexos recibe cada usuario en sus reportes X y Z.</p>
                                          </div>
                                       </div>
                                    </div>
                                    <label className="min-w-64 space-y-2">
                                       <span className="block text-[10px] font-black uppercase tracking-[0.18em] text-slate-400">Usuario</span>
                                       <select
                                          value={closeOptionsUserId}
                                          onChange={(event) => setCloseOptionsUserId(event.target.value)}
                                          disabled={users.length === 0}
                                          className="w-full rounded-2xl border border-slate-200 bg-slate-50 p-3 font-bold text-slate-800 outline-none focus:border-indigo-500 disabled:opacity-50"
                                       >
                                          {users.length === 0 && <option value="">No hay usuarios configurados</option>}
                                          {users.map(user => (
                                             <option key={user.id} value={user.id}>{user.name} · {user.role}</option>
                                          ))}
                                       </select>
                                    </label>
                                 </div>

                                 {closeOptionsUserId && (
                                    <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
                                       {(['X', 'Z'] as CloseReportType[]).map(reportType => {
                                          const options = CLOSE_REPORT_SECTION_OPTIONS.filter(option =>
                                             reportType === 'X' || option.id === 'TAX_SUMMARY' || option.id === 'CURRENCY_BREAKDOWN');
                                          const selectedSections = activeTerminal.config.workflow.session.closeReportOptionsByUser?.[closeOptionsUserId]?.[reportType] || [];
                                          return (
                                             <div key={reportType} className="rounded-3xl border border-slate-200 bg-slate-50/80 p-4 space-y-3">
                                                <div className="flex items-center justify-between px-1">
                                                   <div>
                                                      <p className="font-black text-slate-800">Cierre {reportType}</p>
                                                      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">{reportType === 'X' ? 'Corte parcial' : 'Cierre definitivo'}</p>
                                                   </div>
                                                   <span className="rounded-full bg-white px-3 py-1 text-xs font-black text-indigo-600 shadow-sm">{options.filter(option => selectedSections.includes(option.id)).length} activos</span>
                                                </div>
                                                {options.map(option => {
                                                   const checked = selectedSections.includes(option.id);
                                                   return (
                                                      <label key={option.id} className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-3 transition ${checked ? 'border-indigo-300 bg-indigo-50' : 'border-slate-200 bg-white'} ${isReadOnly ? 'cursor-not-allowed opacity-60' : ''}`}>
                                                         <input
                                                            type="checkbox"
                                                            checked={checked}
                                                            onChange={() => handleToggleCloseReportSection(closeOptionsUserId, reportType, option.id)}
                                                            disabled={isReadOnly}
                                                            className="mt-1 h-5 w-5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                                                         />
                                                         <span>
                                                            <span className="block text-sm font-black text-slate-800">{option.label}</span>
                                                            <span className="block text-[11px] leading-4 text-slate-500">{option.description}</span>
                                                         </span>
                                                      </label>
                                                   );
                                                })}
                                             </div>
                                          );
                                       })}
                                    </div>
                                 )}
                              </section>
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                 <label className="p-5 bg-slate-50 rounded-3xl border border-slate-100 space-y-3">
                                    <span className="block text-[10px] font-black uppercase tracking-[0.2em] text-slate-400">Fondo fijo de caja</span>
                                    <input
                                       type="number"
                                       min="0"
                                       step="0.01"
                                       value={activeTerminal.config.workflow.session.fixedCashFundAmount ?? 0}
                                       onChange={(e) => handleUpdateActiveConfig('workflow.session', 'fixedCashFundAmount', Math.max(0, Number(e.target.value) || 0))}
                                       disabled={isReadOnly || !activeTerminal.config.workflow.session.requireCashFundOnZ}
                                       className="w-full rounded-2xl border border-slate-200 bg-white p-4 text-lg font-black text-slate-800 outline-none focus:border-blue-500 disabled:opacity-50"
                                    />
                                    <p className="text-xs font-medium text-slate-500">Monto fijo que debe quedar como fondo/fianza luego de cada cierre Z.</p>
                                 </label>
                                 <label className="p-5 bg-slate-50 rounded-3xl border border-slate-100 space-y-3">
                                    <span className="block text-[10px] font-black uppercase tracking-[0.2em] text-slate-400">Hora inicio jornada (0-23)</span>
                                    <input
                                       type="number"
                                       min="0"
                                       max="23"
                                       value={activeTerminal.config.workflow.session.businessStartHour ?? 0}
                                       onChange={(e) => handleUpdateActiveConfig('workflow.session', 'businessStartHour', clampInteger(e.target.value, 0, 23))}
                                       disabled={isReadOnly}
                                       className="w-full rounded-2xl border border-slate-200 bg-white p-4 text-lg font-black text-slate-800 outline-none focus:border-blue-500 disabled:opacity-50"
                                    />
                                    <p className="text-xs font-medium text-slate-500">Delimita el día operativo para cierres Z.</p>
                                 </label>
                                 <label className="p-5 bg-slate-50 rounded-3xl border border-slate-100 space-y-3">
                                    <span className="block text-[10px] font-black uppercase tracking-[0.2em] text-slate-400">Auto Lock (minutos)</span>
                                    <input
                                       type="number"
                                       min="0"
                                       value={activeTerminal.config.security.autoLogoutMinutes ?? 15}
                                       onChange={(e) => handleUpdateActiveConfig('security', 'autoLogoutMinutes', clampInteger(e.target.value, 0))}
                                       disabled={isReadOnly}
                                       className="w-full rounded-2xl border border-slate-200 bg-white p-4 text-lg font-black text-slate-800 outline-none focus:border-blue-500 disabled:opacity-50"
                                    />
                                    <p className="text-xs font-medium text-slate-500">0 desactiva el bloqueo automático.</p>
                                 </label>
                                 <label className="p-5 bg-slate-50 rounded-3xl border border-slate-100 space-y-3">
                                    <span className="block text-[10px] font-black uppercase tracking-[0.2em] text-slate-400">Sincronización reducida (minutos)</span>
                                    <input
                                       type="number"
                                       min="0"
                                       value={activeTerminal.config.security.reduceSyncAfterMinutes ?? 0}
                                       onChange={(e) => handleUpdateActiveConfig('security', 'reduceSyncAfterMinutes', clampInteger(e.target.value, 0))}
                                       disabled={isReadOnly}
                                       className="w-full rounded-2xl border border-slate-200 bg-white p-4 text-lg font-black text-slate-800 outline-none focus:border-blue-500 disabled:opacity-50"
                                    />
                                    <p className="text-xs font-medium text-slate-500">Pausa catálogo e imágenes por inactividad. Ventas, ACK, configuración crítica y KDS continúan activos. 0 desactiva esta función.</p>
                                 </label>
                                 <label className="md:col-span-2 p-5 bg-slate-50 rounded-3xl border border-slate-100 space-y-3">
                                    <span className="block text-[10px] font-black uppercase tracking-[0.2em] text-slate-400">Correos para reporte Z</span>
                                    <textarea
                                       value={activeTerminal.config.workflow.session.zReportEmails || ''}
                                       onChange={(e) => handleUpdateActiveConfig('workflow.session', 'zReportEmails', e.target.value)}
                                       disabled={isReadOnly || !activeTerminal.config.workflow.session.emailZReport}
                                       placeholder="admin@empresa.com, supervisor@empresa.com"
                                       rows={2}
                                       className="w-full rounded-2xl border border-slate-200 bg-white p-4 text-sm font-bold text-slate-800 outline-none focus:border-blue-500 disabled:opacity-50"
                                    />
                                    <p className="text-xs font-medium text-slate-500">Separar múltiples destinatarios con coma.</p>
                                 </label>
                              </div>
                           </div>
                        )}

                        {activeTab === 'OFFLINE' && (
                           <div className="space-y-6">
                              <h3 className="text-2xl font-black text-slate-800 flex items-center gap-3"><Cloud className="text-sky-500" /> Red y Offline</h3>
                              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                 {['OPTIMISTIC', 'STRICT', 'READ_ONLY'].map(mode => (
                                    <button key={mode} onClick={() => handleUpdateActiveConfig('workflow.offline', 'mode', mode)} className={`p-4 rounded-3xl border-2 font-black text-xs ${activeTerminal.config.workflow.offline.mode === mode ? 'bg-blue-600 border-blue-600 text-white' : 'bg-slate-50 text-slate-400'}`}>{mode}</button>
                                 ))}
                              </div>
                           </div>
                        )}

                        {activeTab === 'SERVICE_TYPES' && (
                           <div className="space-y-6">
                              <h3 className="text-2xl font-black text-slate-800 flex items-center gap-3"><ShoppingBag className="text-violet-600" /> Tipo de servicio</h3>
                              <div className="rounded-[2rem] border border-emerald-100 bg-emerald-50/40 p-6 space-y-4">
                                 <div>
                                    <h4 className="text-sm font-black uppercase tracking-[0.16em] text-slate-800">Política por tipo de servicio</h4>
                                    <p className="mt-1 text-xs font-medium text-slate-500">
                                       La terminal hereda la política general del POS. Activa una política propia solo cuando esta caja necesite una excepción.
                                    </p>
                                 </div>
                                 <ServiceTaxPolicyEditor
                                    taxes={config.taxes || []}
                                    value={activeTerminal.config.financial?.serviceTaxPolicies || activeTerminal.config.financial?.service_tax_policies || {}}
                                    fallback={config.serviceTaxPolicies || config.service_tax_policies || {}}
                                    onChange={(value) => handleUpdateActiveConfig('financial', 'serviceTaxPolicies', value)}
                                    disabled={isReadOnly}
                                    allowInherit
                                 />
                              </div>
                           </div>
                        )}

                        {activeTab === 'FISCAL' && (
                           <div className="space-y-6">
                              <h3 className="text-2xl font-black text-slate-800 flex items-center gap-3"><Landmark className="text-indigo-600" /> Fiscal</h3>
                              <Toggle
                                 label="Adelantar impresión con timbre de MSeller"
                                 description="Usa el aviso privado para consultar el timbre de facturas E32 y notas de crédito E34 en cuanto esté disponible. Si el aviso no llega, la caja consulta periódicamente."
                                 checked={activeTerminal.config.msellerRealtimePrintEnabled === true}
                                 disabled={isReadOnly}
                                 icon={Landmark}
                                 onChange={(enabled: boolean) => handleUpdateActiveConfig('', 'msellerRealtimePrintEnabled', enabled)}
                              />
                              {canCheckFiscalCertificate && (
                                 <button type="button" onClick={checkFiscalCertificate} disabled={checkingFiscalCertificate}
                                    className="rounded-xl border border-indigo-200 px-4 py-3 text-sm font-bold text-indigo-700 disabled:opacity-50">
                                    {checkingFiscalCertificate ? 'Verificando certificado…' : 'Verificar certificado de firma local (QA)'}
                                 </button>
                              )}
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                 {['B01', 'B02', 'B04', 'B14', 'B15'].map(type => (
                                    <div key={type} className="p-5 bg-slate-50 rounded-3xl space-y-3">
                                       <p className="font-black text-slate-800 text-xs">{type} - {NCF_LABELS[type as NCFType]}</p>
                                       <input type="number" value={activeTerminal.config.fiscal?.typeConfigs?.[type as NCFType]?.batchSize || 100} onChange={(e) => handleUpdateActiveConfig('fiscal.typeConfigs', type, { ...(activeTerminal.config.fiscal?.typeConfigs?.[type as NCFType] || {}), batchSize: parseInt(e.target.value) })} className="w-full p-3 rounded-xl bg-white border font-bold text-sm" />
                                    </div>
                                 ))}
                              </div>
                           </div>
                        )}

                     </div>
                  </div>
               ) : (
                  <div className="h-full flex items-center justify-center text-slate-400 font-bold italic">Selecciona una terminal para configurar</div>
               )}
            </div>
         </div>

         {showConflictModal && (
            <div className="fixed inset-0 z-[100] bg-slate-900/80 backdrop-blur-sm flex items-center justify-center p-6 animate-in fade-in">
               <div className="bg-white rounded-[2.5rem] w-full max-w-sm shadow-2xl p-10 text-center animate-in zoom-in-95">
                  <ShieldAlert size={48} className="text-orange-600 mx-auto mb-4" />
                  <h3 className="text-xl font-black mb-2">Conflicto de Jerarquía</h3>
                  <p className="text-sm text-slate-500 mb-6">La terminal '{showConflictModal}' ya es Maestra. ¿Transferir el mando?</p>
                  <button onClick={confirmMasterTransfer} className="w-full py-4 bg-orange-600 text-white rounded-2xl font-black mb-3 shadow-lg">Transferir Rol</button>
                  <button onClick={() => setShowConflictModal(null)} className="w-full py-4 bg-slate-100 text-slate-500 rounded-2xl font-bold">Cancelar</button>
               </div>
            </div>
         )}
      </div>
   );
};

export default TerminalSettings;
