import { markSettingsReturnQa, markSettingsReturnV3Failure, measureSettingsReturnQa } from '../settingsReturnQaTrace';
import {canViewTicketHistory} from '../utils/ticketHistoryPermission';
import {LegacyFiscalCheckoutAttempt} from '../services/fiscal/LegacyFiscalCheckoutAttempt';
import {compileDispatchCheckoutSource,dispatchCatalogueView,dispatchTrackingOptions,type DispatchCheckoutAuthority} from '../services/dispatch/DispatchCheckoutSource';
import {dispatchCommercialSource,dispatchPaymentIntents} from '../services/db/CompanyDispatchEscrowStore';
import {synchronizeNativeCompanyDispatch} from '../services/dispatch/CompanyDispatchRuntime';
import { describeV3Error } from '../utils/v3ErrorMessages';
import { assertStandaloneV3TariffFxLines, convertV3TariffPrice, isV3UsdTariff } from '../services/sync/LargeMasterSyncV3TariffFx';
import { describePresentationError } from '../utils/presentationErrorMessages';
import { describeFiscalCheckoutFailure } from '../utils/fiscalCheckoutErrorMessages';
import { alternativeWarehouseForLines } from '../utils/warehouseScope';
import { stableCheckoutAttemptId } from '../utils/checkoutAttemptIdentity';
import { recordCheckoutTrace } from '../services/audit/CheckoutTrace';
import { scopedWarehousesForStore } from '../utils/warehouseScope';
import {v3RetainedLineFingerprint} from '../services/sync/LargeMasterSyncV3StockAuthority';
import {assertTrackingOperationReceipt,type TrackingScope} from '../services/db/TrackingCheckoutOperation';
import {dbAdapter} from '../services/db';
import {durableOutboxRepository} from '../services/sync/DurableOutboxRepository';
import {loadV3TrackingOptions} from '../services/tracking/V3TrackingProvider';
import {trackingSelectionsForCart} from '../services/tracking/TrackingLine';
import InteractionProgress,{yieldInteractionPaint,type InteractionProgressHandle} from './InteractionProgress';
import {readTableFiscalSaleContext} from '../services/fiscal/OfflineTableFiscalCheckout';
import {tableFiscalSourceDigest,type TableFiscalSaleContext} from '../services/fiscal/OfflineFiscalLease';
import {fiscalWorkflowScopeKey} from '../services/fiscal/FiscalWorkflowV2Types';
import {isInventoryPresentationEligible,assertInventoryPresentationEligible} from '../services/inventoryPresentations/eligibility';
import {createPresentationRuntime,presentationAuthority,readPreparedSalePresentation,readSalePresentation,readSalePresentationBarcode,readVerifiedSalePresentation,type PresentationRuntime,type SalePresentationPreview} from '../services/inventoryPresentations/runtime';
import {presentationFormatSnapshot,presentationBaseQuantity,presentationUnitPrice,type InventoryPresentationMaster} from '../services/inventoryPresentations/contract';
import {normalizePresentationDraft,presentationInventoryQuantity,resizeInventoryPresentationLine,presentationSelectorDTO,assertInventoryPresentationReturnAllowed} from '../services/inventoryPresentations/selection';
import {prepareFiscalFormatRuntime} from '../services/fiscal/FiscalWorkflowV2FormatRuntime';
import {createUuid} from '../utils/uuid';
import {assertFiscalWorkflowCheckoutReplay,readFiscalWorkflowLocalScope} from '../services/fiscal/FiscalWorkflowCheckoutReplay';
import { subscribeFiscalWorkflowCapability } from '../services/fiscal/FiscalWorkflowV2Capability';
import { fiscalClockConfirmed, notifyOfflineFiscalReserveDegraded, reconcileNow, subscribeFiscalReconciliation } from '../services/fiscal/OfflineFiscalReconciliation';
import { fiscalWorkflowV2Client } from '../services/fiscal/FiscalWorkflowV2Client';
import { recoverCommittedOrdinaryFiscalAttempt, retirePreparedOrdinaryFiscalAttempt } from '../services/fiscal/OrdinaryOfflineFiscalReconciliation';
import type {FiscalWorkflowCheckoutV2, OfflineFiscalPaymentEvidence} from '../services/fiscal/FiscalWorkflowV2Types';
import { localTenderSnapshot, recoverableLocalTenders, sameLocalTenderSnapshot } from '../services/fiscal/LocalOfflinePaymentEvidence';
import { explicitTerminalFiscalEnvironment } from '../utils/terminalConfigSnapshot';
import {collectClosedTransactionIds,selectPendingSessionTransactions} from '../services/sync/ClosedTransactionMembership';
import {reservationInvoiceId,reservationAdvancePayment,validateV3ReservationPricing,assertV3ReservationLines} from '../services/sync/LargeMasterSyncV3ReservationAuthority';
import type {V3RecoveredReservation} from '../services/sync/LargeMasterSyncV3ReservationRecovery';
import {requiresProductStockAvailability} from '../utils/productStockPolicy';
import ArticleFormatSelector from './ArticleFormatSelector';
import InventoryPresentationDialogHost, { createInventoryPresentationPicker } from './InventoryPresentationDialogHost';
import { formatsEnabled, assertFormatsPostingClosed } from '../services/articleFormats/activation';
import { resolveFormatBarcode, formatPrice, toBaseQuantity } from '../services/articleFormats/domain';
import { addFormatLine, formatStockDemand, routeQuickFormat, baseCodeFormat, skuForFormatVariant, formatVariantForSku, assertOriginalSaleForFormatReturn } from '../services/articleFormats/cart';
import type { ArticleFormat } from '../services/articleFormats/contract';
import { buildPosCategoryIdentity, reconcileBoundV3PosCategories } from '../utils/posCategoryIdentity';
import V3CatalogArticleWarning from './V3CatalogArticleWarning';
import type { V3ArticleDiagnostic } from '../services/sync/LargeMasterSyncV3OperationalCatalog';
import { formatQuantity, terminalQuantityPresentation } from '../utils/quantityPresentation';
import { resolveSaleScales, assertCurrentScaleContext } from '../services/ScalePreferences';
import { sameWeightPresentation, displayWeightQuantity, displayWeightPrice, canonicalWeightQuantity, weightLineLabel } from '../utils/scaleWeight';
import { isWeightedProduct, assertWeightedCodeInput } from '../utils/weightedProduct';
import { type V3OperationalCategory } from '../services/sync/LargeMasterSyncV3Categories';
import { recordCheckoutDiagnostic, setCheckoutCaptureContext } from '../services/CheckoutDiagnostics';
import { freezeCount, freezePhase } from '../diagnostics/freezeCounters';
import { markWebviewProfileNavigation } from '../diagnostics/webviewProfileMarks';
import { getTableLatencyQaState, subscribeTableLatencyQa, tableLatencyQaEnabled, tableLatencyQaMark } from '../diagnostics/tableLatencyQa';
import { catalogViewportWindow } from '../utils/catalogViewportWindow';
import { MobilePosNavigation } from './MobilePosNavigation';
import React, { useState, useMemo, useEffect, useLayoutEffect, useRef, useCallback, useSyncExternalStore } from 'react';
import { Capacitor } from '@capacitor/core';
import {
   Search, Trash2, MoreVertical,
   CreditCard, User, Tag, Grid, Save,
   Settings, Users, History, Wallet,
   UserPlus, PlusCircle, X, Percent, ArrowLeft, ChevronLeft, ChevronRight,
   Scale as ScaleIcon, PauseCircle, LogOut, Minus, Plus, Edit3,
   ArrowRightLeft, Globe, DollarSign, Split,
   ChevronDown, Check, AlertCircle, Layers,
   ShoppingBag, ScanBarcode, ArrowRight, Clock, Camera, AlertTriangle, BrushCleaning,
   MessageSquare, PlayCircle, Download, Lock, ArrowUpRight,
   UserCheck, StickyNote, Inbox, Printer, QrCode, Box, Package, MapPin,
   RefreshCw, Layout, ChefHat, Building2, ClipboardCheck, Undo2


} from 'lucide-react';
import { Html5Qrcode } from "html5-qrcode";
import {
   BusinessConfig, User as UserType, RoleDefinition,
   DeviceRole, DeviceFormFactor, DeviceOrientation,
   Customer, Product, CartItem, Transaction, ParkedTicket, Warehouse, NCFType, FiscalDocumentCode,
   PaymentEntry, Table, Reservation, ZReport, Room, Permission, ProductPrice, RedeemedCouponRef, ProductVariant,
   OrderServiceType, CashMovement
} from '../types';
import { hasProductPromotion } from '../utils/promotionEngine';
import { getDefaultFiscalProvider, getEffectiveFiscalComplianceConfig, getFiscalCheckoutReserveIssue, getFiscalReserveAlert, isTerminalFiscalReceiptRequired, mapElectronicFiscalCodeToLegacy, resolveSaleFiscalCode, resolveCreditNoteFiscalCode } from '../utils/fiscal/fiscalHelpers';
import UnifiedPaymentModal, {type LocalPaymentConfirmation, type PaymentEffectsFence, type ValidateCheckoutTenders} from './PaymentModal';
import {
   evaluateCreditSupervisorGate,
   paymentEntryIsCxCCredit,
   sumCreditPaymentsBase
} from '../utils/creditRules';
import TicketOptionsModal from './TicketOptionsModal';
import CartItemOptionsModal from './CartItemOptionsModal';
import TableSellerModal from './TableSellerModal';
import SalesOperatorIdentity from './SalesOperatorIdentity';
import { resetCompletedSaleDiscount } from '../utils/checkoutDiscountLifecycle';
import { preserveCartItemCommercialFields, resolveCartItemEditCapabilities } from '../utils/cartItemEditPermissions';
import ProductVariantSelector from './ProductVariantSelector';
import { resolveVariantSalesPrice } from '../utils/variantSalesPrice';
import ScaleModal from './ScaleModal';
import GlobalDiscountModal from './GlobalDiscountModal';
import LoyaltyScanModal from './LoyaltyScanModal';
import TrackingSelectionModal from './TrackingSelectionModal';
import { db } from '../utils/db';
import { validateTerminalDocument } from '../utils/validation';
import { isSessionExpired } from '../utils/session';
import { FiscalRangeDGII } from '../types';
import { parseScaleBarcode } from '../utils/barcodeParser';
import { createPosSearchEnterHandler } from '../utils/posSearchEnter';
import { attachSalesScannerFocus, focusSalesScannerInput } from '../utils/globalBarcodeCapture';
import { transactionService } from '../services/transactionService';
import { resolveTerminalDocumentSeriesId, validateTerminalSeries } from '../utils/seriesValidation';
import { applyPromotions } from '../utils/promotionEngine';
import { calculatePointsEarned, getPrimaryLoyaltyCard } from '../utils/loyaltyEngine';
import { getEffectiveLoyaltyConfig, subscribeErpLoyaltyBindingStore } from '../utils/loyaltyConfigAuthority';
import { couponService } from '../utils/couponService';
import { resolveScannedCouponCode } from '../utils/couponScan';
import { shouldRouteInvoiceScan } from '../utils/invoiceScan';
import { parkedTicketBelongsToTable } from '../utils/parkedTicketTableMembership';
import { assignTableSeller, getTableSellerId, hasPaidTableFraction } from '../utils/tableSellerAssignment';
import { sortTableAccountsForDisplay } from '../utils/tableAccountPresentation';
import { calculateInventoryDeductions, resolveInventoryConsumptionMode, transferStockToCommitted } from '../utils/inventoryEngine';
import { useSupervisorAuth } from '../hooks/useSupervisorAuth';
import { calculateSalesCommission } from '../utils/userSalesPolicy';
import SupervisorModal from './SupervisorModal';
import { HandheldPOSHeader, HandheldCartSummary } from './HandheldPOSChrome';
import { usesHandheldSalePresentation } from '../utils/handheldPresentation';
import './handheldPOS.css';
import { useIsMobile } from '../hooks/useIsMobile';
import { useBottomSafeOffset } from '../hooks/useBottomSafeOffset';
import MobileConfigModal from './MobileConfigModal';
import PromoBottomSheet from './PromoBottomSheet';
import { backgroundSyncManager, SyncState } from '../services/sync/BackgroundSyncManager';
import { syncManager } from '../services/sync/SyncManager';
import { isSyncFeatureEnabled } from '../services/sync/SyncFeatureFlags';
import ProductTableSupermarket from './ProductTableSupermarket';
import SupermarketTicketSummary from './SupermarketTicketSummary';
import { FiscalStatusBadge, SyncStatusBadge, TicketStatusControls, TicketTotalStatusRow } from './POSStatusIndicators';
import BarcodeScannerModal from './BarcodeScannerModal';
import { playScanFeedbackSound, type SalesScanFeedback } from '../utils/scanFeedbackSound';
import { printCashMovementReceipt, printComanda, printPrecuenta } from '../utils/printer';
import { canStepCartQuantity, isValidCartQuantity, isValidCartQuantityTransition } from '../utils/cartQuantity';
import ModifierModal from './ModifierModal';
import { productHasRestaurantConfiguration, resolveRestaurantProductConfig } from '../utils/restaurantProductConfig';
import { shouldBlockTableMapForDirectSale } from '../utils/restaurantNavigation';
import { canRecoverDirectSale, isDirectSaleParkedTicket } from '../utils/directSaleParkedTickets';
import { rememberClosedRestaurantOrder } from '../utils/tableTicketIntegrity';
import { visorSync } from '../utils/visorSync';
import { isCustomerDisplaySurface, maybeAutoLaunchCustomerDisplay } from '../utils/customerDisplay';
import ProductQuickActions from './ProductQuickActions';
import ActionGrid from './ActionGrid';
import VirtualKeyboard from './VirtualKeyboard';
import NumericKeypad from './NumericKeypad';
import SafetyGateModal from './SafetyGateModal';
import { printReservation } from '../utils/printer';
import MobileCartButton from './MobileCartButton';
import {
   beginPosInteraction,
   beginDestinationInteraction,
   commitInteractionDestination,
   expectInteractionDestination,
   finishInteraction,
   observeDestinationAttempt,
   expectInteractionRender,
   getLatestPosInteraction,
   markInteractionStage,
   markInteractionStateUpdate,
   markRenderEnd,
   markRenderStart,
   measureInteractionStage,
   PosInteractionTrace,
} from '../utils/interactionPerformance';
import {
   buildTransactionCustomerSnapshot,
   calculateTaxBreakdownFromItems,
   calculateUncoveredServiceChargeBase,
   calculateLineFiscalValuesForTransaction,
   consolidateTaxBreakdownForDisplay,
   formatTaxLineLabel,
   freezeAuthoritativeLineFiscalAmounts,
   resolveEffectiveTaxIds,
} from '../utils/fiscalBreakdown';
import { formatCurrency } from '../utils/format';
import { persistStandaloneRefundTransaction, persistStandaloneSaleHistory } from '../services/localRefundPersistence';
import { setLargeMasterSyncV3CriticalOperation } from '../services/sync/LargeMasterSyncV3OperationGate';
import { V3OperationalUIQueue, V3OperationalUILifetime, assertV3UIContext, authorizeV3UIContext } from './v3OperationalUIQueue';
import { resolveCustomerImageSrc, resolveProductImageSrc } from '../utils/entityImage';
import { getWarehouseScopedNumber, resolveProductActiveWarehouseIds } from '../utils/masterIdentity';
import { buildTransactionSettlementFields } from '../utils/paymentSettlement';
import { isFullyPaidParkedTicket, isPaymentFractionPlanCurrent, retainCurrentPaymentFractionPlan, createPaymentFractionPartProof, paymentFractionPlanFingerprint } from '../utils/paymentFractions';
import SplitTicketModal from './SplitTicketModal';
import { getTerminalSnapshotSellers, resolveTerminalSellerName } from '../utils/terminalSnapshotSellers';
import { productIdentityCandidates, productReferenceCandidates, resolveOperationalProductId } from '../utils/productReferences';
import { resolveKdsBaseUrl } from '../utils/kdsRouting';
import {
   confirmUberEatsPosInvoice,
   fetchUberEatsOrderDraft,
   fetchUberEatsPendingOrders,
   resolveUberEatsPosContext,
   type UberEatsPendingOrder,
   type UberEatsPosDraft,
} from '../services/uberEatsPosService';
import {
   consignmentSyncService,
   type ErpConsignment,
   type ErpConsignmentLine,
} from '../services/sync/ConsignmentSyncService';
import { resolveDeviceRoleValue } from '../utils/deviceRoleHelpers';
import { resolveMobileOrderTakerActions } from '../utils/orderTakerPolicy';
import { resolveTerminalDeviceProfile } from '../utils/deviceProfile';
import { shouldApplyRestaurantServiceCharge } from '../utils/orderServiceType';
import OrderServiceTypeDialog from './OrderServiceTypeDialog';
import OrderServiceTypeButton from './OrderServiceTypeButton';
import { resolveAppliedServiceTaxPolicy } from '../utils/serviceTaxPolicy';
import { normalizeProductionOutputMode, resolveProductionOutputTargets } from '../utils/productionOutputMode';
import { isClientTerminalMode, resolveValidatedOperationalApiUrl } from '../utils/masterOperationalApi';
import {
   dispatchLegacyLanMutation,
   persistLegacyLanMutationCompletion,
   validateLegacySuccessResponse,
   type LegacyLanMutationReceipt,
} from '../services/sync/LegacyLanMutationTransport';
import ProductionRoutingAssignmentModal, {
   type ProductionRoutingPromptArea,
   type ProductionRoutingPromptItem,
} from './ProductionRoutingAssignmentModal';
import {
   applyProductionAreaAssignments,
   selectProductionRoutingStrategy,
   shouldRefreshClientProductionRouting,
} from '../utils/productionRoutingAssignment';
import {
   comparePosProducts,
   readableTextColor,
   resolveClassificationActive,
   resolveClassificationColor,
   resolveClassificationSortOrder,
} from '../utils/posCatalogPresentation';
import { resolvePosCategoryGridPosition } from '../utils/posCategoryGrid';
import { resolvePosTableHeaderLabel } from '../utils/posTableHeader';
import {
   detectCameraAvailability,
   shouldUseDesktopSearchClearAction,
   type CameraAvailability,
} from '../utils/cameraCapability';
import {
   canReverseRestaurantDraftWithoutApproval,
   hasKitchenDispatchEvidence,
   markRestaurantLinesCommitted,
   requiresRestaurantReductionApproval,
} from '../utils/restaurantHotReversal';
import {
   buildProductionDispatchItems,
   createProductionDispatchIntent,
   dispatchProductionOrder,
   retryPendingProductionOrders,
} from '../services/restaurant/ProductionOrderDispatcher';

// ... existing imports

const clearCartSubtotalization = (items: CartItem[]): CartItem[] => items.map(item => {
   const nextItem = { ...item };
   delete nextItem.subtotalizedAt;
   delete nextItem.subtotalizedBy;
   return nextItem;
});

export type AccountItemActionRequest = {
   requestId: string;
   ticketId: string;
   cartId: string;
   action: 'ADJUST' | 'RETURN';
};

export interface V3OperationalPOSBoundary {
   tariffId: string;
   categories?: readonly V3OperationalCategory[];
   search(query: string, categoryId?: string | null, categoryKeys?: { ids: readonly string[]; aliases: readonly string[] }): Promise<void>;
   resolveCode(code: string): Promise<import('../services/sync/LargeMasterSyncV3OperationalSession').V3CodeMatch | null>;
   resolvePresentationProduct?(itemId: string): Promise<Product | null>;
   canAddCatalogItem?(): boolean;
   validate(lines: CartItem[], reference?: import('../services/sync/LargeMasterSyncV3RetainedCheckout').V3RetainedReference, trace?: PosInteractionTrace): Promise<void>;
   validateCheckout?: V3OperationalPOSBoundary['validate'];
   completedReservation?(source: Reservation,lines: CartItem[],customerId?: string): Promise<Transaction | null>;
   expireReservation?(id: string): Promise<boolean>;
   restoreReservation?(id: string): Promise<V3RecoveredReservation>;
   restoreRetainedTicket?(
      id: string,
      assertAuthorized: (ticket: ParkedTicket) => void,
   ): Promise<import('../services/sync/LargeMasterSyncV3DirectTicketSource').V3DirectTicketRestoration>;
   updateRetainedTicket?(id: string, ticket?: ParkedTicket): Promise<void>;
   waitingTickets?(tickets: ParkedTicket[]): Promise<ParkedTicket[]>;
   changeTariff(tariffId: string, canReprice?: () => boolean): void | Promise<void>;
   /** Moves restored/older cart lines to the live stock authority without touching agreed prices. */
   reanchor?(lines: CartItem[]): Promise<CartItem[] | null>;
   /** Live inventory generation, used to detect stale cart stamps without extra reads. */
   liveInventory?: { syncId: string; syncVersion: number; inventoryVersion: number; inventoryCursor: string };
}

export interface POSInterfaceProps {
   v3Operational?: V3OperationalPOSBoundary;
   readCartItemErpAvailableStock?: (itemId: string) => number | undefined;
   catalogSearchProducts?: Product[];
   catalogArticleDiagnostics?: V3ArticleDiagnostic[];
   config: BusinessConfig;
   currentUser: UserType;
   roles: RoleDefinition[];
   users: UserType[];
   customers: Customer[];
   products: Product[];
   onUpdateProducts: (products: Product[]) => void;
   warehouses: Warehouse[];
   cart: CartItem[];
   transactions: Transaction[];
   zReports: ZReport[];
   closedHistoryIds?: ReadonlySet<string>;
   onUpdateCart: React.Dispatch<React.SetStateAction<CartItem[]>>;
   getDirectSaleOperatorId?: () => string | undefined;
   getDirectSaleDraftId?: () => string | undefined;
   getDirectSaleOwnerId?: () => string | null | undefined;
   onDirectSaleRestored?: (ticket: ParkedTicket, retainedCheckpointId?: string) => void;
   selectedCustomer: Customer | null;
   onSelectCustomer: (customer: Customer | null) => void;
   parkedTickets: ParkedTicket[];
   onUpdateParkedTickets: (
      tickets: ParkedTicket[],
      options?: {
         deferRemote?: boolean;
         reason?: 'cart_changed' | 'debounced' | 'explicit' | 'customer_assigned';
         changedTicketId?: string;
      },
   ) => void | Promise<void>;
   onTableOrderSaved?: (table: Table, ticket: ParkedTicket) => void | Promise<void>;
   onSelectTableAccount?: (ticket: ParkedTicket) => void | Promise<void>;
   onTableOrderClosed?: (table: Table, closedOrderId?: string, remainingTickets?: ParkedTicket[]) => void | Promise<void>;
   onLogout: () => void;
   onExitApplication?: () => void;
   onOpenSettings: (initialView?: string, initialData?: any) => void;
   onOpenAttendance: () => void;
   onOpenCustomers: () => void;
   onOpenHistory: () => void;
   onOpenInvoiceActions: (scanValue: string) => void;
   onOpenFinance: (initialCashMovementType?: 'IN' | 'OUT' | 'X_REPORT') => void;
   onRegisterCashMovement?: (type: 'IN' | 'OUT', amount: number, reason: string) => CashMovement | void | Promise<CashMovement | void>;
   onOpenZReport?: () => void;
   onOpenInventoryTracking: (productId?: string) => void;
   onOpenAudit?: () => void;
   onOpenTableMap?: () => void | Promise<void>;
   onOpenAgenda?: () => void;
   onTransactionComplete: (txn: Transaction) => void | Promise<void>;
   onRecoveredFiscalTransaction?: (txn: Transaction) => void;
   onAddCustomer: (customer: Customer) => void;
   onUpdateConfig: (newConfig: BusinessConfig) => void;
   onAuditLogsMirror?: (log: NonNullable<BusinessConfig['auditLogs']>[number]) => void;
   activeTerminalId: string;
   activeTable?: Table | null;
   accountItemActionRequest?: AccountItemActionRequest | null;
   onAccountItemActionHandled?: (requestId: string) => void;
   onClearActiveTable?: () => void;
   onUpdateActiveTableGuests?: (guests: number) => void;
   onKioskPay?: () => void;
   internalSequences?: any[];
   rooms?: Room[];
   productPrices?: ProductPrice[];
   /** Ignore catalog taps briefly after table navigation so a queued second
    * touch cannot land on the newly exposed product grid. */
   suppressProductInputUntilMs?: number;
}

const EMPTY_PRODUCT_PRICES: ProductPrice[] = [];
const CATALOG_OVERSCAN_ROWS = 1;

type ProductionAreaConfig = {
   id: string;
   name?: string;
   nombre?: string;
   modo_salida?: 'KDS' | 'PRINTER' | 'AMBOS' | string;
   target_terminal_id?: string;
   target_terminal_name?: string;
   kds_host?: string;
   kds_port?: string | number;
   kds_warning_minutes?: number | string;
   kds_critical_minutes?: number | string;
   printer_id?: string;
   printerId?: string;
   printer_ip?: string;
};

type KdsDispatchMeta = {
   areaId: string;
   orderId: string;
   itemIds: string[];
};

type ProductionRoutingPromptDecision =
   | { kind: 'ASSIGN'; assignments: Record<string, string> }
   | { kind: 'SKIP' }
   | { kind: 'CANCEL' };

type ProductionRoutingPromptState = {
   items: ProductionRoutingPromptItem[];
   areas: ProductionRoutingPromptArea[];
};

type ProductionDispatchOutcome = 'DISPATCHED' | 'CONTINUE_WITHOUT_DISPATCH' | 'CANCELLED';

const buildModifierSignature = (modifiers?: unknown[]): string => {
   if (!Array.isArray(modifiers) || modifiers.length === 0) return '';
   return modifiers.map((modifier) => String(modifier ?? '')).sort().join('|');
};

const normalizeBooleanSetting = (value: unknown): boolean | undefined => {
   if (typeof value === 'boolean') return value;
   if (typeof value === 'number') return value === 1;
   if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (['1', 'true', 'yes', 'si', 'sí', 'on'].includes(normalized)) return true;
      if (['0', 'false', 'no', 'off', ''].includes(normalized)) return false;
   }
   return undefined;
};

const resolveConsignmentDownloadEnabled = (config: Record<string, unknown> | null | undefined): boolean => {
   const operational = config || {};
   return Boolean(
      normalizeBooleanSetting(operational.recibir_consignaciones) ??
      normalizeBooleanSetting(operational.receiveConsignments) ??
      normalizeBooleanSetting(operational.receive_consignments) ??
      normalizeBooleanSetting(operational.descargar_consignaciones) ??
      normalizeBooleanSetting(operational.descargarConsignaciones) ??
      normalizeBooleanSetting(operational.downloadConsignments) ??
      normalizeBooleanSetting(operational.enableConsignments) ??
      false
   );
};

const normalizeViewMode = (value: unknown): string => {
   const normalized = String(value || '').trim().toUpperCase().replace(/[\s_-]+/g, '_');
   if (!normalized) return '';
   if (normalized === 'POS' || normalized === 'STANDARD') return 'RETAIL';
   if (normalized === 'RETAIL_MODE') return 'RETAIL';
   return normalized;
};

const isRetailViewMode = (value: unknown): boolean => normalizeViewMode(value) === 'RETAIL';

const postJournaledKdsJson = async (
   url: string,
   payload: unknown,
   operation: string,
   timeoutMs = 5000,
): Promise<LegacyLanMutationReceipt<any>> => {
   return dispatchLegacyLanMutation<any>({
      url,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs,
      operation,
      validateResponse: validateLegacySuccessResponse,
   });
};

const getConsignmentDocumentNo = (consignment: ErpConsignment): string =>
   String(consignment.documentNo || consignment.document_no || consignment.documentNumber || consignment.document_number || consignment.number || consignment.code || consignment.id || '').trim();

const getConsignmentCustomerName = (consignment: ErpConsignment): string => {
   const source = consignment as Record<string, any>;
   const customer = source.customer || source.client || source.account || source.third_party || source.thirdParty;
   return String(
      consignment.customerName
      || consignment.customer_name
      || source.clientName
      || source.client_name
      || source.customer_full_name
      || source.customerFullName
      || source.customer_display_name
      || source.customerDisplayName
      || source.partyName
      || source.party_name
      || customer?.name
      || customer?.fullName
      || customer?.full_name
      || customer?.displayName
      || customer?.display_name
      || ''
   ).trim();
};

const getConsignmentLines = (consignment: ErpConsignment): ErpConsignmentLine[] => {
   const source = consignment as Record<string, any>;
   const lines = Array.isArray(consignment.lines) ? consignment.lines
      : Array.isArray(consignment.items) ? consignment.items
      : Array.isArray(source.details) ? source.details
      : Array.isArray(source.lines_detail) ? source.lines_detail
      : Array.isArray(source.line_items) ? source.line_items
      : Array.isArray(source.lineItems) ? source.lineItems
      : Array.isArray(source.consignment_lines) ? source.consignment_lines
      : Array.isArray(source.consignmentLines) ? source.consignmentLines
      : Array.isArray(source.document_lines) ? source.document_lines
      : Array.isArray(source.documentLines) ? source.documentLines
      : Array.isArray(source.products) ? source.products
      : Array.isArray(source.articles) ? source.articles
      : [];
   return Array.isArray(lines) ? lines : [];
};

const getConsignmentLineProductName = (line: ErpConsignmentLine): string =>
   String(line.name || line.description || (line as any).productName || (line as any).product_name || (line as any).itemName || (line as any).item_name || (line as any).product?.name || (line as any).item?.name || line.sku || line.productId || line.product_id || line.id || 'Artículo').trim();

const getConsignmentLineQuantity = (line: ErpConsignmentLine): number => {
   const source = line as Record<string, unknown>;
   const candidates = [
      source.quantity_open,
      source.quantityOpen,
      source.availableQuantity,
      source.available_quantity,
      source.open_quantity,
      source.openQuantity,
      source.qty_open,
      source.qtyOpen,
      source.quantity_total,
      source.quantityTotal,
      line.quantity,
      line.qty,
   ];

   for (const candidate of candidates) {
      const quantity = Number(candidate);
      if (Number.isFinite(quantity) && quantity > 0) return quantity;
   }

   return 1;
};

const getConsignmentLinePrice = (line: ErpConsignmentLine, fallbackPrice: number): number => {
   const value = Number(line.unitPrice ?? line.unit_price ?? (line as any).salePrice ?? (line as any).sale_price ?? (line as any).price_unit ?? line.price ?? fallbackPrice);
   return Number.isFinite(value) && value >= 0 ? value : fallbackPrice;
};

const getConsignmentTicketFields = (items: CartItem[]): Pick<Transaction, 'consignmentId' | 'consignmentDocumentNo' | 'consignmentLineId'> => {
   const item = items.find(line => line.consignmentId && line.consignmentLineId);
   return {
      consignmentId: item?.consignmentId,
      consignmentDocumentNo: item?.consignmentDocumentNo,
      consignmentLineId: item?.consignmentLineId,
   };
};

const readConsignmentSyncKeys = (): Set<string> => {
   try {
      return new Set(JSON.parse(localStorage.getItem('clic_consignment_sync_keys_v1') || '[]'));
   } catch {
      return new Set();
   }
};

const saveConsignmentSyncKeys = (keys: Set<string>): void => {
   try {
      localStorage.setItem('clic_consignment_sync_keys_v1', JSON.stringify(Array.from(keys).slice(-500)));
   } catch {
      // Local idempotency cache is best-effort; ERP still receives idempotencyKey.
   }
};

const resolveProductionAreaId = (item: any): string => {
   const restaurantConfig = resolveRestaurantProductConfig(item);
   const direct =
      item?.production_area_id
      || item?.productionAreaId
      || item?.productionAreaID
      || item?.productionArea
      || item?.restaurantConfig?.production_area_id
      || restaurantConfig.production_area_id
      || item?.metadata?.production_area_id
      || item?.metadata?.productionAreaId;
   return String(direct || '').trim();
};

const normalizeKdsIdentity = (value: unknown): string => String(value ?? '').trim().toLowerCase();

const collectKdsProductKeys = (item: any): string[] => {
   const keys = [
      item?.id,
      item?.productId,
      item?.product_id,
      item?.producto_id,
      item?.sourceProductId,
      item?.erpProductId,
      item?.operationalProductId,
      item?.sku,
      item?.code,
      item?.barcode,
      item?.variantSku,
      item?.metadata?.productId,
      item?.metadata?.sourceProductId,
      item?.metadata?.erpProductId,
   ];

   return Array.from(new Set(keys.map(normalizeKdsIdentity).filter(Boolean)));
};

const collectProductionAreaAssignedProductKeys = (area: ProductionAreaConfig): string[] => {
   const source = area as any;
   const rawLists = [
      source.productIds,
      source.product_ids,
      source.assignedProductIds,
      source.assigned_product_ids,
      source.products,
      source.items,
   ].filter(Boolean);
   const keys: string[] = [];

   rawLists.forEach((rawList) => {
      const list = Array.isArray(rawList) ? rawList : [rawList];
      list.forEach((entry) => {
         if (entry && typeof entry === 'object') {
            keys.push(...collectKdsProductKeys(entry));
            return;
         }
         const normalized = normalizeKdsIdentity(entry);
         if (normalized) keys.push(normalized);
      });
   });

   return Array.from(new Set(keys));
};

const buildProductionAreaResolver = (productionAreas: ProductionAreaConfig[], products: Product[]) => {
   const areaById = new Map(productionAreas.map(area => [String(area.id), area]));
   const productKeyToAreaId = new Map<string, string>();

   const assignKeysToArea = (keys: string[], areaId?: string) => {
      const normalizedAreaId = String(areaId || '').trim();
      if (!normalizedAreaId || !areaById.has(normalizedAreaId)) return;
      keys.forEach((key) => {
         if (!key || productKeyToAreaId.has(key)) return;
         productKeyToAreaId.set(key, normalizedAreaId);
      });
   };

   products.forEach((product) => {
      assignKeysToArea(collectKdsProductKeys(product), resolveProductionAreaId(product));
   });

   productionAreas.forEach((area) => {
      assignKeysToArea(collectProductionAreaAssignedProductKeys(area), area.id);
   });

   return (item: any): string => {
      const directAreaId = resolveProductionAreaId(item);
      if (directAreaId && areaById.has(directAreaId)) return directAreaId;

      const mappedAreaId = collectKdsProductKeys(item)
         .map((key) => productKeyToAreaId.get(key))
         .find((areaId): areaId is string => Boolean(areaId && areaById.has(areaId)));
      return mappedAreaId || directAreaId;
   };
};

const getCartDispatchKey = (item: CartItem): string => item.cartId || `${item.id}:${item.name}`;

const buildKdsItemIds = (orderId: string, areaId: string, item: CartItem, index: number): string[] => {
   const rawId = item.cartId || `${item.id}-${index}`;
   const nativeItemId = String(rawId).startsWith(orderId) ? String(rawId) : `${orderId}_${rawId}_${index}`;
   const serverItemId = `${orderId}_${areaId}_${rawId}_${index}`;
   return Array.from(new Set([serverItemId, nativeItemId]));
};

const isKdsReturnedCartItem = (item?: Partial<CartItem> | null): boolean => {
   const status = String((item as any)?.kdsStatus || '').trim().toUpperCase();
   return status === 'DEVUELTO' || Boolean((item as any)?.kdsReturnedAt);
};

const isKdsPendingCartItem = (item?: Partial<CartItem> | null): boolean => {
   const status = String((item as any)?.kdsStatus || '').trim().toUpperCase();
   return status === 'PENDIENTE' || status === 'PENDING' || status === 'RETRY_PENDING';
};

const isKitchenDispatchedCartItem = (item?: Partial<CartItem> | null): boolean => {
   return hasKitchenDispatchEvidence(item);
};

const buildKdsDispatchItems = (items: CartItem[], areaId?: string) => items.map((item, index) => ({
   id: item.cartId || `${item.id}-${index}`,
   producto_id: item.id,
   productId: item.id,
   sku: (item as any).sku || (item as any).code || '',
   name: item.name,
   nombre: item.name,
   quantity: Number(item.quantity || 0),
   cantidad: Number(item.quantity || 0),
   modifiers: Array.isArray(item.modifiers) ? item.modifiers : [],
   modificadores: Array.isArray(item.modifiers) ? item.modifiers : [],
   note: item.note || '',
   production_area_id: areaId || resolveProductionAreaId(item),
   estado_cocina: 'PENDIENTE',
   variantInfo: item.variantInfo || '',
}));

const normalizeKdsMinutes = (value: unknown, fallback: number): number => {
   const parsed = Number(value);
   if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
   return Math.max(1, Math.floor(parsed));
};

const queuePendingKdsDispatch = async (payload: Record<string, unknown>) => {
   try {
      const existing = await db.get('kdsDispatchQueue' as any).catch(() => []) as any;
      const queue = Array.isArray(existing) ? existing : [];
      const payloadRecord = (payload?.payload || {}) as Record<string, any>;
      const orderId = String(payloadRecord.orderId || payload.orderId || '').trim();
      const areaId = String(payload.areaId || payloadRecord.area?.id || '').trim();
      const cartIds = Array.isArray(payload.cartIds)
         ? payload.cartIds.map((id) => String(id)).filter(Boolean)
         : [];
      const duplicateIndex = queue.findIndex((entry: any) => {
         if (entry?.status === 'SENT') return false;
         const entryPayload = entry?.payload || {};
         const sameOrder = String(entryPayload.orderId || entry.orderId || '').trim() === orderId;
         const sameArea = String(entry.areaId || entryPayload.area?.id || '').trim() === areaId;
         const entryCartIds = Array.isArray(entry.cartIds) ? entry.cartIds.map((id: unknown) => String(id)).filter(Boolean) : [];
         const sameItems = cartIds.length > 0 && entryCartIds.length === cartIds.length && cartIds.every((id) => entryCartIds.includes(id));
         return sameOrder && sameArea && (sameItems || cartIds.length === 0);
      });
      const nextEntry = {
         id: duplicateIndex >= 0 ? queue[duplicateIndex].id : `kdsq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
         status: 'PENDING',
         attempts: duplicateIndex >= 0 ? Number(queue[duplicateIndex].attempts || 0) : 0,
         createdAt: duplicateIndex >= 0 ? queue[duplicateIndex].createdAt : new Date().toISOString(),
         updatedAt: new Date().toISOString(),
         ...payload,
      };
      const nextQueue = duplicateIndex >= 0
         ? queue.map((entry: any, index: number) => index === duplicateIndex ? nextEntry : entry)
         : [...queue, nextEntry];
      await db.save('kdsDispatchQueue' as any, [
         ...nextQueue,
      ]);
   } catch (error) {
      console.warn('No se pudo guardar la comanda KDS pendiente:', error);
   }
};

const productSalesIdentityKey = (product: Product): string => {
   const operationalId = resolveOperationalProductId(product);
   if (operationalId) return `op:${operationalId}`;

   const normalizedId = String(product.id || '').trim().toLowerCase();
   const identityCandidate = productIdentityCandidates(product)
      .map((value) => String(value || '').trim().toLowerCase())
      .find((value) => value && value !== normalizedId);
   if (identityCandidate) return `identity:${identityCandidate}`;

   const barcode = typeof product.barcode === 'string' ? product.barcode.trim().toLowerCase() : '';
   if (barcode) return `barcode:${barcode}`;

   const sku = typeof (product as any).sku === 'string' ? (product as any).sku.trim().toLowerCase() : '';
   if (sku) return `sku:${sku}`;

   const code = typeof (product as any).code === 'string' ? (product as any).code.trim().toLowerCase() : '';
   if (code) return `code:${code}`;

   const name = typeof product.name === 'string' ? product.name.trim().toLowerCase() : '';
   const category = typeof product.category === 'string' ? product.category.trim().toLowerCase() : '';
   if (name) return `namecat:${name}::${category}`;

   return `id:${String(product.id || '').trim().toLowerCase()}`;
};

const productLineIdentityKey = (product: Product, price: number): string =>
   `${productSalesIdentityKey(product)}::${Number(price || 0).toFixed(6)}`;

const isSeedCatalogProduct = (product: Product): boolean => {
   const id = String(product.id || '').trim().toLowerCase();
   return /^prod-\d+$/.test(id) || /^p\d+$/.test(id) || /^f\d+$/.test(id);
};

const productBusinessKeys = (product: Product): string[] => {
   const keys = new Set<string>();
   const addKey = (prefix: string, value: unknown) => {
      const normalized = normalizeSearchToken(value);
      if (normalized) keys.add(`${prefix}:${normalized}`);
   };

   addKey('barcode', product.barcode);
   addKey('barcode', (product as any).barcode_2);
   addKey('barcode', (product as any).barcode2);
   addKey('barcode', (product as any).barcode_3);
   addKey('barcode', (product as any).barcode3);

   if (Array.isArray((product as any).barcodes)) {
      for (const barcodeEntry of (product as any).barcodes) {
         if (barcodeEntry && typeof barcodeEntry === 'object' && !Array.isArray(barcodeEntry)) {
            addKey('barcode', (barcodeEntry as any).barcode);
            addKey('barcode', (barcodeEntry as any).code);
            addKey('barcode', (barcodeEntry as any).value);
         } else {
            addKey('barcode', barcodeEntry);
         }
      }
   }

   const sku = typeof (product as any).sku === 'string' ? (product as any).sku.trim().toLowerCase() : '';
   const code = typeof (product as any).code === 'string' ? (product as any).code.trim().toLowerCase() : '';
   const itemCode = typeof (product as any).item_code === 'string' ? (product as any).item_code.trim().toLowerCase() : '';
   const name = typeof product.name === 'string' ? product.name.trim().toLowerCase() : '';
   const category = typeof product.category === 'string' ? product.category.trim().toLowerCase() : '';

   if (sku) keys.add(`sku:${sku}`);
   if (code) keys.add(`code:${code}`);
   if (itemCode) keys.add(`item_code:${itemCode}`);
   if (name) keys.add(`namecat:${name}::${category}`);
   addKey('description', (product as any).description);
   addKey('description', (product as any).descripcion);
   addKey('reference', (product as any).reference);
   addKey('reference', (product as any).referencia);
   addKey('reference', (product as any).external_reference);

   return Array.from(keys);
};

const productSalesIdentityKeys = (product: Product): string[] => {
   const keys = new Set<string>();
   const addKey = (prefix: string, value: unknown) => {
      const normalized = normalizeSearchToken(value);
      if (normalized) keys.add(`${prefix}:${normalized}`);
   };

   productBusinessKeys(product).forEach((key) => keys.add(key));
   productReferenceCandidates(product).forEach((value) => addKey('reference', value));
   productIdentityCandidates(product).forEach((value) => addKey('identity', value));
   addKey('operational', resolveOperationalProductId(product));
   addKey('id', product.id);

   if (keys.size === 0) {
      keys.add(productSalesIdentityKey(product));
   }

   return Array.from(keys);
};

const scoreProductForSales = (product: Product, warehouses: Warehouse[]): number => {
   const activeWarehouses = resolveProductActiveWarehouseIds(product, warehouses).length;
   const stockBalanceCount = Object.keys(product.stockBalances || {}).length;
   const updatedAtScore = new Date((product as any).updatedAt || (product as any).createdAt || 0).getTime() || 0;
   const seedPenalty = isSeedCatalogProduct(product) ? -50_000 : 0;

   return (
      seedPenalty +
      activeWarehouses * 1000 +
      stockBalanceCount * 100 +
      (product.is_sellable !== false ? 10 : 0) +
      (Number.isFinite(Number(product.price)) ? 1 : 0) +
      updatedAtScore / 1_000_000_000_000
   );
};

const buildCartDigest = (items: CartItem[] = []): string =>
   items
      .map((item) =>
         [
            item.cartId || item.id || '',
            Number(item.quantity || 0),
            Number(item.price || 0),
            (item.modifiers || []).join('|'),
            item.orderNumber || '',
            item.salespersonId || '',
            item.tableDisplayLabel || ''
         ].join(':')
      )
      .join('||');

function RetailSearchDropdown({ picker, children }: {
   picker: ReturnType<typeof createInventoryPresentationPicker>;
   children: React.ReactNode;
}) {
   const selected = useSyncExternalStore(picker.subscribe, picker.getSnapshot, picker.getSnapshot);
   return selected ? null : children;
}

const extractFirstNumberToken = (value?: unknown): string => {
   const match = String(value || '').match(/\d+/);
   return match ? match[0] : '';
};

const formatCompactLocationNumber = (value: string): string =>
   value.replace(/^\d+$/, token => token.padStart(2, '0'));

const buildTableContextLabels = (table?: Partial<Table> | null, rooms: Room[] = []) => {
   const tableName = String(table?.nombre || table?.name || '').trim();
   if (!tableName) {
      return {
         tableLabel: '',
         roomLabel: '',
         compactLabel: ''
      };
   }

   const room = table?.roomId
      ? rooms.find(candidate => String(candidate.id) === String(table.roomId))
      : undefined;
   const roomLabel = String(room?.nombre || room?.name || '').trim();
   const roomNumber = extractFirstNumberToken(roomLabel);
   const tableNumber = extractFirstNumberToken(tableName);
   const compactLabel = roomNumber && tableNumber
      ? `${formatCompactLocationNumber(roomNumber)}-${formatCompactLocationNumber(tableNumber)}`
      : roomLabel
         ? `${roomLabel} - ${tableName}`
         : tableName;

   return {
      tableLabel: tableName,
      roomLabel,
      compactLabel
   };
};

const readCartOrderNumber = (items: CartItem[] = []): string | undefined =>
   items
      .map(item => String(item.orderNumber || '').trim())
      .find(Boolean);

const normalizeOrderNumberSettings = (settings: any) => {
   const nextNumber = Math.max(1, Math.floor(Number(settings?.nextNumber || 1)));
   const padding = Math.max(0, Math.min(10, Math.floor(Number(settings?.padding ?? 3))));
   return {
      enabled: Boolean(settings?.enabled),
      nextNumber,
      prefix: String(settings?.prefix || '').trim(),
      padding,
   };
};

const formatOrderNumber = (settings: ReturnType<typeof normalizeOrderNumberSettings>): string => {
   const numeric = String(settings.nextNumber).padStart(settings.padding, '0');
   return `${settings.prefix}${numeric}`;
};

const PRODUCT_GRAPHIC_TONES = [
   { backgroundColor: '#dbeafe', borderColor: '#bfdbfe', color: '#1e3a8a' },
   { backgroundColor: '#d1fae5', borderColor: '#a7f3d0', color: '#064e3b' },
   { backgroundColor: '#ffe4e6', borderColor: '#fecdd3', color: '#881337' },
   { backgroundColor: '#ffedd5', borderColor: '#fed7aa', color: '#7c2d12' },
   { backgroundColor: '#cffafe', borderColor: '#a5f3fc', color: '#164e63' },
   { backgroundColor: '#fef3c7', borderColor: '#fde68a', color: '#78350f' },
];

const resolveProductGraphicTone = (product: Product): React.CSSProperties => {
   const seed = String(product.category || product.name || product.id || '');
   const index = Array.from(seed).reduce((total, character) => total + character.charCodeAt(0), 0) % PRODUCT_GRAPHIC_TONES.length;
   return PRODUCT_GRAPHIC_TONES[index];
};

interface ProductGridCardProps {
   product: Product;
   usesSupermarketLayout: boolean;
   usesExpandedCatalog: boolean;
   isMobile: boolean;
   compactHandheld?: boolean;
   showProductImages: boolean;
   baseCurrencySymbol: string;
   isProductWarehouseBlockedForSale: (product: Product) => boolean;
   getTerminalWarehouseName: () => string;
   getProductPrice: (product: Product) => number;
   isProductOutOfStock: (product: Product) => boolean;
   hasPromotionForProduct: (product: Product) => boolean;
   onProductClick: (product: Product) => void;
   onOpenPromotion: (product: Product) => void;
   onProductTouchStart: (product: Product, clientX: number, clientY: number) => void;
   onProductTouchMove: (clientX: number, clientY: number) => void;
   onProductTouchEnd: () => void;
   onProductContextMenu: (product: Product, event: React.MouseEvent<HTMLDivElement>) => void;
}

const ProductGridCard = React.memo(({
   product,
   usesSupermarketLayout,
   usesExpandedCatalog,
   isMobile,
   showProductImages,
   compactHandheld = false,
   baseCurrencySymbol,
   isProductWarehouseBlockedForSale,
   getTerminalWarehouseName,
   getProductPrice,
   isProductOutOfStock,
   hasPromotionForProduct,
   onProductClick,
   onOpenPromotion,
   onProductTouchStart,
   onProductTouchMove,
   onProductTouchEnd,
   onProductContextMenu,
}: ProductGridCardProps) => {
   freezeCount('CATALOG_CARD_RENDER_COUNT');
   const productName = product.name || '';
   const isWeighted = isWeightedProduct(product);
   const hasVariants = (product.variants || []).length > 0 || (product.attributes || []).length > 0;
   const isCompactMobileCard = isMobile && !usesExpandedCatalog;
   const warehouseSaleBlocked = isProductWarehouseBlockedForSale(product);
   const outOfStock = isProductOutOfStock(product);
   const imageSrc = showProductImages ? resolveProductImageSrc(product) : '';
   const hasPromotion = hasPromotionForProduct(product);
   const price = product.tariffConversion?.sourceUnitPrice ?? getProductPrice(product);
   const currencySymbol = product.tariffConversion ? 'US$' : baseCurrencySymbol;
   const graphicTone = resolveProductGraphicTone(product);
   const graphicNameSize = productName.length > 34
      ? 'text-[1.05rem]'
      : productName.length > 20
         ? 'text-[1.2rem]'
         : 'text-[1.4rem]';

   const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
      const touch = e.touches[0];
      if (!touch) return;
      onProductTouchStart(product, touch.clientX, touch.clientY);
   }, [onProductTouchStart, product]);

   const handleTouchMove = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
      const touch = e.touches[0];
      if (!touch) return;
      onProductTouchMove(touch.clientX, touch.clientY);
   }, [onProductTouchMove]);

   const handlePromoClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
      e.stopPropagation();
      onOpenPromotion(product);
   }, [onOpenPromotion, product]);

   return (
      <div
         title={
            warehouseSaleBlocked
               ? `No vendible en ${getTerminalWarehouseName()}: habilite este artículo en el almacén de ventas de esta caja (ERP).`
               : undefined
         }
         role={compactHandheld ? 'button' : undefined}
         tabIndex={compactHandheld ? 0 : undefined}
         aria-label={compactHandheld ? `${productName}, ${currencySymbol}${price.toFixed(2)}${outOfStock ? ', sin stock' : ''}${warehouseSaleBlocked ? ', sin almacén en esta caja' : ''}` : undefined}
         onKeyDown={compactHandheld ? (event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onProductClick(product); }
         } : undefined}
         onClick={() => onProductClick(product)}
         onContextMenu={(event) => onProductContextMenu(product, event)}
         onTouchStart={handleTouchStart}
         onTouchMove={handleTouchMove}
         onTouchEnd={onProductTouchEnd}
         onTouchCancel={onProductTouchEnd}
         style={{ touchAction: 'manipulation', contentVisibility: 'auto', containIntrinsicSize: compactHandheld ? '98px' : '214px' }}
         className={`pos-product-card ${compactHandheld ? 'handheld-product-card' : ''} w-full min-w-0 bg-white dark:bg-slate-800 dark:border-slate-700 border border-gray-100 transition-all group relative overflow-hidden ${
            warehouseSaleBlocked
               ? 'cursor-not-allowed opacity-[0.82] saturate-[0.72] ring-1 ring-inset ring-amber-300/50 dark:ring-amber-800/45 border-amber-100/90 dark:border-amber-900/30'
               : 'cursor-pointer hover:border-purple-300 hover:-translate-y-1 active:scale-95'
         } ${showProductImages
            ? usesSupermarketLayout
               ? 'rounded-[1.75rem] p-3.5 shadow-[0_10px_26px_rgba(15,23,42,0.08)] min-h-[230px] grid grid-rows-[60%_40%]'
               : usesExpandedCatalog
                  ? 'h-full min-h-0 rounded-[1.4rem] p-2.5 shadow-[0_1px_6px_rgba(15,23,42,0.06)] grid grid-rows-[52%_48%]'
                  : isCompactMobileCard
                     ? `rounded-[1.5rem] p-2.5 min-h-[194px] shadow-sm flex flex-col ${warehouseSaleBlocked ? '' : 'hover:shadow-xl'}`
                     : `rounded-[2rem] p-3 min-h-[214px] shadow-sm flex flex-col ${warehouseSaleBlocked ? '' : 'hover:shadow-xl'}`
            : usesExpandedCatalog
               ? 'h-full min-h-0 rounded-[1.4rem] p-2.5 shadow-[0_1px_6px_rgba(15,23,42,0.06)] flex flex-col'
               : isCompactMobileCard
                  ? `rounded-[1.4rem] p-2.5 min-h-[148px] shadow-sm flex flex-col ${warehouseSaleBlocked ? '' : 'hover:shadow-xl'}`
                  : `rounded-[1.6rem] p-3 min-h-[166px] shadow-sm flex flex-col ${warehouseSaleBlocked ? '' : 'hover:shadow-xl'}`}`}
      >
         {compactHandheld ? <>
            <div className="handheld-product-top">
               <span className="handheld-product-icon">{imageSrc ? <img src={imageSrc} alt="" loading="lazy" decoding="async" /> : <ShoppingBag size={20} />}</span>
               {outOfStock && <span className="handheld-stock-label">Sin stock</span>}
               {isWeighted && <ScaleIcon size={16} aria-label="Producto por peso" />}
               {!isWeighted && hasVariants && <Layers size={16} aria-label="Tiene variantes" />}
            </div>
            <h3 className="handheld-product-name">{productName}</h3>
            <div className="handheld-product-price"><strong>{currencySymbol}{price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong><span aria-hidden="true">+</span></div>
            {hasPromotion && <button type="button" className="handheld-promotion" onClick={(event) => { event.stopPropagation(); onOpenPromotion(product); }}>Ver oferta</button>}
            {warehouseSaleBlocked && <span className="handheld-warehouse-label">Sin almacén en esta caja</span>}
         </> : <>
         {showProductImages && (
            <div className={`w-full min-w-0 ${usesSupermarketLayout ? 'h-full rounded-[1.35rem] mb-0 p-2.5' : usesExpandedCatalog ? 'h-full rounded-[1.1rem] mb-0 p-1.5' : isCompactMobileCard ? 'h-[6.75rem] rounded-[1.15rem] mb-1.5 p-2' : 'h-28 md:h-32 rounded-[1.5rem] mb-2.5'} bg-gray-50 dark:bg-slate-800 overflow-hidden relative flex items-center justify-center`}>
               {imageSrc ? <img src={imageSrc} loading="lazy" decoding="async" className={`w-full h-full ${usesSupermarketLayout || usesExpandedCatalog || isCompactMobileCard ? 'object-contain' : 'object-cover object-center'}`} /> : <div className="w-full h-full flex items-center justify-center text-gray-200 dark:text-slate-700"><Grid size={usesSupermarketLayout ? 56 : 48} strokeWidth={1} /></div>}

               {isWeighted && (
                  <div className="absolute top-2 left-2 bg-emerald-500 text-white p-1.5 rounded-lg shadow-lg z-10 animate-in zoom-in-50" title="Requiere Balanza">
                     <ScaleIcon size={14} strokeWidth={3} />
                  </div>
               )}
               {!isWeighted && hasVariants && (
                  <div className="absolute top-2 left-2 bg-blue-600 text-white p-1.5 rounded-lg shadow-lg z-10 animate-in zoom-in-50" title="Tiene Variantes">
                     <Layers size={14} strokeWidth={3} />
                  </div>
               )}

               {hasPromotion && (
                  <div
                     className="absolute top-0 right-0 cursor-pointer z-20"
                     onClick={handlePromoClick}
                  >
                     <div className="whitespace-nowrap bg-red-500 text-white text-[10px] font-black px-2 py-1 rounded-bl-xl shadow-md flex items-center gap-1 animate-in slide-in-from-top-2 hover:bg-red-600 transition-colors">
                        <Tag size={10} className="fill-white" />
                        <span>OFERTA</span>
                     </div>
                  </div>
               )}
               {outOfStock && (
                  <div className="absolute top-0 right-0 z-20 pointer-events-none">
                     <div className="whitespace-nowrap bg-rose-600 text-white text-[10px] font-black px-2 py-1 rounded-bl-xl shadow-md flex items-center gap-1">
                        <AlertTriangle size={10} strokeWidth={3} />
                        <span>SIN STOCK</span>
                     </div>
                  </div>
               )}
            </div>
         )}

         {!showProductImages && (
            <div
               className={`relative flex shrink-0 items-center justify-center overflow-hidden border text-center ${isCompactMobileCard ? 'h-[74px] rounded-[1rem] px-3 py-2' : 'h-[92px] rounded-[1.15rem] px-4 py-3'}`}
               style={graphicTone}
            >
               <h3 className={`max-w-full break-words font-black uppercase leading-[1.05] line-clamp-3 ${graphicNameSize}`}>
                  {productName}
               </h3>
               {isWeighted && (
                  <div className="absolute left-2 top-2 rounded-lg bg-emerald-500 p-1.5 text-white shadow-md" title="Requiere Balanza">
                     <ScaleIcon size={14} strokeWidth={3} />
                  </div>
               )}
               {!isWeighted && hasVariants && (
                  <div className="absolute left-2 top-2 rounded-lg bg-blue-600 p-1.5 text-white shadow-md" title="Tiene Variantes">
                     <Layers size={14} strokeWidth={3} />
                  </div>
               )}
            </div>
         )}

         {!showProductImages && hasPromotion && (
            <div
               className="absolute top-0 right-0 cursor-pointer z-20"
               onClick={handlePromoClick}
            >
               <div className="whitespace-nowrap bg-red-500 text-white text-[10px] font-black px-3 py-1.5 rounded-bl-2xl shadow-sm flex items-center gap-1 hover:bg-red-600 transition-colors">
                  <Tag size={12} className="fill-white" />
                  <span>OFERTA</span>
               </div>
            </div>
         )}
         {!showProductImages && outOfStock && (
            <div className="absolute top-0 right-0 z-20 pointer-events-none">
               <div className="whitespace-nowrap bg-rose-600 text-white text-[10px] font-black px-3 py-1.5 rounded-bl-2xl shadow-sm flex items-center gap-1">
                  <AlertTriangle size={12} strokeWidth={3} />
                  <span>SIN STOCK</span>
               </div>
            </div>
         )}
         <div className={`w-full min-w-0 flex flex-col ${showProductImages
            ? usesExpandedCatalog
               ? 'min-h-0 h-full pt-1.5 justify-between'
               : usesSupermarketLayout
                  ? 'flex-1 gap-1 pt-1.5'
                  : isCompactMobileCard
                     ? 'flex-1 justify-between gap-1 pt-0.5'
                     : 'flex-1 justify-between gap-2 pt-1'
            : 'min-h-0 flex-1 justify-end gap-1 pt-2'}`}>
            <div className={usesSupermarketLayout ? 'space-y-1.5' : usesExpandedCatalog ? 'space-y-1' : isCompactMobileCard ? 'space-y-0.5' : 'space-y-1.5'}>
               <span className={`block font-black text-purple-500 uppercase opacity-70 line-clamp-1 ${usesSupermarketLayout ? 'text-[11px]' : usesExpandedCatalog ? 'text-[9px]' : isCompactMobileCard ? 'text-[10px]' : 'text-[9px]'}`}>{product.category}</span>
               {showProductImages && (
                  <h3 className={`pos-product-name font-black text-gray-800 dark:text-white leading-[1.08] truncate tracking-[-0.02em] ${usesSupermarketLayout ? 'text-[1.22rem] min-h-[1.35rem]' : usesExpandedCatalog ? 'text-[1.05rem] min-h-[1.15rem]' : isCompactMobileCard ? 'text-[1.16rem] min-h-[1.3rem]' : 'text-[1rem] min-h-[1.15rem]'}`}>{product.name}</h3>
               )}
            </div>
            <div className={`${showProductImages
               ? usesSupermarketLayout
                  ? 'mt-0 pt-0'
                  : usesExpandedCatalog
                     ? 'mt-0.5 pt-0.5 border-t border-gray-100 dark:border-slate-700'
                     : 'mt-auto pt-1.5 border-t border-gray-50 dark:border-slate-700'
               : 'pt-0'}`}>
               <span className={`font-black text-gray-900 dark:text-white leading-none ${showProductImages
                  ? usesSupermarketLayout
                     ? 'text-[1.78rem]'
                     : usesExpandedCatalog
                        ? 'text-[1.3rem]'
                        : isCompactMobileCard
                           ? 'text-[1.4rem]'
                           : 'text-lg'
                  : usesExpandedCatalog
                     ? 'text-[1.42rem]'
                     : isCompactMobileCard
                        ? 'text-[1.3rem]'
                        : 'text-[1.5rem]'}`}>{currencySymbol}{price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
            </div>
         </div>
         {warehouseSaleBlocked && (
            <div
               className="pointer-events-none absolute inset-x-0 bottom-0 z-[25] flex justify-center px-2 pb-2 pt-10 bg-gradient-to-t from-slate-900/10 to-transparent dark:from-black/25 rounded-b-[1.5rem]"
               aria-hidden
            >
               <span className="inline-flex max-w-[calc(100%-0.5rem)] items-center gap-1 truncate rounded-lg bg-amber-600 px-2 py-1 text-center text-[9px] font-black uppercase tracking-wide text-white shadow-md">
                  <MapPin size={10} strokeWidth={3} className="shrink-0 opacity-95" />
                  Sin almacén en esta caja
               </span>
            </div>
         )}
         </>}
      </div>
   );
});

ProductGridCard.displayName = 'ProductGridCard';

type RecoverableOrderEntry =
   | { kind: 'RESERVATION'; reservation: Reservation }
   | { kind: 'UBER_EATS'; order: UberEatsPendingOrder };

const normalizeSearchToken = (value: unknown): string =>
   typeof value === 'string' ? value.trim().toLowerCase() : value != null ? String(value).trim().toLowerCase() : '';

const resolveActiveTariffPrice = (
   product: Product,
   activeTokens: ReadonlySet<string>,
   productPriceIndex: Map<string, number>
): number | null => {
   const productTokens = new Set(
      [
         product.id,
         resolveOperationalProductId(product),
         ...productIdentityCandidates(product),
      ]
         .map(normalizeSearchToken)
         .filter(Boolean)
   );

   for (const productToken of productTokens) {
      for (const activeToken of activeTokens) {
         const indexedPrice = productPriceIndex.get(`${productToken}::${activeToken}`);
         if (typeof indexedPrice === 'number' && Number.isFinite(indexedPrice)) {
            return indexedPrice;
         }
      }
   }

   const matchedEntry = (product.tariffs || []).find((entry: any) => {
      const entryTokens = [
         entry?.tariffId,
         entry?.tariff_id,
         entry?.id,
         entry?.code,
         entry?.tariffCode,
         entry?.tariff_code,
      ]
         .map(normalizeSearchToken)
         .filter(Boolean);

      return entryTokens.some((token) => activeTokens.has(token));
   });

   const tariffPrice = matchedEntry?.price;
   return typeof tariffPrice === 'number' && Number.isFinite(tariffPrice) ? tariffPrice : null;
};

type SalesCatalogProductEntry = {
   product: Product;
   displayCategory: string;
   hasActiveTariff: boolean;
   hasErpWarehouse: boolean;
   isSellable: boolean;
   normalizedCategory: string;
   searchText: string;
};

const isUberRecoveredReservation = (reservation: Reservation | null | undefined): boolean =>
   reservation?.sourceChannel === 'UBER_EATS' && Boolean(reservation?.sourceOrderId);

const buildUberRecoveredPayment = (reservation: Reservation, amount: number): PaymentEntry | null => {
   const prepaidPayment = reservation.prepaidPayment;
   if (!prepaidPayment) return null;

   return {
      id: `UBER-${reservation.sourceOrderId || reservation.id}-${Date.now()}`,
      method: prepaidPayment.method,
      methodLabel: prepaidPayment.label,
      amount: Math.max(0, Number(amount || prepaidPayment.amount || 0)),
      timestamp: new Date(),
   };
};

const POSInterface: React.FC<POSInterfaceProps> = ({
   config,
   currentUser,
   products:baseProducts,
   onUpdateProducts,
   roles,
   users,
   customers,
   warehouses,
   cart,
   transactions,
   zReports,
   closedHistoryIds,
   onUpdateCart: onUpdateCartRaw,
   getDirectSaleOperatorId,
   getDirectSaleDraftId,
   getDirectSaleOwnerId,
   onDirectSaleRestored,
   selectedCustomer,
   onSelectCustomer,
   parkedTickets,
   onUpdateParkedTickets,
   onLogout,
   onExitApplication,
   onOpenSettings,
   onOpenAttendance,
   onOpenCustomers,
   onOpenHistory: openHistory,
   onOpenInvoiceActions: openInvoiceActions,
   onOpenFinance,
   onRegisterCashMovement,
   onOpenZReport,
   onOpenInventoryTracking,
   onOpenAudit,
   onOpenTableMap,
   onTableOrderSaved,
   onSelectTableAccount,
   onTableOrderClosed,
   onOpenAgenda,
   onTransactionComplete,
   onRecoveredFiscalTransaction,
   onAddCustomer,
   onUpdateConfig,
   onAuditLogsMirror,
   activeTerminalId,
   activeTable,
   accountItemActionRequest,
   onAccountItemActionHandled,
   onClearActiveTable,
   onUpdateActiveTableGuests,
   onKioskPay,
   internalSequences,
   rooms = [],
   productPrices: externalProductPrices = EMPTY_PRODUCT_PRICES,
   suppressProductInputUntilMs = 0,
   v3Operational,
   readCartItemErpAvailableStock,
   catalogSearchProducts,
   catalogArticleDiagnostics,
}) => {
   const onUpdateCart:typeof onUpdateCartRaw=useCallback(value=>onUpdateCartRaw(previous=>normalizePresentationDraft(typeof value==='function'?value(previous):value)),[onUpdateCartRaw]);
   const presentationConfigRef=useRef(config);presentationConfigRef.current=config;
   const presentationRuntimeRef=useRef<PresentationRuntime|null>(null);
   const presentationPreparationRef = useRef<{ runtime: PresentationRuntime; ready: Promise<boolean>; previewAllowed: boolean } | null>(null);
   const [presentationMasters,setPresentationMasters]=useState<Record<string,InventoryPresentationMaster>>({});
   const [presentationPicker] = useState(createInventoryPresentationPicker);
   const setPresentationSelection = presentationPicker.set;
   const retailSelectionEpoch = useRef(0);
   const retailPresentationSearch = useRef<(() => boolean) | null>(null);
   const [confirmingPresentation, setConfirmingPresentation] = useState(false);
   const [presentationConfirmationMessage, setPresentationConfirmationMessage] = useState('');
   const presentationConfirmation = useRef<object | null>(null);
   const clearPresentationSelection = useCallback(() => {
      if (!presentationPicker.getSnapshot() && !presentationConfirmation.current) return;
      retailPresentationSearch.current = null;
      presentationConfirmation.current = null;
      setConfirmingPresentation(false);
      setPresentationConfirmationMessage('');
      setPresentationSelection(null);
      requestAnimationFrame(() => {
         const receiver = salesScannerReceiverRef.current;
         if (receiver) focusSalesScannerInput(receiver.ownerDocument, receiver);
      });
   }, [presentationPicker, setPresentationSelection]);
   const [presentationError,setPresentationError]=useState<string|null>(null);
   const [presentationRetry,setPresentationRetry]=useState(0);
   const presentationTerminal=config.terminals.find(t=>t.id===activeTerminalId);
   const presentationContextKey=JSON.stringify([presentationTerminal?.config.inventoryScope,presentationTerminal?.config.pricing,presentationTerminal?.config.catalog]);
   const presentationSearchScope = `${activeTerminalId}:${presentationContextKey}`;
   const knownSearchPresentations = useRef<{ scope: string; itemIds: Set<string> }>({
      scope: presentationSearchScope, itemIds: new Set(),
   });

   useEffect(()=>{
      let disposed = false;
      setPresentationMasters({});
      clearPresentationSelection();
      setPresentationError(null);
      presentationRuntimeRef.current = null;
      presentationPreparationRef.current = null;
      if (!v3Operational) return;
      let runtime: PresentationRuntime;
      try {
         runtime = createPresentationRuntime(() => presentationAuthority(presentationConfigRef.current, activeTerminalId));
      } catch (error) {
         setPresentationError(String(error));
         return;
      }
      const ready = runtime.client.prepare().then(() => true).catch(error => {
         if (!disposed && presentationPreparationRef.current?.runtime === runtime) {
            presentationPreparationRef.current.previewAllowed = false;
            setPresentationError(String(error));
         }
         return false;
      });
      presentationPreparationRef.current = { runtime, ready, previewAllowed: true };
      void ready.then(enabled => {
         if (disposed || !enabled) return;
         presentationRuntimeRef.current = runtime;
         setPresentationReadyGeneration(value => value + 1);
         setPresentationError(null);
      });
      return () => {
         disposed = true;
         presentationPreparationRef.current = null;
         runtime.client.cancel();
      };
   },[v3Operational,activeTerminalId,presentationContextKey,presentationRetry,clearPresentationSelection]);
   const [presentationReadyGeneration,setPresentationReadyGeneration]=useState(0);
   const [formatRuntime,setFormatRuntime]=useState<Awaited<ReturnType<typeof prepareFiscalFormatRuntime>>|null>(null);
   const [formatMasters,setFormatMasters]=useState<Record<string,any>>({});
   const [dispatchLocalAuthority,setDispatchLocalAuthority]=useState<DispatchCheckoutAuthority|null>(null);
   const [dispatchLocalRefresh,setDispatchLocalRefresh]=useState(0);
   const dispatchView=useMemo(()=>dispatchCatalogueView(dispatchLocalAuthority,((config.terminals||[]).find(t=>t.id===activeTerminalId)||(config.terminals||[])[0])?.config.inventoryScope?.defaultSalesWarehouseId),[dispatchLocalAuthority,config.terminals,activeTerminalId]);
   const products=useMemo(()=>baseProducts.map(raw=>{const product=isInventoryPresentationEligible(raw)&&presentationMasters[raw.id]?.formats.some(f=>f.active&&f.allowSale&&!f.isBase)?{...raw,inventoryPresentationMaster:presentationMasters[raw.id]}:raw;const formatted=formatMasters[product.id]?{...product,article_formats:formatMasters[product.id].dto,articleFormatVariantSkus:formatMasters[product.id].policy.variant_skus}:product;const master=dispatchView.catalogues[product.id]?.commercialItem;return master?{...formatted,tariffs:master.metadata?.tariffs||formatted.tariffs,...(dispatchView.formats[product.id]?{article_formats:dispatchView.formats[product.id],articleFormatVariantSkus:dispatchView.variantSkus[product.id]}:{})}:formatted;}),[baseProducts,formatMasters,presentationMasters,dispatchView]);
   freezeCount('POS_RENDER_COUNT');
   markRenderStart('POS_INTERACTION_VIEW');
   const tableQa = React.useSyncExternalStore(subscribeTableLatencyQa, getTableLatencyQaState, getTableLatencyQaState);
   const cartEndRef = useRef<HTMLDivElement>(null);
   const posRootRef = useRef<HTMLDivElement>(null);
   const mobileFooterRef = useRef<HTMLDivElement>(null);
   const mobileCartButtonRef = useRef<HTMLButtonElement>(null);
   const desktopActionGridRef = useRef<HTMLDivElement>(null);
   const offlineTablePaymentFenceRef=useRef(false);
   const ticketAutoSyncTimeoutRef = useRef<number | null>(null);
   const ticketAutoSyncFlushRef = useRef<(() => Promise<void>) | null>(null);
   // El guardado automático puede dispararse varias veces antes de que React
   // propague parkedTickets de vuelta como prop. Mantener el último snapshot
   // evita que una pulsación posterior reconstruya la orden con datos viejos.
   const parkedTicketsRef = useRef<ParkedTicket[]>(parkedTickets);
   const [activeDirectV3TicketId, setActiveDirectV3TicketId] = useState<string>();
   const [v3WaitingTickets, setV3WaitingTickets] = useState<ParkedTicket[]>([]);
   useEffect(() => {
      let current = true;
      if (v3Operational?.waitingTickets) void v3Operational.waitingTickets(parkedTickets).then(rows => { if (current) setV3WaitingTickets(rows); })
        .catch(error => { console.warn('V3 waiting source read failed', error); });
      else setV3WaitingTickets([]);
      return () => { current = false; };
   }, [v3Operational, parkedTickets]);
   const previousV3CartCount = useRef(cart.length);
   useEffect(() => {
      if (previousV3CartCount.current > 0 && cart.length === 0) {
         if (activeDirectV3TicketId) void v3Operational?.updateRetainedTicket?.(activeDirectV3TicketId).catch(error => console.warn('V3 retained cancel pending', error));
         setActiveDirectV3TicketId(undefined);
      }
      previousV3CartCount.current = cart.length;
   }, [cart.length, activeDirectV3TicketId, v3Operational]);
   const onUpdateParkedTicketsRef = useRef(onUpdateParkedTickets);
   const onTableOrderSavedRef = useRef(onTableOrderSaved);
   const onTableOrderClosedRef = useRef(onTableOrderClosed);
   const closedTableOrderIdsRef = useRef<Set<string>>(new Set());
   const paymentFinalizationInFlightRef = useRef(false);
   /** When the current finalize started: an attempt that never settles must not lock the box. */
   const paymentFinalizationStartedAtRef = useRef(0);
   const PAYMENT_FINALIZATION_STALE_MS = 45_000;
   const activeAddTraceRef = useRef<PosInteractionTrace | null>(null);
   const checkoutTraceRef = useRef<PosInteractionTrace | null>(null);
   const paymentModalTraceRef = useRef<PosInteractionTrace | null>(null);
   const searchFilterTraceRef = useRef<PosInteractionTrace | null>(null);
   useLayoutEffect(() => markRenderEnd('POS_INTERACTION_VIEW'));
   const activeTableHydrationRef = useRef<{ key: string; missingTicket: boolean } | null>(null);
   const kdsRetryInFlightRef = useRef(false);
   const productionRoutingPromptResolverRef = useRef<((decision: ProductionRoutingPromptDecision) => void) | null>(null);
   const quickActionTouchTimerRef = useRef<number | null>(null);
   const quickActionTouchStartRef = useRef<{ x: number; y: number; at: number } | null>(null);
   const lastTouchContextMenuAtRef = useRef(0);
   const lastProductTouchAtRef = useRef(0);
   const quickActionOpenedAtRef = useRef(0);
   const [productPrices, setProductPrices] = useState<ProductPrice[]>(externalProductPrices);
   const visiblePresentationProducts=catalogSearchProducts??baseProducts;
   const presentationVisibleKey=visiblePresentationProducts.map(product=>product.id).join('|');
   const catalogProducts = useMemo(()=>(catalogSearchProducts ?? products).map(product=>isInventoryPresentationEligible(product)&&presentationMasters[product.id]?.formats.some(f=>f.active&&f.allowSale&&!f.isBase)?{...product,inventoryPresentationMaster:presentationMasters[product.id]}:product),[catalogSearchProducts,products,presentationMasters]);

   useEffect(() => {
      freezeCount('EFFECT_PRODUCT_PRICES');
      setProductPrices(Array.isArray(externalProductPrices) ? externalProductPrices : []);
   }, [externalProductPrices]);

   useEffect(() => {
      parkedTicketsRef.current = Array.isArray(parkedTickets) ? parkedTickets : [];
   }, [parkedTickets]);

   useEffect(() => {
      onUpdateParkedTicketsRef.current = onUpdateParkedTickets;
      onTableOrderSavedRef.current = onTableOrderSaved;
      onTableOrderClosedRef.current = onTableOrderClosed;
   }, [onUpdateParkedTickets, onTableOrderSaved, onTableOrderClosed]);

   useEffect(() => {
      let cancelled = false;

      const refreshProductPrices = async () => {
         try {
            const fresh = await db.get('productPrices') as ProductPrice[] | null;
            if (!cancelled && Array.isArray(fresh)) {
               setProductPrices(fresh);
            }
         } catch (error) {
            console.warn('⚠️ POSInterface: Could not load productPrices collection:', error);
         }
      };

      void refreshProductPrices();
      window.addEventListener('productPricesUpdated', refreshProductPrices);
      return () => {
         cancelled = true;
         window.removeEventListener('productPricesUpdated', refreshProductPrices);
      };
   }, []);

   const isMaster = useMemo(() => {
      const terminal = config.terminals?.find(t => t.id === activeTerminalId);
      return terminal?.config?.isPrimaryNode === true;
   }, [config.terminals, activeTerminalId]);
   const effectiveSelectedCustomer = useMemo(() => {
      if (!selectedCustomer?.id) return selectedCustomer;
      return customers.find(customer => customer.id === selectedCustomer.id) || selectedCustomer;
   }, [customers, selectedCustomer]);
   const isSelectedCustomerTaxExempt = effectiveSelectedCustomer?.isTaxExempt === true;
   const [quickActionData, setQuickActionData] = useState<{ product: Product; x: number; y: number } | null>(null);
   const [successToast, setSuccessToast] = useState<string | null>(null);
   const [cashMovementModalType, setCashMovementModalType] = useState<'IN' | 'OUT' | null>(null);
   const [cashMovementAmount, setCashMovementAmount] = useState('');
   const [cashMovementReason, setCashMovementReason] = useState('');
   const [isSavingCashMovement, setIsSavingCashMovement] = useState(false);
   const [incomingUberToast, setIncomingUberToast] = useState<{ count: number; displayIds: string[] } | null>(null);
   const knownUberOrderIdsRef = useRef<Set<string>>(new Set());
   const uberOrdersMonitorPrimedRef = useRef(false);

   // --- SAFETY GATE STATE ---
   const [showSafetyGate, setShowSafetyGate] = useState(false);
   const [safetyAction, setSafetyAction] = useState<{ name: string, callback: () => void, isCritical: boolean } | null>(null);

   // --- TICKET TABS STRATEGY STATE ---
   const [rightSidebarTab, setRightSidebarTab] = useState<'CART' | 'ACTIONS'>('CART');
   const [showTaxBreakdown, setShowTaxBreakdown] = useState(false);
   const [compactSearchOpen, setCompactSearchOpen] = useState(false);
   const [orderServiceType, setOrderServiceType] = useState<OrderServiceType>('DINE_IN');
   const [showServiceTypeDialog, setShowServiceTypeDialog] = useState(false);

   const cancelTicketAutoSync = () => {
      if (ticketAutoSyncTimeoutRef.current) {
         window.clearTimeout(ticketAutoSyncTimeoutRef.current);
         ticketAutoSyncTimeoutRef.current = null;
      }
      ticketAutoSyncFlushRef.current = null;
   };

   const triggerSafetyGate = (name: string, callback: () => void) => {
      const isCritical = cart.length > 0 || parkedTickets.length > 0 || (activeTable !== null && activeTable !== undefined);
      setSafetyAction({ name, callback, isCritical });
      setShowSafetyGate(true);
   };

   useEffect(() => {
      if (successToast) {
         const timer = setTimeout(() => setSuccessToast(null), 3000);
         return () => clearTimeout(timer);
      }
   }, [successToast]);

   useEffect(() => {
      if (!incomingUberToast) return;
      const timer = window.setTimeout(() => setIncomingUberToast(null), 6500);
      return () => window.clearTimeout(timer);
   }, [incomingUberToast]);

   useEffect(() => () => {
      if (ticketAutoSyncTimeoutRef.current) {
         window.clearTimeout(ticketAutoSyncTimeoutRef.current);
         ticketAutoSyncTimeoutRef.current = null;
      }
      if (ticketAutoSyncFlushRef.current) {
         void ticketAutoSyncFlushRef.current();
         ticketAutoSyncFlushRef.current = null;
      }
   }, []);

   const activeTerminal = (config.terminals || []).find(t => t.id === activeTerminalId) || (config.terminals || [])[0];
   const quantityPresentation = terminalQuantityPresentation(config, activeTerminalId);
   const activeTerminalConfig = activeTerminal?.config;
   // Only the warehouses of this terminal's store may be assigned from the POS.
   const operatingWarehouses = useMemo(
      () => scopedWarehousesForStore(warehouses, activeTerminalConfig?.erpBinding?.storeId),
      [warehouses, activeTerminalConfig?.erpBinding?.storeId],
   );
   const terminalId = activeTerminal?.id || 'T1';
   const activeTerminalConfigRaw = useMemo<Record<string, unknown>>(
      () => activeTerminalConfig ? (activeTerminalConfig as unknown as Record<string, unknown>) : {},
      [activeTerminalConfig]
   );
   const dispatchProjection=activeTerminalConfigRaw.inventoryDispatch as {contractVersion?:number;mode?:string;phase?:string;revision?:number}|undefined;
   const [dispatchAuthorityError,setDispatchAuthorityError]=useState<string|null>(null);
   const [dispatchAuthorityRetry,setDispatchAuthorityRetry]=useState(0);
   const dispatchPolicyKey=JSON.stringify([terminalId,dispatchProjection?.contractVersion,dispatchProjection?.mode,dispatchProjection?.phase,dispatchProjection?.revision]);
   useEffect(()=>{
      let disposed=false;setDispatchAuthorityError(null);
      if(!dispatchProjection?.contractVersion)return;
      // The producer only installs/fences authority. It never captures payment or
      // treats a config JSON projection as an issued quota/operator grant.
      void synchronizeNativeCompanyDispatch().then(()=>{if(!disposed){setDispatchAuthorityError(null);setDispatchLocalRefresh(value=>value+1);}}).catch(error=>{if(!disposed)setDispatchAuthorityError(/^DISPATCH_[A-Z0-9_]+$/.test(String(error?.message))?error.message:'DISPATCH_AUTHORITY_UNAVAILABLE');});
      return()=>{disposed=true;};
   },[dispatchPolicyKey,dispatchAuthorityRetry]);
   useEffect(()=>{
      let disposed=false;
      void Promise.resolve(dbAdapter.readDispatchActivePoolState?.()).then(state=>state==='WAREHOUSE_DISPATCH'?dbAdapter.readDispatchCheckoutAuthority?.():null).then(value=>{if(!disposed)setDispatchLocalAuthority(value||null);}).catch(()=>{if(!disposed)setDispatchLocalAuthority(null);});
      return()=>{disposed=true;};
   },[dispatchPolicyKey,dispatchLocalRefresh]);
   const activeTableContext = useMemo(
      () => buildTableContextLabels(activeTable, rooms),
      [activeTable, rooms]
   );
   const activeTableHeaderLabel = useMemo(
      () => resolvePosTableHeaderLabel({
         roomName: activeTableContext.roomLabel,
         tableName: activeTableContext.tableLabel,
      }) || activeTableContext.tableLabel,
      [activeTableContext.roomLabel, activeTableContext.tableLabel]
   );
   const activeTableAccounts = useMemo(() => {
      const tableId = String(activeTable?.id || '').trim();
      if (!tableId) return [];
      return sortTableAccountsForDisplay((Array.isArray(parkedTickets) ? parkedTickets : [])
         .filter(ticket => parkedTicketBelongsToTable(ticket, tableId) && !isFullyPaidParkedTicket(ticket)));
   }, [activeTable?.id, parkedTickets]);
   const activeTableAccountIndex = Math.max(
      0,
      activeTableAccounts.findIndex(ticket => String(ticket.id) === String(activeTable?.currentOrderId || ''))
   );
   const activeTableAccount = activeTableAccounts[activeTableAccountIndex];
   const activeTableSellerId = activeTable ? getTableSellerId(parkedTickets, String(activeTable.id)) : undefined;
   const isActiveTableAccountSubtotalized = Boolean(
      activeTableAccount?.items?.some(item => Boolean(item.subtotalizedAt))
   );
   const handleNavigateTableAccount = useCallback((direction: -1 | 1) => {
      if (activeTableAccounts.length < 2 || !onSelectTableAccount) return;
      const nextIndex = (activeTableAccountIndex + direction + activeTableAccounts.length) % activeTableAccounts.length;
      const nextTicket = activeTableAccounts[nextIndex];
      if (!nextTicket) return;

      void ticketAutoSyncFlushRef.current?.();
      activeTableHydrationRef.current = null;
      void Promise.resolve(onSelectTableAccount(nextTicket));
   }, [activeTableAccountIndex, activeTableAccounts, onSelectTableAccount]);
   const renderTableAccountNavigator = () => activeTableAccounts.length > 1 ? (
      <div className={`flex shrink-0 items-center gap-1 rounded-xl border p-1 shadow-sm ${isActiveTableAccountSubtotalized
         ? 'border-violet-300 bg-violet-50'
         : 'border-blue-200 bg-blue-50'
      }`}>
         <button
            type="button"
            onClick={() => handleNavigateTableAccount(-1)}
            className="flex h-7 w-7 items-center justify-center rounded-lg bg-white text-blue-600 shadow-sm hover:bg-blue-100"
            title="Cuenta anterior"
            aria-label="Cuenta anterior"
         >
            <ChevronLeft size={16} strokeWidth={3} />
         </button>
         <span className={`min-w-[108px] text-center text-xs font-black ${isActiveTableAccountSubtotalized ? 'text-violet-800' : 'text-blue-800'}`}>
            <span className="block">Cuenta {activeTableAccountIndex + 1} de {activeTableAccounts.length}</span>
            {isActiveTableAccountSubtotalized && (
               <span className="mt-0.5 block text-[8px] uppercase tracking-[0.14em] text-violet-600">Subtotalizada</span>
            )}
         </span>
         <button
            type="button"
            onClick={() => handleNavigateTableAccount(1)}
            className="flex h-7 w-7 items-center justify-center rounded-lg bg-white text-blue-600 shadow-sm hover:bg-blue-100"
            title="Cuenta siguiente"
            aria-label="Cuenta siguiente"
         >
            <ChevronRight size={16} strokeWidth={3} />
         </button>
      </div>
   ) : null;
   const activeBarTabId = String(activeTable?.barTabId || '').trim();
   const activeBarTabName = String(activeTable?.barTabName || '').trim();
   const markKdsQueueItemsSent = useCallback(async (entry: any) => {
      const payload = entry?.payload || {};
      const orderId = String(payload.orderId || entry?.orderId || '').trim();
      if (!orderId) return;

      const cartIds = new Set(
         (Array.isArray(entry?.cartIds) ? entry.cartIds : [])
            .map((id: unknown) => String(id))
            .filter(Boolean)
      );
      const areaId = String(entry?.areaId || payload?.area?.id || '').trim();
      const shouldMark = (item: CartItem) => {
         const cartKey = getCartDispatchKey(item);
         if (cartIds.size > 0) return cartIds.has(cartKey);
         const sameOrder = String(item.kdsOrderId || '') === orderId;
         const sameArea = !areaId || String(item.kdsAreaId || '') === areaId;
         return sameOrder && sameArea && isKdsPendingCartItem(item);
      };
      const markItems = (items: CartItem[]) => items.map(item => shouldMark(item)
         ? {
            ...item,
            dispatched: true,
            kdsStatus: 'ENVIADO',
            kdsLastError: undefined,
            kdsQueuedAt: undefined,
         } as CartItem
         : item
      );

      const nextTickets = (Array.isArray(parkedTickets) ? parkedTickets : []).map(ticket => {
         if (String(ticket.id) !== orderId) return ticket;
         return { ...ticket, items: markItems(ticket.items || []) };
      });
      await Promise.resolve(onUpdateParkedTickets(nextTickets));

      if (String(activeTable?.currentOrderId || '') === orderId) {
         onUpdateCart(prev => markItems(prev));
      }
   }, [activeTable?.currentOrderId, onUpdateCart, onUpdateParkedTickets, parkedTickets]);

   const retryPendingKdsDispatches = useCallback(async () => {
      if (kdsRetryInFlightRef.current) return;
      kdsRetryInFlightRef.current = true;
      try {
         const results = await retryPendingProductionOrders({
            update: 'KDS_ORDER_UPDATE_RETRY',
            dispatch: 'KDS_ORDER_DISPATCH_RETRY',
         });
         const sent = results.filter(result => result.status === 'SENT');
         for (const result of sent) await markKdsQueueItemsSent(result.intent);
         const sentCount = sent.length;
         if (sentCount > 0) {
            setSuccessToast(`${sentCount} comanda(s) pendiente(s) enviada(s) a cocina`);
         }
      } finally {
         kdsRetryInFlightRef.current = false;
      }
   }, [markKdsQueueItemsSent]);

   useEffect(() => {
      const retry = () => {
         retryPendingKdsDispatches().catch(error => console.warn('[KDS] Reintento de cola falló:', error));
      };
      retry();
      const interval = window.setInterval(retry, 10000);
      window.addEventListener('online', retry);
      window.addEventListener('focus', retry);
      return () => {
         window.clearInterval(interval);
         window.removeEventListener('online', retry);
         window.removeEventListener('focus', retry);
      };
   }, [retryPendingKdsDispatches]);

   const reserveNextOrderNumber = useCallback((): string | undefined => {
      const settings = normalizeOrderNumberSettings(activeTerminalConfig?.operational?.orderNumbers);
      if (!settings.enabled || !activeTerminal?.id) return undefined;

      const orderNumber = formatOrderNumber(settings);
      const nextConfig: BusinessConfig = {
         ...config,
         terminals: (config.terminals || []).map((terminal) => {
            if (terminal.id !== activeTerminal.id) return terminal;

            const terminalConfig = terminal.config;
            const operational = terminalConfig.operational;
            const currentSettings = normalizeOrderNumberSettings(operational.orderNumbers || settings);

            return {
               ...terminal,
               config: {
                  ...terminalConfig,
                  operational: {
                     ...operational,
                     orderNumbers: {
                        ...(operational.orderNumbers || {}),
                        enabled: true,
                        prefix: settings.prefix,
                        padding: settings.padding,
                        nextNumber: Math.max(currentSettings.nextNumber, settings.nextNumber) + 1,
                     },
                  },
               },
            };
         }),
      };

      onUpdateConfig(nextConfig);
      return orderNumber;
   }, [activeTerminal?.id, activeTerminalConfig, config, onUpdateConfig]);

   const applyOrderContextToItems = useCallback((items: CartItem[], orderNumber?: string): CartItem[] => {
      const tableDisplayLabel = activeTableContext.compactLabel || undefined;
      const tableRoomLabel = activeTableContext.roomLabel || undefined;

      return items.map(item => ({
         ...item,
         ...(orderNumber ? { orderNumber: item.orderNumber || orderNumber } : {}),
         ...(tableDisplayLabel ? { tableDisplayLabel } : {}),
         ...(tableRoomLabel ? { tableRoomLabel } : {}),
      }));
   }, [activeTableContext.compactLabel, activeTableContext.roomLabel]);
   const terminalDeliveryAlerts = activeTerminalConfig?.operational?.deliveryAlerts;
   const shouldShowUberToastAlerts = terminalDeliveryAlerts?.showUberEatsToast !== false;
   const shouldAutoOpenUberModal = Boolean(
      terminalDeliveryAlerts?.isDeliveryTerminal && terminalDeliveryAlerts?.autoOpenUberEatsModal
   );
   const productById = useMemo(() => {
      const index = new Map<string, Product>();
      for (const product of products || []) {
         if (product?.id) index.set(product.id, product);
      }
      return index;
   }, [products]);
   const marketplaceProductLookup = useMemo(() => {
      const byReference = new Map<string, Product>();
      const byName = new Map<string, Product>();
      const rankedProducts = [...(catalogProducts || [])].sort(
         (left, right) => scoreProductForSales(right, warehouses) - scoreProductForSales(left, warehouses)
      );

      for (const product of rankedProducts) {
         const tokens = new Set<string>([
            ...productReferenceCandidates(product),
            ...productIdentityCandidates(product),
            resolveOperationalProductId(product),
            product.barcode || '',
            (product as any).sku || '',
            (product as any).code || '',
            (product as any).item_code || '',
         ].map(normalizeSearchToken).filter(Boolean));

         tokens.forEach((token) => {
            if (!byReference.has(token)) {
               byReference.set(token, product);
            }
         });

         const nameKey = normalizeSearchToken(product.name);
         if (nameKey && !byName.has(nameKey)) {
            byName.set(nameKey, product);
         }
      }

      return { byReference, byName };
   }, [catalogProducts, warehouses]);
   const salesUsers = useMemo(() => getTerminalSnapshotSellers(config, terminalId), [config, terminalId]);
   const resolveSalespersonLabel = useCallback((salespersonId?: string | null) => {
      return resolveTerminalSellerName(salespersonId, config, terminalId, users) || 'Vendedor';
   }, [config, terminalId, users]);
   const terminalDisplaySource = activeTerminalConfig?.terminalName || activeTerminalConfig?.stationNumber || terminalId;
   const terminalDisplayLabel = useMemo(() => {
      const normalized = String(terminalDisplaySource || terminalId).trim();
      if (!normalized) return `T-${terminalId}`;
      return /^t-/i.test(normalized) ? normalized.toUpperCase() : `T-${normalized.toUpperCase()}`;
   }, [terminalDisplaySource, terminalId]);
   const defaultSalesWarehouseId = activeTerminalConfig?.inventoryScope?.defaultSalesWarehouseId;
   const uxConfig = {
      showProductImages: true,
      gridDensity: 'COMFORTABLE' as const,
      theme: 'LIGHT' as const,
      quickKeysLayout: 'A' as const,
      viewMode: 'VISUAL' as const,
      ...(activeTerminalConfig?.ux || {}),
   };
   const normalizeScopeKey = useCallback((value: unknown) => {
      return typeof value === 'string' ? value.trim().toLowerCase() : '';
   }, []);
   const categoryLookup = useMemo(() => {
      const posCategories = reconcileBoundV3PosCategories(config.posCategories || [], v3Operational?.categories);
      const identity = buildPosCategoryIdentity(posCategories, config.families || []);
      const aliasToCanonical = identity.aliasToCanonical;
      const canonicalToDisplay = new Map<string, string>();
      const presentationByCanonical = new Map<string, { color?: string; sortOrder: number; isActive: boolean }>();

      const categoryPresentationSources = [
         ...(config.families || []),
         ...posCategories,
      ];
      for (const [index, category] of categoryPresentationSources.entries()) {
         const canonical = identity.canonicalize(category.id || category.code || category.name);
         const displayName = category.name || category.code || category.id;
         if (!canonical || !displayName) continue;

         canonicalToDisplay.set(canonical, displayName);
         presentationByCanonical.set(canonical, {
            color: resolveClassificationColor(category),
            sortOrder: resolveClassificationSortOrder(category, index),
            isActive: resolveClassificationActive(category),
         });
      }

      return { aliasToCanonical, canonicalToDisplay, presentationByCanonical, identity };
   }, [config.families, config.posCategories, normalizeScopeKey, v3Operational?.categories]);
   const canonicalizeCategory = useCallback((value: unknown) => {
      const normalized = normalizeScopeKey(value);
      return categoryLookup.identity.canonicalize(normalized);
   }, [categoryLookup.aliasToCanonical, normalizeScopeKey]);
   const displayCategory = useCallback((value: unknown) => {
      const canonical = canonicalizeCategory(value);
      if (!canonical) return '';
      return categoryLookup.canonicalToDisplay.get(canonical) || (typeof value === 'string' ? value.trim() : canonical);
   }, [canonicalizeCategory, categoryLookup.canonicalToDisplay]);
   const warehouseAliasMap = useMemo(() => {
      const aliasMap = new Map<string, Set<string>>();
      const displayMap = new Map<string, string>();

      const registerWarehouse = (warehouse?: Partial<Warehouse> | null) => {
         if (!warehouse) return;
         const aliases = [warehouse.id, warehouse.code, warehouse.name]
            .map((value) => normalizeScopeKey(value))
            .filter(Boolean);
         if (aliases.length === 0) return;

         const mergedAliases = new Set(aliases);
         aliases.forEach((alias) => {
            const existing = aliasMap.get(alias);
            if (existing) {
               existing.forEach((item) => mergedAliases.add(item));
            }
         });

         aliases.forEach((alias) => {
            aliasMap.set(alias, new Set(mergedAliases));
            if (warehouse.name) {
               displayMap.set(alias, warehouse.name);
            }
         });
      };

      (warehouses || []).forEach(registerWarehouse);
      (activeTerminalConfig?.inventoryScope?.warehouses || []).forEach(registerWarehouse);
      registerWarehouse(activeTerminalConfig?.inventoryScope?.defaultWarehouse as Warehouse | undefined);

      return { aliasMap, displayMap };
   }, [
      warehouses,
      activeTerminalConfig?.inventoryScope?.warehouses,
      activeTerminalConfig?.inventoryScope?.defaultWarehouse,
      normalizeScopeKey
   ]);
   const effectiveWarehouseKeys = useMemo(() => {
      const keys = new Set<string>();
      const addWarehouseValue = (value: unknown) => {
         const normalized = normalizeScopeKey(value);
         if (!normalized) return;
         keys.add(normalized);
         const aliases = warehouseAliasMap.aliasMap.get(normalized);
         aliases?.forEach((alias) => keys.add(alias));
      };

      addWarehouseValue(defaultSalesWarehouseId);
      addWarehouseValue(activeTerminalConfig?.inventoryScope?.defaultWarehouse?.id);
      addWarehouseValue(activeTerminalConfig?.inventoryScope?.defaultWarehouse?.code);
      addWarehouseValue(activeTerminalConfig?.inventoryScope?.defaultWarehouse?.name);
      (activeTerminalConfig?.inventoryScope?.visibleWarehouseIds || []).forEach(addWarehouseValue);

      return keys;
   }, [
      activeTerminalConfig?.inventoryScope?.defaultWarehouse?.code,
      activeTerminalConfig?.inventoryScope?.defaultWarehouse?.id,
      activeTerminalConfig?.inventoryScope?.defaultWarehouse?.name,
      activeTerminalConfig?.inventoryScope?.visibleWarehouseIds,
      defaultSalesWarehouseId,
      normalizeScopeKey,
      warehouseAliasMap.aliasMap
   ]);
   const getTerminalWarehouseName = useCallback(() => {
      for (const key of effectiveWarehouseKeys) {
         const display = warehouseAliasMap.displayMap.get(key);
         if (display) return display;
      }
      return 'Almacén Actual';
   }, [effectiveWarehouseKeys, warehouseAliasMap.displayMap]);
   const productMatchesTerminalWarehouse = useCallback((product: Product) => {
      const activeWarehouses = resolveProductActiveWarehouseIds(product, warehouses)
         .map((warehouseId) => normalizeScopeKey(warehouseId))
         .filter(Boolean);
      if (activeWarehouses.length === 0) return false;
      if (effectiveWarehouseKeys.size === 0) return true;
      return activeWarehouses.some((warehouseId) => effectiveWarehouseKeys.has(warehouseId));
   }, [effectiveWarehouseKeys, normalizeScopeKey, warehouses]);
   /** Tarifa OK en ERP pero almacenes activos no intersectan la caja: se muestra atenuado y no deja vender. */
   const productWarehouseBlockedById = useMemo(() => {
      const index = new Map<string, boolean>();
      for (const product of catalogProducts || []) {
         if (!product?.id) continue;
         index.set(product.id, !productMatchesTerminalWarehouse(product));
      }
      return index;
   }, [productMatchesTerminalWarehouse, catalogProducts]);

   const isProductWarehouseBlockedForSale = useCallback(
      (product: Product) => {
         if (product?.id && productWarehouseBlockedById.has(product.id)) {
            return productWarehouseBlockedById.get(product.id) ?? true;
         }
         return !productMatchesTerminalWarehouse(product);
      },
      [productMatchesTerminalWarehouse, productWarehouseBlockedById]
   );
   const getScopedProductStock = useCallback((product: Product) => {
      if(dispatchLocalAuthority||dispatchProjection?.mode==='WAREHOUSE_DISPATCH')return dispatchView.available[product.id]||0;
      if (defaultSalesWarehouseId) {
         const directDefaultStock = getWarehouseScopedNumber(product.stockBalances || {}, defaultSalesWarehouseId, warehouses, Number.NaN);
         if (Number.isFinite(directDefaultStock)) return directDefaultStock;
      }
      const defaultWarehouse = activeTerminalConfig?.inventoryScope?.defaultWarehouse;
      for (const defaultWarehouseCandidate of [
         defaultWarehouse?.id,
         defaultWarehouse?.code,
         defaultWarehouse?.name,
         (defaultWarehouse as any)?.erpWarehouseId,
         (defaultWarehouse as any)?.inventoryLocalId,
         (defaultWarehouse as any)?.sourceWarehouseId,
      ]) {
         const directDefaultStock = getWarehouseScopedNumber(product.stockBalances || {}, defaultWarehouseCandidate, warehouses, Number.NaN);
         if (Number.isFinite(directDefaultStock)) return directDefaultStock;
      }
      const stockEntries = Object.entries(product.stockBalances || {});
      const matchedEntry = stockEntries.find(([warehouseId]) => effectiveWarehouseKeys.has(normalizeScopeKey(warehouseId)));
      if (matchedEntry) {
         return Number(matchedEntry[1] ?? 0);
      }
      for (const warehouseKey of effectiveWarehouseKeys) {
         const scopedValue = getWarehouseScopedNumber(product.stockBalances || {}, warehouseKey, warehouses, Number.NaN);
         if (Number.isFinite(scopedValue)) return scopedValue;
      }
      return Number(product.stock ?? 0);
   }, [
      dispatchLocalAuthority,dispatchProjection?.mode,dispatchView,
      activeTerminalConfig?.inventoryScope?.defaultWarehouse,
      defaultSalesWarehouseId,
      effectiveWarehouseKeys,
      normalizeScopeKey,
      warehouses,
   ]);
   const isProductOutOfStock = useCallback((product: Product) => {
      if((dispatchLocalAuthority||dispatchProjection?.mode==='WAREHOUSE_DISPATCH')&&(product.type==='SERVICE'||product.isInventoriable===false))return false;
      const trackInventory = product.operationalFlags?.trackInventory ?? config.features?.stockTracking ?? false;
      return Boolean(trackInventory && getScopedProductStock(product) <= 0);
   }, [config.features?.stockTracking, getScopedProductStock,dispatchLocalAuthority,dispatchProjection?.mode]);
   // Terminal scope is configuration authority, even before matching catalog chunks arrive.
   const effectiveAllowedCategorySet = useMemo(() => new Set(
      (activeTerminalConfig?.catalog?.allowedCategories || [])
         .map((category) => canonicalizeCategory(category))
         .filter(Boolean)
   ), [activeTerminalConfig?.catalog?.allowedCategories, canonicalizeCategory]);

   const isRetailMode = isRetailViewMode(
      activeTerminalConfig?.ux?.viewMode ||
      (activeTerminalConfigRaw?.ux as Record<string, unknown> | undefined)?.viewMode ||
      (activeTerminalConfigRaw?.ux as Record<string, unknown> | undefined)?.mode ||
      (activeTerminalConfigRaw?.operational as Record<string, unknown> | undefined)?.viewMode
   );
   const operationalVertical = String(activeTerminalConfig?.operational?.vertical_negocio || '');
   const isRestaurantMode =
      operationalVertical === 'RESTAURANT' ||
      operationalVertical === 'RESTAURANTE' ||
      config.vertical === 'RESTAURANT';
   useEffect(() => { setCheckoutCaptureContext({mode:isRestaurantMode ? 'RESTAURANT' : 'RETAIL'}); }, [isRestaurantMode]);
   const isRestaurantOrderContext = Boolean(
      activeTable && (isRestaurantMode || activeTerminalConfig?.operational?.usa_mesas)
   );

   useEffect(() => {
      if (!(isRestaurantMode || isRetailMode) || !(Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android')) return;
      const androidBridge = (window as Window & {
         ClicPOSAppBridge?: { setKeyboardOverlayMode?: (enabled: boolean) => void };
      }).ClicPOSAppBridge;
      if (typeof androidBridge?.setKeyboardOverlayMode !== 'function') return;

      androidBridge.setKeyboardOverlayMode(true);
      return () => androidBridge.setKeyboardOverlayMode?.(false);
   }, [isRestaurantMode, isRetailMode]);

   const canReceiveConsignments = resolveConsignmentDownloadEnabled(activeTerminalConfig?.operational);
   const showTableMapButton = Boolean(activeTerminalConfig?.operational?.usa_mesas);
   const hideTableExtras = isRestaurantMode && !!activeTable;
   const canParkDirectSale = !activeTable;
   const restaurantActionGridClass = !isRestaurantMode
      ? 'grid-cols-[112px_minmax(0,1fr)]'
      : showTableMapButton
         ? (hideTableExtras ? 'grid-cols-4' : 'grid-cols-5')
         : (hideTableExtras ? 'grid-cols-3' : 'grid-cols-4');
   const reservationPolicy = activeTerminalConfig?.operational?.reservationPolicy || {
      validityDays: 7,
      printCopies: 1,
      requireAdvance: false,
      minimumAdvancePercent: 20
   };

   // --- UX EFFECTS ---
   useEffect(() => {
      if (uxConfig.theme === 'DARK') {
         document.documentElement.classList.add('dark');
      } else {
         document.documentElement.classList.remove('dark');
      }
   }, [uxConfig.theme]);



   // --- DETECT KIOSK / SELF CHECKOUT ---
   const isKioskMode = resolveDeviceRoleValue([
      activeTerminalConfigRaw?.deviceRole,
      activeTerminalConfigRaw?.role,
      activeTerminalConfigRaw?.roleCode,
      activeTerminalConfigRaw?.role_code,
      activeTerminalConfigRaw?.deviceRoleCode,
      activeTerminalConfigRaw?.device_role_code,
      (activeTerminalConfigRaw?.ux as Record<string, unknown> | undefined)?.mode,
      (activeTerminalConfigRaw?.deviceRole as Record<string, unknown> | undefined)?.role_code,
      (activeTerminalConfigRaw?.deviceRole as Record<string, unknown> | undefined)?.device_role_code,
   ], DeviceRole.STANDARD_POS) === DeviceRole.SELF_CHECKOUT;
   const isOrderTakerMode = resolveDeviceRoleValue([
      activeTerminalConfigRaw?.deviceRole,
      activeTerminalConfigRaw?.terminalType,
      activeTerminalConfigRaw?.terminal_type,
      activeTerminalConfigRaw?.role,
      activeTerminalConfigRaw?.roleCode,
      activeTerminalConfigRaw?.role_code,
   ], DeviceRole.STANDARD_POS) === DeviceRole.ORDER_TAKER;
   const mobileOrderTakerActions = resolveMobileOrderTakerActions(
      isOrderTakerMode,
      showTableMapButton,
      Boolean(onOpenTableMap),
   );
   const activeDeviceProfile = useMemo(() => resolveTerminalDeviceProfile(
      activeTerminal,
      isOrderTakerMode ? DeviceRole.ORDER_TAKER : activeTerminalConfig?.deviceRole?.role,
   ), [activeTerminal, activeTerminalConfig?.deviceRole?.role, isOrderTakerMode]);
   const isTabletProfile = activeDeviceProfile.formFactor === DeviceFormFactor.TABLET;

   useEffect(() => {
      if (!(Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android')) return;
      const orientation = screen.orientation as ScreenOrientation & {
         lock?: (orientation: 'portrait' | 'landscape') => Promise<void>;
         unlock?: () => void;
      };
      if (activeDeviceProfile.orientation === DeviceOrientation.AUTO) {
         orientation.unlock?.();
         return;
      }
      const requestedOrientation = activeDeviceProfile.orientation === DeviceOrientation.PORTRAIT
         ? 'portrait'
         : 'landscape';
      void orientation.lock?.(requestedOrientation).catch(error => {
         console.warn('[DEVICE_PROFILE] No se pudo fijar la orientación:', error);
      });
   }, [activeDeviceProfile.orientation]);

   // --- AUTO-HYDRATION FOR TABLES ---
   // --- SMART TABLE HYDRATION ---
   // Automatically load order when entering via Table Map
   useEffect(() => {
      if (!activeTable) {
         activeTableHydrationRef.current = null;
         return;
      }

      const orderId = String(activeTable.currentOrderId || '').trim();
      const tableKey = `${activeTable.id || 'table'}:${orderId || 'empty'}`;
      const previousHydration = activeTableHydrationRef.current;
      const isNewTableContext = previousHydration?.key !== tableKey;

      if (!orderId) {
         if (isNewTableContext) {
            recordCheckoutDiagnostic('TABLE_CART_CLEAR', { items: cart, tableId: activeTable.id, orderId, reason: !orderId ? 'TABLE_WITHOUT_ORDER' : 'ORDER_NOT_FOUND' });
            onUpdateCart([]);
            setOrderServiceType('DINE_IN');
            if (!selectedCustomer) onSelectCustomer(null);
         }
         activeTableHydrationRef.current = { key: tableKey, missingTicket: false };
         return;
      }

      const ticket = parkedTickets.find(t => t.id === orderId);
      const shouldHydrate =
         isNewTableContext ||
         (previousHydration?.missingTicket && cart.length === 0);

      if (!ticket) {
         if (isNewTableContext) {
            console.warn(`Ticket ${orderId} no encontrado para la mesa activa. Se limpia el carrito para evitar heredar otra mesa.`);
            recordCheckoutDiagnostic('TABLE_CART_CLEAR', { items: cart, tableId: activeTable.id, orderId, reason: !orderId ? 'TABLE_WITHOUT_ORDER' : 'ORDER_NOT_FOUND' });
            onUpdateCart([]);
            if (!selectedCustomer) onSelectCustomer(null);
         }
         activeTableHydrationRef.current = { key: tableKey, missingTicket: true };
         return;
      }

      if (shouldHydrate) {
         const ticketItems = ticket.items || [];
         if (buildCartDigest(ticketItems) !== buildCartDigest(cart)) {
            recordCheckoutDiagnostic('TABLE_CART_REPLACE', { items: ticketItems, expectedItemCount: cart.length, tableId: activeTable.id, orderId, reason: 'TABLE_HYDRATION' });
            onUpdateCart(ticketItems);
         }
         if (ticket.customerId) {
            const customer = customers.find(c => c.id === ticket.customerId);
            if (customer) onSelectCustomer(customer);
         } else if (!selectedCustomer) {
            onSelectCustomer(null);
         }
         setOrderServiceType(ticket.serviceType || 'DINE_IN');
      }

      activeTableHydrationRef.current = { key: tableKey, missingTicket: false };
   }, [
      activeTable?.id,
      activeTable?.currentOrderId,
      parkedTickets,
      customers,
      selectedCustomer?.id,
      onUpdateCart,
      onSelectCustomer
   ]);

   const isCompactHandheld = usesHandheldSalePresentation(activeDeviceProfile.formFactor, isRetailMode, isRestaurantMode, isKioskMode);
   const isMobileViewport = useIsMobile(isTabletProfile ? 900 : 768, isOrderTakerMode);
   const isMobile = isCompactHandheld || isMobileViewport;
   const tariffSelectorRef = useRef<HTMLDivElement>(null);

   const userPermissions = useMemo(() => {
      const rolesSource = roles || config.roles || [];
      const role = rolesSource.find(r => r.id === currentUser.roleId || r.id === currentUser.role);
      return role?.permissions || [];
   }, [config.roles, currentUser.role, currentUser.roleId, roles]);

   const hasPermission = useCallback(
      (perm: Permission) => userPermissions.includes('ALL') || userPermissions.includes(perm),
      [userPermissions]
   );

   const canViewHistory = canViewTicketHistory(currentUser, roles || config.roles || []);
   const historyPermissionRef = useRef({currentUser,roles:roles || config.roles || []});
   historyPermissionRef.current = {currentUser,roles:roles || config.roles || []};
   const onOpenHistory = useCallback(() => {
      const access=historyPermissionRef.current;
      if(canViewTicketHistory(access.currentUser,access.roles))openHistory();
   },[openHistory]);
   const onOpenInvoiceActions = useCallback((scanValue:string) => {
      const access=historyPermissionRef.current;
      if(canViewTicketHistory(access.currentUser,access.roles))openInvoiceActions(scanValue);
   },[openInvoiceActions]);
   const canChangeTariff = hasPermission('POS_CHANGE_TARIFF');
   const canCheckout = hasPermission('POS_CHECKOUT');
   const canSellWithOpenZ = hasPermission('POS_ALLOW_SALES_WITH_OPEN_Z');
   const canCloseXReport = !isOrderTakerMode && hasPermission('POS_CLOSE_X');
   const canCloseZReport = !isOrderTakerMode && hasPermission('POS_CLOSE_Z');
   const canRegisterCashMovement = hasPermission('CASH_IN_OUT');
   const cartItemEditCapabilities = useMemo(
      () => resolveCartItemEditCapabilities(userPermissions),
      [userPermissions]
   );

   const usesSupermarketLayout = useMemo(
      () => Boolean(!isMobile && isRetailMode),
      [isMobile, isRetailMode]
   );

   const usesExpandedCatalog = useMemo(
      () => Boolean(!isMobile && (isRetailMode || isRestaurantMode || activeTerminalConfig?.operational?.expandTicket)),
      [activeTerminalConfig?.operational?.expandTicket, isMobile, isRestaurantMode, isRetailMode]
   );

   const gridClass = useMemo(() => {
      if (isCompactHandheld) return "grid grid-cols-2 gap-2 content-start";
      if (usesSupermarketLayout) {
        return "grid [grid-template-columns:repeat(auto-fill,minmax(210px,1fr))] gap-4 md:gap-5 content-start auto-rows-fr";
      }
      if (usesExpandedCatalog) {
        return "grid min-h-0 grid-cols-4 gap-3 content-start px-4 py-3";
      }
      if (isMobile) {
         return "grid [grid-template-columns:repeat(auto-fill,minmax(138px,1fr))] gap-2.5 content-start";
      }
      if (uxConfig.gridDensity === 'COMPACT') {
         return "grid [grid-template-columns:repeat(auto-fill,minmax(145px,1fr))] gap-3 content-start";
      }
      return "grid [grid-template-columns:repeat(auto-fill,minmax(160px,1fr))] gap-3 md:gap-4 content-start";
   }, [isCompactHandheld, isMobile, usesExpandedCatalog, usesSupermarketLayout, uxConfig.gridDensity]);

   const categoryContainerClass = useMemo(() => {
      if (isCompactHandheld) return "handheld-category-strip";
      if (usesSupermarketLayout) {
         return "hidden";
      }
      const scrollbarClass = uxConfig.quickKeysLayout === 'B' ? 'custom-scrollbar' : 'no-scrollbar';
      return `pos-category-strip bg-white border-b border-gray-200 px-3 md:px-8 py-2 md:py-3 grid grid-flow-col grid-rows-2 auto-cols-[112px] md:auto-cols-[132px] gap-x-3 gap-y-2 overflow-x-auto overflow-y-hidden shrink-0 ${scrollbarClass}`;
   }, [isCompactHandheld, usesSupermarketLayout, uxConfig.quickKeysLayout]);

   const allowedTariffs = useMemo(() => {
      const allowedIds = activeTerminalConfig?.pricing?.allowedTariffIds || [];
      if (allowedIds.length === 0) return config.tariffs;
      const filteredTariffs = config.tariffs.filter(t => allowedIds.includes(t.id));
      return filteredTariffs.length > 0 ? filteredTariffs : config.tariffs;
   }, [config.tariffs, activeTerminalConfig]);

   const [activeTariffId, setActiveTariffId] = useState<string>(() => {
      return v3Operational?.tariffId ?? (activeTerminalConfig?.pricing?.defaultTariffId || allowedTariffs[0]?.id || config.tariffs[0]?.id || '');
   });
   const desiredTariffId = useMemo(
      () => activeTerminalConfig?.pricing?.defaultTariffId || allowedTariffs[0]?.id || config.tariffs[0]?.id || '',
      [activeTerminalConfig?.pricing?.defaultTariffId, allowedTariffs, config.tariffs]
   );

   useEffect(() => {
      if (v3Operational) { setActiveTariffId(v3Operational.tariffId); return; }
      if (!desiredTariffId) return;

      const isCurrentAllowed = allowedTariffs.some((tariff) => tariff.id === activeTariffId);
      if (!activeTariffId || !isCurrentAllowed) {
         setActiveTariffId(desiredTariffId);
      }
   }, [activeTariffId, allowedTariffs, desiredTariffId, v3Operational]);

   const productPriceIndex = useMemo(() => {
      const index = new Map<string, number>();
      const normalizeToken = (value: unknown): string =>
         typeof value === 'string' ? value.trim().toLowerCase() : '';

      for (const record of productPrices) {
         if (!record || typeof record !== 'object') continue;
         const price = Number(record.price);
         if (!Number.isFinite(price)) continue;

         const productTokens = [
            record.productId,
            record.itemId,
            record.erpProductId,
            record.sourceProductId,
         ]
            .map(normalizeToken)
            .filter(Boolean);

         const tariffTokens = [
            record.tariffId,
            record.tariffCode,
         ]
            .map(normalizeToken)
            .filter(Boolean);

         for (const productToken of productTokens) {
            for (const tariffToken of tariffTokens) {
               index.set(`${productToken}::${tariffToken}`, price);
            }
         }
      }

      return index;
   }, [productPrices]);

   // FILTER: Only pending transactions (after latest Z close for this terminal)
   const terminalTransactions = useMemo(() => {
      const normalize = (value?: string | null) => (value || '').trim().toLowerCase();
      const terminalAliases = new Set(
         [
            terminalId,
            activeTerminalConfig?.erpTerminalId,
            activeTerminalConfig?.erpBinding?.terminalId,
            activeTerminalConfig?.erpBinding?.terminalName,
         ]
            .map(value => normalize(value))
            .filter(Boolean)
      );
      return selectPendingSessionTransactions(transactions,terminalAliases,
         closedHistoryIds || collectClosedTransactionIds([],zReports));
   }, [activeTerminalConfig, transactions, terminalId, zReports, closedHistoryIds]);

   const canProceedWithOperationalSession = useCallback(async (): Promise<boolean> => {
      // Una terminal de toma de pedidos no factura ni administra jornadas fiscales.
      // Guardar debe limitarse a enviar/aparcar el pedido en la Master.
      if (isOrderTakerMode) return true;
      if (!activeTerminalConfig || terminalTransactions.length === 0) return true;

      const sessionStartDate = terminalTransactions[0]?.date;
      if (!sessionStartDate) return true;

      if (!isSessionExpired(sessionStartDate, activeTerminalConfig)) return true;

      return await clicConfirm(
         "⚠️ ADVERTENCIA DE JORNADA\n\n" +
         "El sistema detecta que la jornada operativa ha cambiado (hay transacciones pendientes de jornadas anteriores).\n\n" +
         "¿Desea continuar facturando de todos modos?\n" +
         "(Seleccione 'Aceptar' para continuar, 'Cancelar' para ir a Cierre Z)"
      );
   }, [activeTerminalConfig, isOrderTakerMode, terminalTransactions]);

   const [showTariffSelector, setShowTariffSelector] = useState(false);
   const [productForModifiers, setProductForModifiers] = useState<Product | null>(null);
   const [isReturnMode, setIsReturnMode] = useState(false);
   const [clockAlert,setClockAlert] = useState(false);
   const [clockNotice,setClockNotice] = useState(() => fiscalWorkflowV2Client.clockNotice());
   const [clockFeedback,setClockFeedback] = useState('');
   const [clockBusy,setClockBusy] = useState(false);
   const clockAction = useRef(false);
   const [errorToast, setErrorToast] = useState<string | null>(null);
   useEffect(() => {
      if (!errorToast) return;
      // Cover async V3 failures as well as handlers with their own short timer.
      const timer = window.setTimeout(() => setErrorToast(null), 4500);
      return () => window.clearTimeout(timer);
   }, [errorToast]);

   const ensureSalesWithOpenZPermission = useCallback((): boolean => {
      const sessionStartDate = terminalTransactions[0]?.date;
      const hasExpiredOperationalSession = Boolean(
         activeTerminalConfig &&
         sessionStartDate &&
         isSessionExpired(sessionStartDate, activeTerminalConfig)
      );
      if (!hasExpiredOperationalSession || canSellWithOpenZ) return true;
      setErrorToast('No puede facturar. Tiene una jornada anterior pendiente de cierre Z para esta caja.');
      window.setTimeout(() => setErrorToast(null), 3500);
      return false;
   }, [activeTerminalConfig, canSellWithOpenZ, terminalTransactions]);

   const activeTariff = useMemo(() => (config.tariffs || []).find(t => t.id === activeTariffId), [config.tariffs, activeTariffId]);

   const [searchTerm, setSearchTerm] = useState('');
   const [catalogSearchQuery, setCatalogSearchQuery] = useState('');
   const liveCatalogSearchQuery = usesSupermarketLayout ? searchTerm : catalogSearchQuery;
   const nativeCatalogSearchQuery = usesSupermarketLayout ? liveCatalogSearchQuery.trim() : liveCatalogSearchQuery;
   const presentationSearchPending = usesSupermarketLayout && searchTerm !== catalogSearchQuery;
   const clearRetailFormatSearch = (isCurrentSearch?: (() => boolean) | null) => {
      if (isCurrentSearch?.()) setSearchTerm('');
   };
   useEffect(() => {
      freezeCount('EFFECT_SEARCH_DEBOUNCE');
      const trace = searchFilterTraceRef.current;
      const timer = window.setTimeout(() => {
         if (!usesSupermarketLayout) {
            markInteractionStage(trace, 'FILTER_START');
            if (trace) expectInteractionRender(trace, 'POS_INTERACTION_VIEW');
         }
         setCatalogSearchQuery(searchTerm);
      }, 175);
      return () => window.clearTimeout(timer);
   }, [searchTerm, usesSupermarketLayout]);

   const handleCatalogSearchInput = useCallback((value: string) => {
      retailSelectionEpoch.current++;
      const trace = beginPosInteraction('PRODUCT_SEARCH_INPUT', { inputLength: value.length });
      searchFilterTraceRef.current = trace;
      expectInteractionRender(trace, 'POS_INTERACTION_VIEW');
      if (usesSupermarketLayout) markInteractionStage(trace, 'FILTER_START');
      setSearchTerm(value);
      markInteractionStateUpdate(trace, 1);
      markInteractionStage(trace, 'HANDLER_END');
   }, [usesSupermarketLayout]);
   const [categoryFilter, setCategoryFilter] = useState('ALL');
   useEffect(() => {
      if (!v3Operational) return;
      let current = true;
      void v3Operational.search(nativeCatalogSearchQuery, categoryFilter === 'ALL' ? null : categoryFilter,
         categoryFilter === 'ALL' ? undefined : categoryLookup.identity.selectionFilter(categoryFilter, effectiveAllowedCategorySet.size === 0
            ? (v3Operational.categories || []).map(category => category.key) : []))
         .catch(error => { if (current) setErrorToast(describeV3Error(error)); });
      return () => { current = false; };
   }, [v3Operational, nativeCatalogSearchQuery, categoryFilter, categoryLookup.aliasToCanonical]);
   useEffect(() => {
      if (presentationSearchPending) return;
      const runtime = presentationRuntimeRef.current;
      if (!runtime) return;
      let disposed = false;
      void (async () => {
         const active = await runtime.client.cached();
         if (disposed || !active) return;
         const rows: Record<string, InventoryPresentationMaster> = {};
         for (let index = 0; index < visiblePresentationProducts.length && !disposed; index += 200) {
            Object.assign(rows, await runtime.store.masters(active.bindingKey,
               visiblePresentationProducts.slice(index, index + 200).map(product => product.id)));
         }
         if (!disposed) setPresentationMasters(rows);
      })().catch(error => { if (!disposed) setPresentationError(String(error)); });
      return () => { disposed = true; };
   }, [presentationReadyGeneration, presentationVisibleKey, presentationSearchPending]);
   const [mobileView, setMobileView] = useState<'PRODUCTS' | 'TICKET'>('PRODUCTS');
   const returnToTicketView = useCallback(() => {
      setRightSidebarTab('CART');
      setMobileView('TICKET');
   }, []);

   const [showDiscountModal, setShowDiscountModal] = useState(false);
   const [showSplitModal, setShowSplitModal] = useState(false);
   const [showPaymentModal, setShowPaymentModal] = useState(false);
   const [productionRoutingPrompt, setProductionRoutingPrompt] = useState<ProductionRoutingPromptState | null>(null);
   const [returnToTableMapAfterPayment, setReturnToTableMapAfterPayment] = useState(false);
   const [showTicketOptions, setShowTicketOptions] = useState(false);
   const [showParkedList, setShowParkedList] = useState(false);
   const [showParkAliasModal, setShowParkAliasModal] = useState(false);
   const [parkTicketAlias, setParkTicketAlias] = useState('');
   const [showGlobalDiscount, setShowGlobalDiscount] = useState(false);
   const [showCouponModal, setShowCouponModal] = useState(false);
   const [showTableSellerModal, setShowTableSellerModal] = useState(false);
   const [assigningTableSeller, setAssigningTableSeller] = useState(false);
   const handleAssignTableSeller = async (sellerId: string) => {
      if (!activeTable || assigningTableSeller) return;
      const tableId = String(activeTable.id);
      const seller = users.find(user => String(user.id) === sellerId && user.isActive !== false);
      if (!seller) return;
      const currentTickets = parkedTicketsRef.current;
      if (hasPaidTableFraction(currentTickets, tableId) && getTableSellerId(currentTickets, tableId) !== sellerId) {
         setErrorToast('La mesa ya tiene una cuenta parcialmente cobrada. No se puede cambiar su vendedor.');
         return;
      }
      setAssigningTableSeller(true);
      try {
         await ticketAutoSyncFlushRef.current?.();
         const nextTickets = assignTableSeller(parkedTicketsRef.current, tableId, sellerId);
         if (!nextTickets.some(ticket => parkedTicketBelongsToTable(ticket, tableId))) {
            throw new Error('La mesa no tiene una cuenta abierta para guardar el vendedor.');
         }
         await Promise.resolve(onUpdateParkedTicketsRef.current(nextTickets, { reason: 'explicit' }));
         parkedTicketsRef.current = nextTickets;
         onUpdateCart(previous => previous.map(item => ({ ...item, salespersonId: sellerId })));
         setShowTableSellerModal(false);
      } catch (error) {
         console.error('[TABLE_SELLER] No se pudo asignar el vendedor:', error);
         setErrorToast('No se pudo confirmar el vendedor de la mesa. Reintente sin cambiar de mesa.');
      } finally {
         setAssigningTableSeller(false);
      }
   };
   const [couponCode, setCouponCode] = useState('');
   const [redeemedCoupon, setRedeemedCoupon] = useState<RedeemedCouponRef | null>(null);

   const requestProductionRoutingDecision = useCallback((prompt: ProductionRoutingPromptState) => {
      productionRoutingPromptResolverRef.current?.({ kind: 'CANCEL' });
      setProductionRoutingPrompt(prompt);
      return new Promise<ProductionRoutingPromptDecision>((resolve) => {
         productionRoutingPromptResolverRef.current = resolve;
      });
   }, []);

   const resolveProductionRoutingPrompt = useCallback((decision: ProductionRoutingPromptDecision) => {
      const resolver = productionRoutingPromptResolverRef.current;
      productionRoutingPromptResolverRef.current = null;
      setProductionRoutingPrompt(null);
      resolver?.(decision);
   }, []);

   useEffect(() => () => {
      productionRoutingPromptResolverRef.current?.({ kind: 'CANCEL' });
      productionRoutingPromptResolverRef.current = null;
   }, []);
   const [showConsignmentModal, setShowConsignmentModal] = useState(false);
   const [consignmentSearchTerm, setConsignmentSearchTerm] = useState('');
   const [consignmentResults, setConsignmentResults] = useState<ErpConsignment[]>([]);
   const [selectedConsignment, setSelectedConsignment] = useState<ErpConsignment | null>(null);
   const [isSearchingConsignments, setIsSearchingConsignments] = useState(false);
   const [isLoadingConsignment, setIsLoadingConsignment] = useState(false);
   const [consignmentError, setConsignmentError] = useState<string | null>(null);

   const [syncState, setSyncState] = useState<SyncState>(backgroundSyncManager.getState());

   useEffect(() => {
      freezeCount('EFFECT_SYNC_SUBSCRIBE');
      return backgroundSyncManager.subscribe((next) => {
         freezeCount('SYNC_STATE_CHANGE_COUNT');
         setSyncState(next);
      });
   }, []);

   useEffect(() => {
      if (!canChangeTariff && showTariffSelector) {
         setShowTariffSelector(false);
      }
   }, [canChangeTariff, showTariffSelector]);

   useEffect(() => {
      if (!showTariffSelector) return;

      const handlePointerDown = (event: MouseEvent) => {
         if (!tariffSelectorRef.current?.contains(event.target as Node)) {
            setShowTariffSelector(false);
         }
      };

      document.addEventListener('mousedown', handlePointerDown);
      return () => document.removeEventListener('mousedown', handlePointerDown);
   }, [showTariffSelector]);
   const [globalDiscount, setGlobalDiscount] = useState<{ type: 'PERCENT' | 'FIXED', value: number }>({ type: 'PERCENT', value: 0 });
   const restoredParkedPricingRef = useRef<string | null>(null);

   useEffect(() => {
      if (!activeTable?.currentOrderId || cart.length > 0) return;
      const parked = parkedTickets.find(t => t.id === activeTable.currentOrderId);
      if (parked?.items?.length) {
         onUpdateCart(markRestaurantLinesCommitted(parked.items, parked.timestamp));
         return;
      }
      const ord = (transactions || []).find(t => t.id === activeTable.currentOrderId);
      if (ord?.items?.length) {
         onUpdateCart(markRestaurantLinesCommitted(ord.items));
      }
   }, [activeTable, parkedTickets, transactions, onUpdateCart, cart.length]);

   // Veredicto de la cuenta: solo se muestra cuando la preparación no pudo dejar el cobro listo.
   // Todo lo que se resuelve solo permanece invisible para el cajero.
   const [accountHold, setAccountHold] = useState<{ note: string } | null>(null);
   const accountHoldKeyRef = useRef('');
   useEffect(() => {
      const key = currentFiscalCheckoutCartIdentity(offlineTableFiscalContextRef.current);
      if (accountHoldKeyRef.current === key) return;
      accountHoldKeyRef.current = key;
      setAccountHold(null);
   }, [cart]);

   // Único punto que descarta un intento fiscal que ya no corresponde al carrito actual. Se usa al
   // abrir el pago y antes de reanclar las líneas, para que no existan dos caminos distintos.
   const releaseStaleFiscalAttempt = async (options: { identity?: string } = {}): Promise<{ cancelled: boolean; note: string }> => {
      const pending = await fiscalWorkflowV2Client.pendingCheckoutInfo().catch(() => null);
      if (!pending || !['PREPARED', 'EFFECT_POSSIBLE'].includes(pending.phase)) return { cancelled: false, note: '' };
      if (options.identity && pending.cartIdentity === options.identity) return { cancelled: false, note: '' };
      const outcome = await fiscalWorkflowV2Client.cancelUnreconcilableAttempt(options.identity ? { cartIdentity: options.identity } : {}).catch(() => null);
      if (outcome?.cancelled) {
         fiscalCheckoutRef.current = null;
         fiscalCheckoutOperationRef.current = null;
         recordCheckoutTrace('ATTEMPT_RELEASED', outcome.note);
      } else if (outcome?.note) {
         recordCheckoutTrace('ATTEMPT_HELD', outcome.note);
      }
      return outcome || { cancelled: false, note: '' };
   };

   // Everything that could block the sale is resolved when the payment modal opens, not after the
   // cashier typed the amount: a stale attempt or an unavailable authority is reported before paying.
   useEffect(() => {
      if (!showPaymentModal || !v3Operational) return;
      let cancelled = false;
      void (async () => {
         try {
            const identity = currentFiscalCheckoutCartIdentity(offlineTableFiscalContextRef.current);
            const released = await releaseStaleFiscalAttempt({ identity });
            if (cancelled) return;
            if (released.cancelled || !released.note) { if (released.cancelled) setAccountHold(null); return; }
            setAccountHold({ note: released.note });
            setShowPaymentModal(false);
            setErrorToast(released.note);
         } catch { /* the checkout still reports its own message */ }
      })();
      return () => { cancelled = true; };
   }, [showPaymentModal, v3Operational]);

   // The ERP is the authority for the terminal's sale warehouse. When the local copy still points to
   // another (authorized) warehouse — a stale config snapshot — adopt the ERP value automatically
   // instead of leaving the cashier stuck at the checkout.
   const warehouseAlignedRef = useRef('');
   useEffect(() => {
      if (!v3Operational) return;
      const scope = activeTerminalConfig?.inventoryScope;
      const rows = scope?.warehouses || [];
      if (!rows.length) return;
      // Retry on every mount/terminal change until the ERP value is adopted; the ref only records a
      // successful alignment, never a failed attempt.
      const key = `${activeTerminalId}:${scope?.defaultSalesWarehouseId || ''}`;
      if (warehouseAlignedRef.current === key) return;
      let cancelled = false;
      void (async () => {
         try {
            const { readErpSalesWarehouse, pickAuthorizedWarehouse } = await import('../services/inventoryPresentations/salesWarehouseAlignment');
            const erp = await readErpSalesWarehouse().catch(() => null);
            if (!erp || cancelled) return;
            const match = pickAuthorizedWarehouse(rows, erp);
            if (!match || !match.id || match.id === scope?.defaultSalesWarehouseId) return;
            warehouseAlignedRef.current = key;
            onUpdateConfig({
               ...config,
               terminals: config.terminals.map(row => String(row.id) === String(activeTerminalId)
                  ? { ...row, config: { ...row.config, inventoryScope: { ...scope, defaultSalesWarehouseId: match.id!, defaultWarehouse: match as any } } }
                  : row),
            });
            recordCheckoutTrace('WAREHOUSE_ALIGNED', `Almacén de venta alineado con el ERP: ${match.name || match.code || match.id}`);
         } catch { /* the checkout still reports a precise message */ }
      })();
      return () => { cancelled = true; };
   }, [v3Operational, activeTerminalId, activeTerminalConfig, config, onUpdateConfig]);

   // Un ticket de mesa abierto ayer conserva sus precios pactados; solo la autoridad de venta
   // (inventario, tarifa y almacén del día) se mueve a la vigente para que el cobro valide.
   const reanchorRef = useRef<{ boundary?: unknown; fingerprint: string }>({ fingerprint: '' });
   useEffect(() => {
      if (!v3Operational?.reanchor || cart.length === 0) return;
      const live = v3Operational.liveInventory;
      if (!live) return;
      // The warehouse and tariff are part of the sale authority: after changing the box's
      // default warehouse a saved table is stale even when the inventory generation matches.
      const liveWarehouse = defaultSalesWarehouseId;
      const stale = cart.some(line => {
         const stamp = line.v3SaleAuthority;
         return !stamp || stamp.inventoryVersion !== live.inventoryVersion
            || stamp.inventoryCursor !== live.inventoryCursor || stamp.syncId !== live.syncId
            || stamp.syncVersion !== live.syncVersion
            || (liveWarehouse ? stamp.warehouseId !== liveWarehouse : false)
            || (v3Operational.tariffId ? stamp.tariffId !== v3Operational.tariffId : false);
      });
      if (!stale) return;
      const fingerprint = [
         v3Operational.tariffId,
         cart.map(line => [
            line.cartId, line.v3SaleAuthority?.syncId, line.v3SaleAuthority?.syncVersion,
            line.v3SaleAuthority?.inventoryVersion, line.v3SaleAuthority?.inventoryCursor,
            line.v3SaleAuthority?.tariffId, line.v3SaleAuthority?.taxIncluded,
         ].join(':')).join(','),
      ].join('|');
      if (reanchorRef.current.boundary !== v3Operational) reanchorRef.current = { boundary: v3Operational, fingerprint: '' };
      if (reanchorRef.current.fingerprint === fingerprint) return;
      reanchorRef.current.fingerprint = fingerprint;
      let cancelled = false;
      // A stale cart cannot be resumed: a pending attempt bound to the previous lines has to be
      // released before restating them, otherwise the checkout and the cart disagree forever.
      const restate = async () => {
         // A stale cart cannot be resumed: a pending attempt bound to the previous lines has to be
         // released before restating them (it can also live only in the native store).
         const released = await releaseStaleFiscalAttempt();
         if (fiscalCheckoutRef.current || released.note && !released.cancelled) {
            if (released.note && !released.cancelled) setAccountHold({ note: released.note });
            return null;
         }
         setAccountHold(null);
         return v3Operational.reanchor(cart);
      };
      void restate().then(async lines => {
         if (cancelled || !lines) return;
         // Presentation lines keep the master revision of the catalog of their day; adopt the
         // current master so the checkout can validate them without touching the agreed amount.
         const runtime = presentationRuntimeRef.current;
         let next = lines;
         if (runtime && lines.some(line => line.inventoryPresentation !== undefined)) {
            try {
               const cached = await runtime.client.cached();
               if (cached) {
                  const masters = await runtime.store.masters(cached.bindingKey, [...new Set(lines.filter(line => line.inventoryPresentation !== undefined).map(line => line.id))]);
                  const { reconcilePresentationLine } = await import('../services/inventoryPresentations/reconcile');
                  const failures: string[] = [];
                  next = lines.map(line => {
                     if (line.inventoryPresentation === undefined) return line;
                     const master = masters[line.id];
                     if (!master) { failures.push(`${line.name}: presentación sin catálogo actual`); return line; }
                     const outcome = reconcilePresentationLine(line, master);
                     if (outcome.status === 'reconciled') return outcome.line;
                     if (outcome.status === 'unavailable') {
                        failures.push(outcome.reason === 'PRICE_CHANGED'
                           ? `${line.name}: el precio de la presentación cambió`
                           : `${line.name}: la presentación ya no está disponible`);
                     }
                     return line;
                  });
                  if (failures.length) setErrorToast(failures.slice(0, 2).join(' · '));
               }
            } catch { /* the checkout reports its own actionable message */ }
         }
         if (cancelled) return;
         onUpdateCart(next);
         recordCheckoutTrace('CART_REANCHORED', 'Ticket reanclado al inventario vigente sin cambiar precios');
      }).catch(() => undefined);
      return () => { cancelled = true; };
   }, [cart, v3Operational, onUpdateCart]);

   useEffect(() => {
      const orderId = String(activeTable?.currentOrderId || '').trim();
      if (!orderId) {
         restoredParkedPricingRef.current = null;
         setGlobalDiscount({ type: 'PERCENT', value: 0 });
         return;
      }

      const parked = parkedTickets.find(ticket => String(ticket.id) === orderId);
      if (!parked) return;
      const restoreKey = [
         orderId,
         parked.discountType || '',
         Number(parked.discountValue || 0),
         Number(parked.discountAmount || 0),
      ].join(':');
      if (restoredParkedPricingRef.current === restoreKey) return;

      const restoredType = parked.discountType === 'PERCENT' ? 'PERCENT' : 'FIXED';
      const restoredValue = Number(
         parked.discountValue ?? parked.discountAmount ?? 0
      );
      setGlobalDiscount({
         type: restoredType,
         value: Number.isFinite(restoredValue) ? Math.max(0, restoredValue) : 0,
      });
      setOrderServiceType(parked.serviceType || 'DINE_IN');
      restoredParkedPricingRef.current = restoreKey;
   }, [
      activeTable?.currentOrderId,
      parkedTickets,
   ]);

   const [editingItem, setEditingItem] = useState<CartItem | null>(null);
   const [formatSelection, setFormatSelection] = useState<{product: Product; variantId: string | null; basePrice: number; modifiers: string[]; isCurrentSearch?: () => boolean} | null>(null);
   const articleFormatsEnabled = Object.keys(dispatchView.formats).length>0 || Boolean(formatRuntime)&&fiscalWorkflowV2Client.enabled() || formatsEnabled(config, { capabilities: activeTerminalConfig?.articleFormatCapabilities });
   useEffect(()=>{
      let disposed=false,generation=0;
      const prepare=()=>{
         const current=++generation;setFormatRuntime(null);setFormatMasters({});
         if(!v3Operational||config.featureFlags?.ARTICLE_FORMATS!==true||!fiscalWorkflowV2Client.enabled())return;
         void prepareFiscalFormatRuntime(activeTerminalId).then(runtime=>{if(!disposed&&generation===current)setFormatRuntime(runtime);}).catch(()=>{});
      };
      const unsubscribe=subscribeFiscalWorkflowCapability(prepare);prepare();
      return()=>{disposed=true;generation++;unsubscribe();};
   },[v3Operational,activeTerminalId,config.featureFlags?.ARTICLE_FORMATS]);
   useEffect(()=>{let disposed=false;if(!formatRuntime)return;void Promise.all(baseProducts.slice(0,500).map(async product=>[product.id,await formatRuntime.masters.getPolicy(product.id)] as const)).then(rows=>{if(!disposed)setFormatMasters(Object.fromEntries(rows.filter(([,value])=>value)));});return()=>{disposed=true;};},[formatRuntime,baseProducts]);
   const [warehousePrompt, setWarehousePrompt] = useState<{ product: Product; candidates: Array<{ id: string; name: string; code?: string }> } | null>(null);
   const [activeCartItemId, setActiveCartItemId] = useState<string | null>(null);
   const handledAccountActionIdsRef = useRef<Set<string>>(new Set());
   useEffect(() => {
      const request = accountItemActionRequest;
      if (!request || handledAccountActionIdsRef.current.has(request.requestId)) return;
      // The map remains mounted behind the POS. Never act on its previous cart,
      // even for a matching cartId, until the intended account is active.
      if (String(activeTable?.currentOrderId || '') !== request.ticketId) return;
      const item = cart.find(line => String(line.cartId || '') === request.cartId);
      handledAccountActionIdsRef.current.add(request.requestId);
      onAccountItemActionHandled?.(request.requestId);
      if (!item) {
         setErrorToast('El artículo cambió en la mesa. Vuelva a abrir la cuenta para actualizarla.');
         return;
      }
      setActiveCartItemId(request.cartId);
      if (request.action === 'ADJUST') {
         // Keep all quantity, stock, subtotal, KDS and supervisor checks in the
         // existing POS editor/updateCartItem path.
         setEditingItem(item);
      } else if (item.dispatched) {
         // The focused ticket line exposes the existing KDS return control.
         // Do not send a return merely because the operator opened this view.
         setSuccessToast('Artículo seleccionado. Pulse Devolver en KDS para confirmar.');
      } else {
         // The existing editor offers a separately confirmed removal action.
         setEditingItem(item);
      }
   }, [accountItemActionRequest, activeTable?.currentOrderId, cart, onAccountItemActionHandled]);
   const [selectedProductForVariants, setSelectedProductForVariants] = useState<Product | null>(null);
   const [saleScaleContext, setSaleScaleContext] = useState<ReturnType<typeof resolveSaleScales> | null>(null);
   const [productForScale, setProductForScale] = useState<Product | null>(null);
   const [showLoyaltyModal, setShowLoyaltyModal] = useState(false);

   const [isScannerOpen, setIsScannerOpen] = useState(false);
   const [cameraAvailability, setCameraAvailability] = useState<CameraAvailability>('UNKNOWN');
   const scannerRef = useRef<Html5Qrcode | null>(null);
   const salesScannerReceiverRef = useRef<HTMLInputElement>(null);
   const searchInputRef = useRef<HTMLInputElement>(null);
   const retailSearchInputRef = useRef<HTMLInputElement>(null);
   const parkAliasInputRef = useRef<HTMLInputElement>(null);
   const [showVirtualKeyboard, setShowVirtualKeyboard] = useState(false);

   useEffect(() => {
      if (activeDeviceProfile.formFactor !== DeviceFormFactor.DESKTOP_POS) {
         setCameraAvailability('UNKNOWN');
         return;
      }

      let cancelled = false;
      void detectCameraAvailability().then(result => {
         if (!cancelled) setCameraAvailability(result);
      });
      return () => {
         cancelled = true;
      };
   }, [activeDeviceProfile.formFactor]);

   const useDesktopSearchClearAction = shouldUseDesktopSearchClearAction(
      activeDeviceProfile.formFactor,
      cameraAvailability,
   );

   const clearCatalogSearch = useCallback(() => {
      searchFilterTraceRef.current = null;
      setSearchTerm('');
      setCatalogSearchQuery('');
      requestAnimationFrame(() => searchInputRef.current?.focus());
   }, []);

   const [fiscalStatus, setFiscalStatus] = useState<{
      type: FiscalDocumentCode;
      number?: string;
      rangeExpiry?: string;
      hasNCF: boolean;
      localBuffer: any;
      isUsingPool: boolean;
      isTerminalBlock?: boolean;
      remaining?: number;
      total?: number;
      verificationUnavailable?: boolean;
      verificationScope?: string;
      reserveIssue?: string;
      reserveExhausted?: boolean;
   }>({
      type: 'B02', hasNCF: false, localBuffer: null, isUsingPool: false
   });

   const [refundAuthorizedBy, setRefundAuthorizedBy] = useState<{ id: string, name: string } | null>(null);
   const [status, setStatus] = useState<{ isConnected: boolean, currentNCF: string, remaining: number, expiryDate: string, batteryLevel: number } | null>(null);

   // --- MOBILE ADAPTATION ---
   const bottomOverlayRefs = useMemo(
      () => [mobileFooterRef, mobileCartButtonRef, desktopActionGridRef],
      []
   );
   const posShellStyle = useMemo(
      () =>
         ({
            ['--bottom-bar-height' as string]: '0px',
            ['--bottom-safe-offset' as string]: '12px',
            ['--viewport-bottom-inset' as string]: '0px',
            ['--pos-viewport-height' as string]: '100dvh',
            height: 'var(--pos-viewport-height, 100dvh)',
            maxHeight: 'var(--pos-viewport-height, 100dvh)',
         }) as React.CSSProperties,
      []
   );
   const bottomAwareScrollStyle = useMemo(
      () =>
         ({
            paddingBottom: isMobile
               ? 'calc(var(--bottom-safe-offset, 12px) + env(safe-area-inset-bottom))'
               : usesExpandedCatalog
                  ? '0px'
                  : '1.25rem',
         }) as React.CSSProperties,
      [isMobile, usesExpandedCatalog]
   );
   const mobileFooterStyle = useMemo(
      () =>
         ({
            bottom: 'var(--viewport-bottom-inset, 0px)',
            paddingBottom: 'calc(env(safe-area-inset-bottom) + 1rem)',
         }) as React.CSSProperties,
      []
   );
   const mobileCartButtonStyle = useMemo(
      () =>
         ({
            bottom: 'calc(var(--viewport-bottom-inset, 0px) + env(safe-area-inset-bottom) + 1.5rem)',
         }) as React.CSSProperties,
      []
   );
   const [showMobileConfigModal, setShowMobileConfigModal] = useState(false);
   const [pendingProductToAdd, setPendingProductToAdd] = useState<Product | null>(null);
   const trackingCheckoutRef=useRef<{checkoutId:string;transactionId:string;operationId:string;effectAt?:string;paymentIds?:string[]}|null>(null);
   const [pendingTrackingProduct, setPendingTrackingProduct] = useState<{ product: Product, quantity: number, price?: number, modifiers?: string[],selectedVariant?:ProductVariant,variantInfo?:string,note?:string,restaurantConfig?:CartItem['restaurantConfig'];format?:ArticleFormat } | null>(null);
   const loadPendingV3Tracking=useCallback(async()=>{if(!pendingTrackingProduct)return[];const warehouse=defaultSalesWarehouseId||'wh_central',variant=String(pendingTrackingProduct.format?.variantId||pendingTrackingProduct.selectedVariant?.id||pendingTrackingProduct.selectedVariant?.variantId||pendingTrackingProduct.selectedVariant?.sku||'');if(dispatchProjection?.mode==='WAREHOUSE_DISPATCH'||await dbAdapter.readDispatchActivePoolState?.()==='WAREHOUSE_DISPATCH'){if(!dbAdapter.readDispatchCheckoutAuthority)throw Error('DISPATCH_NATIVE_REQUIRED');return dispatchTrackingOptions(await dbAdapter.readDispatchCheckoutAuthority(),pendingTrackingProduct.product.id,warehouse,variant);}return loadV3TrackingOptions(pendingTrackingProduct.product,warehouse,variant);},[pendingTrackingProduct,defaultSalesWarehouseId,dispatchProjection?.mode]);

   // --- PROMO BOTTOM SHEET ---
   const [showPromoSheet, setShowPromoSheet] = useState(false);
   const [selectedPromoProduct, setSelectedPromoProduct] = useState<Product | null>(null);

   const directSaleRecoveryAccess = useRef({ user: currentUser, roles, activeTable });
   directSaleRecoveryAccess.current = { user: currentUser, roles, activeTable };
   const directSaleRecoveryMounted = useRef(false);
   const restoringDirectSale = useRef(false);
   useLayoutEffect(() => {
      directSaleRecoveryMounted.current = true;
      return () => { directSaleRecoveryMounted.current = false; };
   }, []);

   const directSaleParkedTickets = useMemo(
      () => (v3Operational ? v3WaitingTickets : (Array.isArray(parkedTickets) ? parkedTickets : [])).filter(isDirectSaleParkedTicket).filter(ticket => ticket.id !== activeDirectV3TicketId),
      [parkedTickets, v3WaitingTickets, v3Operational, activeDirectV3TicketId]
   );

   const recoverableDirectSaleTickets = useMemo(
      () => directSaleParkedTickets.filter(ticket => canRecoverDirectSale(ticket.directSaleOwnerId, currentUser, roles)),
      [directSaleParkedTickets, currentUser, roles],
   );

   const buildParkedTicketName = useCallback(() => {
      if (activeTable) {
         if (activeBarTabName) return activeBarTabName;
         return `Mesa: ${activeTableContext.compactLabel || activeTable.nombre || activeTable.name}`;
      }

      if (selectedCustomer?.name) {
         return selectedCustomer.name;
      }

      return `Ticket #${directSaleParkedTickets.length + 1}`;
   }, [activeTable, activeBarTabName, activeTableContext.compactLabel, selectedCustomer, directSaleParkedTickets.length]);

   const closeParkAliasModal = useCallback(() => {
      setShowParkAliasModal(false);
      setParkTicketAlias('');
   }, []);

   const openParkAliasModal = useCallback(() => {
      if (activeTable || cart.length === 0) return;

      const existingParked = activeTable?.currentOrderId
         ? parkedTickets.find((ticket) => ticket.id === activeTable.currentOrderId)
         : undefined;

      setParkTicketAlias(existingParked?.alias || '');
      setShowParkAliasModal(true);
   }, [activeTable, cart.length, parkedTickets]);

   useEffect(() => {
      if (canParkDirectSale) return;
      setShowParkedList(false);
      closeParkAliasModal();
   }, [canParkDirectSale, closeParkAliasModal]);

   useEffect(() => {
      if (!showParkAliasModal) return;

      const focusTimer = window.setTimeout(() => {
         parkAliasInputRef.current?.focus();
         parkAliasInputRef.current?.select();
      }, 40);

      return () => window.clearTimeout(focusTimer);
   }, [showParkAliasModal]);

   // --- RESERVAS / PRE-FACTURACION ---
   const [reservations, setReservations] = useState<Reservation[]>([]);
   const [showReservationModal, setShowReservationModal] = useState(false);
   const [showReservationReceipt, setShowReservationReceipt] = useState<Reservation | null>(null);
   const [isPrintingReservationReceipt, setIsPrintingReservationReceipt] = useState(false);
   const [showRecoverReservationModal, setShowRecoverReservationModal] = useState(false);
   const [reservationCustomerId, setReservationCustomerId] = useState<string>('');
   const [reservationAdvanceInput, setReservationAdvanceInput] = useState<string>('0');
   const [reservationDeliveryDate, setReservationDeliveryDate] = useState<string>('');
   const [reservationSearchTerm, setReservationSearchTerm] = useState<string>('');
   const [reservationCustomerFilterId, setReservationCustomerFilterId] = useState<string | null>(null);
   const [activeRecoveredReservation, setActiveRecoveredReservation] = useState<Reservation | null>(null);
   const [activeV3Reservation, setActiveV3Reservation] = useState<V3RecoveredReservation | null>(null);
   const hasV3ReservationCart = cart.some(line=>Boolean(line.v3ReservationId));
   const canRepriceV3Cart = useRef(false);
   canRepriceV3Cart.current = !activeTable && !activeDirectV3TicketId && !isReturnMode && !activeV3Reservation && !hasV3ReservationCart;
   const changeActiveTariff = useCallback(async (id: string) => {
      try {
         await v3Operational?.changeTariff(id, () => canRepriceV3Cart.current);
         if (!v3Operational) setActiveTariffId(id);
      } catch (error) {
         setErrorToast(describeV3Error(error));
      }
   }, [v3Operational]);
   const [uberPendingOrders, setUberPendingOrders] = useState<UberEatsPendingOrder[]>([]);
   const [isLoadingUberPendingOrders, setIsLoadingUberPendingOrders] = useState(false);
   const [uberPendingOrdersError, setUberPendingOrdersError] = useState<string | null>(null);
   const [committedByProduct, setCommittedByProduct] = useState<Record<string, number>>({});

   useBottomSafeOffset({
      rootRef: posRootRef,
      overlayRefs: bottomOverlayRefs,
      dependencyKey: `${isMobile}-${mobileView}-${usesExpandedCatalog}`,
   });

   // --- SUPERVISOR AUTH ---
   const { requestApproval, supervisorModalProps } = useSupervisorAuth({
      terminalSecurity: activeTerminalConfig?.security,
      config,
      currentUser,
      roles,
      onUpdateConfig,
      onAuditLogsMirror
   });
   const hasSubtotalizedCart = useMemo(
      () => cart.some(item => Boolean(item.subtotalizedAt)),
      [cart]
   );

   const authorizeSubtotalizedEdit = useCallback(async (actionDescription: string): Promise<boolean> => {
      if (!hasSubtotalizedCart) return true;
      return requestApproval({
         permission: 'POS_EDIT_SUBTOTALIZED_TICKET',
         actionDescription,
         context: {
            ticketId: activeTable?.currentOrderId || activeDirectV3TicketId,
            reason: 'Modificación posterior a la impresión del subtotal'
         }
      });
   }, [activeTable?.currentOrderId, activeDirectV3TicketId, hasSubtotalizedCart, requestApproval]);

   // Credit Control (CxC) - Simple Check
   const isDelinquent = useMemo(() => {
      if (!effectiveSelectedCustomer) return false;
      const debt = effectiveSelectedCustomer.currentDebt || 0;
      const limit = effectiveSelectedCustomer.creditLimit || 0;
      // If limit is 0, meaningful credit check might be disabled or unlimited depending on business logic. 
      // Assuming strict: debt > limit and limit > 0
      if (limit > 0 && debt >= limit) return true;
      return false;
   }, [effectiveSelectedCustomer]);

   const reloadCommitments = useCallback(async () => {
      const commitments = await db.get('inventoryCommitments') as any[] || [];
      const map: Record<string, number> = {};
      (commitments || []).forEach(row => {
         const rowWarehouseKey = normalizeScopeKey(row.warehouseId);
         if (rowWarehouseKey && effectiveWarehouseKeys.size > 0 && !effectiveWarehouseKeys.has(rowWarehouseKey)) return;
         map[row.productId] = (map[row.productId] || 0) + Math.max(0, Number(row.qtyCommitted || 0));
      });
      setCommittedByProduct(map);
   }, [effectiveWarehouseKeys, normalizeScopeKey]);

   const reloadReservations = useCallback(async () => {
      const loaded = await db.get('reservations') as Reservation[] || [];
      setReservations((loaded || []).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()));
      await reloadCommitments();
   }, [reloadCommitments]);

   const expireReservationsIfNeeded = useCallback(async () => {
      const loaded = await db.get('reservations') as Reservation[] || [];
      const now = Date.now();
      const expired = (loaded || []).filter(r => r.status === 'ACTIVE' && new Date(r.expiryDate).getTime() < now);
      if (expired.length === 0) {
         setReservations((loaded || []).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()));
         await reloadCommitments();
         return;
      }

      let released = 0;
      for (const reservation of expired) {
         if (reservation.items.some(line=>line.v3SaleAuthority)) {
            try {
               if (!v3Operational?.expireReservation) throw new Error('SYNC_V3_RESERVATION_EXPIRY_NATIVE_REQUIRED');
               if (await v3Operational.expireReservation(reservation.id)) released++;
            } catch (error: any) { setErrorToast(`La reserva ${reservation.code} conserva su estado pendiente: ${error.message || error}`); }
            continue;
         }
         const warehouseId = reservation.warehouseId || defaultSalesWarehouseId || 'wh_central';
         await transferStockToCommitted(reservation.items || [], warehouseId, products, 'RELEASE');
         await db.saveDocument('reservations', {
            ...reservation,
            status: 'EXPIRED',
            expiredAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
         });
         released++;
      }

      const refreshed = await db.get('reservations') as Reservation[] || [];
      setReservations((refreshed || []).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()));
      await reloadCommitments();
      if (released) setErrorToast(`${released} reserva(s) vencida(s). Stock comprometido liberado.`);
      setTimeout(() => setErrorToast(null), 4000);
   }, [defaultSalesWarehouseId, products, reloadCommitments,v3Operational]);

   useEffect(() => {
      reloadReservations().catch(console.error);
      expireReservationsIfNeeded().catch(console.error);

      const timer = window.setInterval(() => {
         expireReservationsIfNeeded().catch(console.error);
      }, 60000);

      return () => window.clearInterval(timer);
   }, [reloadReservations, expireReservationsIfNeeded]);

   const closeRecoverReservationModal = useCallback(() => {
      setShowRecoverReservationModal(false);
      setReservationSearchTerm('');
      setReservationCustomerFilterId(null);
   }, []);

   const openRecoverReservationModal = useCallback(() => {
      setIncomingUberToast(null);
      setReservationSearchTerm('');
      setReservationCustomerFilterId(null);
      setShowRecoverReservationModal(true);
   }, []);

   const openRecoverReservationForSelectedCustomer = useCallback(() => {
      if (!selectedCustomer) {
         openRecoverReservationModal();
         return;
      }
      setReservationSearchTerm('');
      setReservationCustomerFilterId(selectedCustomer.id);
      setShowRecoverReservationModal(true);
   }, [selectedCustomer, openRecoverReservationModal]);

   const showShortErrorToast = useCallback((message: string) => {
      setErrorToast(message);
      window.setTimeout(() => setErrorToast(null), 4000);
   }, []);

   const blockRecoveredUberOrderMutation = useCallback((actionLabel: string) => {
      if (activeV3Reservation || hasV3ReservationCart) { showShortErrorToast('La reserva recuperada conserva sus líneas y su anticipo. Factúrela sin editarla.'); return true; }
      if (!isUberRecoveredReservation(activeRecoveredReservation)) return false;
      showShortErrorToast(`El pedido Uber Eats recuperado no permite ${actionLabel}. Factúralo directamente para mantener la trazabilidad.`);
      return true;
   }, [activeRecoveredReservation, activeV3Reservation,hasV3ReservationCart, showShortErrorToast]);

   const loadUberPendingOrders = useCallback(async (
      options?: { silent?: boolean }
   ): Promise<UberEatsPendingOrder[] | null> => {
      const silent = options?.silent === true;
      if (!silent) {
         setIsLoadingUberPendingOrders(true);
         setUberPendingOrdersError(null);
      }

      try {
         const context = resolveUberEatsPosContext(config, activeTerminalId);
         const orders = await fetchUberEatsPendingOrders(context, 25);
         setUberPendingOrders(orders);
         return orders;
      } catch (error: any) {
         console.warn('⚠️ POSInterface: No se pudieron cargar órdenes Uber Eats pendientes:', error);
         if (!silent) {
            setUberPendingOrders([]);
            setUberPendingOrdersError(error?.message || 'No se pudieron cargar los pedidos Uber Eats.');
         }
         return null;
      } finally {
         if (!silent) {
            setIsLoadingUberPendingOrders(false);
         }
      }
   }, [activeTerminalId, config]);

   const findUberTransactionByOrderId = useCallback((sourceOrderId: string): Transaction | undefined => {
      const normalizedOrderId = String(sourceOrderId || '').trim();
      if (!normalizedOrderId) return undefined;

      return (transactions || []).find((transaction) => {
         const orderId = String(transaction.marketplaceSourceOrderId || transaction.reservationId || '').trim();
         const channel = String(transaction.marketplaceSourceChannel || '').trim().toUpperCase();
         if (!orderId || orderId !== normalizedOrderId) return false;
         if (channel && channel !== 'UBER_EATS') return false;
         return true;
      });
   }, [transactions]);

   const resolveUberDraftProduct = useCallback((draftItem: UberEatsPosDraft['items'][number]): Product | null => {
      const rawItem = draftItem?.raw && typeof draftItem.raw === 'object' ? draftItem.raw : {};
      const externalDataRaw = typeof (rawItem as any).external_data === 'string'
         ? String((rawItem as any).external_data)
         : '';
      let externalData: Record<string, unknown> = {};

      if (externalDataRaw) {
         try {
            const parsed = JSON.parse(externalDataRaw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
               externalData = parsed as Record<string, unknown>;
            }
         } catch {
            // Ignore malformed external_data payloads.
         }
      }

      const candidateTokens = [
         draftItem.external_item_id,
         draftItem.erp_item_id,
         draftItem.sku,
         (rawItem as any).id,
         (rawItem as any).sku,
         (rawItem as any).code,
         (rawItem as any).item_code,
         externalData.item_id,
         externalData.erp_item_id,
         externalData.external_code,
         externalData.sku,
      ]
         .map(normalizeSearchToken)
         .filter(Boolean);

      for (const token of candidateTokens) {
         const matched = marketplaceProductLookup.byReference.get(token);
         if (matched) return matched;
      }

      return marketplaceProductLookup.byName.get(normalizeSearchToken(draftItem.name)) || null;
   }, [marketplaceProductLookup]);

   const persistUberConfirmationState = useCallback(async (
      transaction: Transaction,
      status: NonNullable<Transaction['erpConfirmationStatus']>,
      errorMessage?: string
   ) => {
      try {
         await db.saveDocument('transactions', {
            ...transaction,
            erpConfirmationStatus: status,
            erpConfirmationError: errorMessage,
            erpConfirmedAt: status === 'SYNCED' ? new Date().toISOString() : transaction.erpConfirmedAt,
         });
      } catch (error) {
         console.warn('⚠️ POSInterface: No se pudo persistir estado de confirmación Uber Eats:', error);
      }
   }, []);

   const confirmExistingUberTransaction = useCallback(async (
      sourceOrderId: string,
      transaction: Transaction
   ): Promise<boolean> => {
      try {
         const context = resolveUberEatsPosContext(config, activeTerminalId);
         await confirmUberEatsPosInvoice(context, sourceOrderId, {
            id: transaction.id,
            displayId: transaction.displayId,
         });
         await persistUberConfirmationState(transaction, 'SYNCED');
         setSuccessToast(`ERP confirmado para Uber Eats ${transaction.displayId || sourceOrderId}`);
         await loadUberPendingOrders();
         return true;
      } catch (error: any) {
         await persistUberConfirmationState(transaction, 'ERROR', error?.message || 'No se pudo confirmar la factura Uber Eats.');
         showShortErrorToast(error?.message || 'No se pudo confirmar la factura Uber Eats en ERP.');
         return false;
      }
   }, [activeTerminalId, config, loadUberPendingOrders, persistUberConfirmationState, showShortErrorToast]);

   const handleRecoverReservation = useCallback(async (reservation: Reservation) => {
      if (v3Operational) {
         const mounted = uiLifetime.current.capture();
         const context = v3Operational;
         try {
            if (!context.restoreReservation) throw new Error('SYNC_V3_RESERVATION_CONTRACT_REQUIRED');
            if (cart.length || activeTable || activeDirectV3TicketId) throw new Error('Vacíe el ticket actual antes de recuperar la reserva.');
            const recovery = await scanQueue.current.run(() => mounted() && addContext.current === context,
               () => context.restoreReservation!(reservation.id));
            assertV3UIContext(() => mounted() && addContext.current === context);
            const recoveredItems = recovery.reservation.items.map(line=>({...line,v3ReservationId:recovery.reservation.id}));
            latestAddCart.current = recoveredItems;
            onUpdateCart(recoveredItems);
            onSelectCustomer(recovery.customer);
            setActiveRecoveredReservation(recovery.reservation);
            setActiveV3Reservation(recovery);
            setGlobalDiscount({type:recovery.pricing.discountType,value:recovery.pricing.discountValue});
            setOrderServiceType(recovery.pricing.serviceType);
            closeRecoverReservationModal();
            setSuccessToast(`Reserva ${recovery.reservation.code} cargada`);
         } catch (error: any) { setErrorToast(`No se pudo recuperar la reserva: ${error.message || error}`); }
         return;
      }
      const hydratedItems = (reservation.items || []).map((item, idx) => ({...item,cartId:`RSV-${reservation.id}-${idx}-${Date.now()}`}));
      onUpdateCart(hydratedItems);
      onSelectCustomer(customers.find(c => c.id === reservation.customerId) || null);
      setActiveRecoveredReservation(reservation);
      setOrderServiceType('DINE_IN');
      closeRecoverReservationModal();
      setSuccessToast(`Reserva ${reservation.code} cargada`);
   }, [customers,onSelectCustomer,onUpdateCart,closeRecoverReservationModal,v3Operational,cart.length,activeTable,activeDirectV3TicketId]);

   // Settings/navigation can remount the POS while the cart remains in App. Resolve the durable claim again.
   useEffect(() => {
      if (!v3Operational?.restoreReservation || activeV3Reservation || !hasV3ReservationCart) return;
      let current = true;
      const ids = new Set(cart.map(line=>line.v3ReservationId));
      if (ids.size !== 1 || ids.has(undefined)) { setErrorToast('El ticket no coincide con una única reserva original.'); return; }
      void v3Operational.restoreReservation([...ids][0]!).then(recovery=>{
         if (!current) return;
         assertV3ReservationLines(recovery.reservation,cart);
         onSelectCustomer(recovery.customer);
         setActiveRecoveredReservation(recovery.reservation);
         setActiveV3Reservation(recovery);
         setGlobalDiscount({type:recovery.pricing.discountType,value:recovery.pricing.discountValue});
         setOrderServiceType(recovery.pricing.serviceType);
      }).catch((error:any)=>{ if(current) setErrorToast(`No se pudo restaurar la reserva: ${error.message || error}`); });
      return () => { current = false; };
   },[v3Operational,activeV3Reservation,hasV3ReservationCart,cart,onSelectCustomer]);

   const handleRecoverUberOrder = useCallback(async (order: UberEatsPendingOrder) => {
      const existingTransaction = findUberTransactionByOrderId(order.uberOrderId);
      if (existingTransaction) {
         const confirmed = await confirmExistingUberTransaction(order.uberOrderId, existingTransaction);
         if (confirmed) {
            closeRecoverReservationModal();
         }
         return;
      }

      setIsLoadingUberPendingOrders(true);
      try {
         const context = resolveUberEatsPosContext(config, activeTerminalId);
         const draft = await fetchUberEatsOrderDraft(context, order.uberOrderId);

         if (context.storeId && draft.store_id && context.storeId !== draft.store_id) {
            throw new Error('La orden Uber Eats pertenece a otra tienda ERP y no puede facturarse en esta caja.');
         }

         const unmatchedItems: string[] = [];
         const hydratedItems = draft.items.map((item, idx) => {
            const localProduct = resolveUberDraftProduct(item);
            if (!localProduct) {
               unmatchedItems.push(item.name || `Línea ${idx + 1}`);
               return null;
            }

            const modifierNames = Array.isArray(item.modifiers)
               ? item.modifiers.map((modifier) => String(modifier?.name || '').trim()).filter(Boolean)
               : [];

            return {
               ...localProduct,
               cartId: `UBER-${draft.source_order_id}-${idx}-${Date.now()}`,
               name: item.name || localProduct.name,
               price: Number(item.unit_price || localProduct.price || 0),
               originalPrice: Number(item.unit_price || localProduct.price || 0),
               quantity: Number(item.quantity || 0),
               note: `Uber Eats ${order.displayId || draft.source_order_id}`,
               modifiers: modifierNames,
            };
         }).filter(Boolean) as CartItem[];

         if (unmatchedItems.length > 0) {
            throw new Error(`Faltan artículos en POS para facturar Uber Eats: ${unmatchedItems.join(', ')}`);
         }

         const total = Number(draft.totals?.total || hydratedItems.reduce((sum, item) => sum + (item.price * item.quantity), 0));
         const displayCode = order.displayId || draft.source_order_id.slice(-5).toUpperCase();
         const now = new Date().toISOString();
         const prepaidPayment = draft.payments?.[0];
         const recoveredOrder: Reservation = {
            id: `UBER-${draft.source_order_id}`,
            code: `UE-${displayCode}`,
            qrPayload: JSON.stringify({ type: 'UBER_EATS_ORDER', orderId: draft.source_order_id, displayId: displayCode }),
            customerId: draft.source_order_id,
            customerName: draft.customer?.name || 'Cliente Uber Eats',
            total,
            balancePaid: total,
            expiryDate: now,
            status: 'ACTIVE',
            items: hydratedItems,
            terminalId,
            createdById: currentUser.id,
            createdByName: currentUser.name,
            createdAt: now,
            updatedAt: now,
            sourceChannel: 'UBER_EATS',
            sourceOrderId: draft.source_order_id,
            sourceStoreId: draft.source_store_id,
            tenantId: draft.tenant_id,
            companyId: draft.company_id,
            storeId: draft.store_id,
            sourceStatus: draft.status,
            prepaidPayment: {
               method: 'UBER_EATS',
               label: prepaidPayment?.label || 'Uber Eats',
               amount: Number(prepaidPayment?.amount || total),
               externalReference: prepaidPayment?.external_reference || draft.source_order_id,
            },
         };

         onUpdateCart(hydratedItems);
         onSelectCustomer(null);
         setActiveRecoveredReservation(recoveredOrder);
         setOrderServiceType('DELIVERY');
         setRightSidebarTab('CART');
         closeRecoverReservationModal();
         setSuccessToast(`Pedido Uber Eats ${displayCode} cargado`);
      } catch (error: any) {
         showShortErrorToast(error?.message || 'No se pudo cargar la orden Uber Eats.');
      } finally {
         setIsLoadingUberPendingOrders(false);
      }
   }, [
      activeTerminalId,
      closeRecoverReservationModal,
      config,
      confirmExistingUberTransaction,
      currentUser.id,
      currentUser.name,
      onSelectCustomer,
      onUpdateCart,
      resolveUberDraftProduct,
      setRightSidebarTab,
      showShortErrorToast,
      terminalId,
      findUberTransactionByOrderId,
   ]);

   const activeReservations = useMemo(() => {
      return (reservations || []).filter(r => r.status === 'ACTIVE');
   }, [reservations]);

   useEffect(() => {
      if (!showRecoverReservationModal) return;
      loadUberPendingOrders().catch(console.error);
   }, [showRecoverReservationModal, loadUberPendingOrders]);

   useEffect(() => {
      knownUberOrderIdsRef.current = new Set();
      uberOrdersMonitorPrimedRef.current = false;
      setIncomingUberToast(null);
   }, [activeTerminalId]);

   useEffect(() => {
      let cancelled = false;
      let intervalId: number | null = null;

      const pollUberPendingOrders = async () => {
         const orders = await loadUberPendingOrders({ silent: true });
         if (cancelled || !orders) return;

         const currentIds = new Set(orders.map((order) => order.uberOrderId).filter(Boolean));
         if (!uberOrdersMonitorPrimedRef.current) {
            knownUberOrderIdsRef.current = currentIds;
            uberOrdersMonitorPrimedRef.current = true;
            return;
         }

         const newOrders = orders.filter((order) => !knownUberOrderIdsRef.current.has(order.uberOrderId));
         knownUberOrderIdsRef.current = currentIds;

         if (newOrders.length === 0) return;

         if (shouldShowUberToastAlerts) {
            setIncomingUberToast({
               count: newOrders.length,
               displayIds: newOrders.map((order) => order.displayId || order.uberOrderId).filter(Boolean).slice(0, 3),
            });
         }

         if (shouldAutoOpenUberModal && !showRecoverReservationModal) {
            openRecoverReservationModal();
         }
      };

      try {
         resolveUberEatsPosContext(config, activeTerminalId);
      } catch {
         return;
      }

      void pollUberPendingOrders();
      intervalId = window.setInterval(() => {
         void pollUberPendingOrders();
      }, 30000);

      return () => {
         cancelled = true;
         if (intervalId) window.clearInterval(intervalId);
      };
   }, [
      activeTerminalId,
      config,
      loadUberPendingOrders,
      openRecoverReservationModal,
      shouldAutoOpenUberModal,
      shouldShowUberToastAlerts,
      showRecoverReservationModal,
   ]);

   const activeReservationByScanCode = useMemo(() => {
      const index = new Map<string, Reservation>();
      for (const reservation of activeReservations || []) {
         if (reservation.id) index.set(String(reservation.id), reservation);
         if (reservation.code) index.set(String(reservation.code), reservation);
      }
      return index;
   }, [activeReservations]);

   const selectedCustomerActiveReservationsCount = useMemo(() => {
      if (!selectedCustomer) return 0;
      return activeReservations.filter(r => r.customerId === selectedCustomer.id).length;
   }, [activeReservations, selectedCustomer]);

   const reservationFilterCustomerName = useMemo(() => {
      if (!reservationCustomerFilterId) return '';
      if (selectedCustomer?.id === reservationCustomerFilterId) return selectedCustomer.name;
      const fromCustomers = customers.find(c => c.id === reservationCustomerFilterId)?.name;
      if (fromCustomers) return fromCustomers;
      return activeReservations.find(r => r.customerId === reservationCustomerFilterId)?.customerName || 'Cliente';
   }, [reservationCustomerFilterId, selectedCustomer, customers, activeReservations]);

   const filteredActiveReservations = useMemo(() => {
      const scoped = reservationCustomerFilterId
         ? activeReservations.filter(r => r.customerId === reservationCustomerFilterId)
         : activeReservations;

      const term = reservationSearchTerm.trim().toLowerCase();
      if (!term) return scoped;
      return scoped.filter(r =>
         r.customerName.toLowerCase().includes(term) ||
         (r.customerId || '').toLowerCase().includes(term) ||
         r.code.toLowerCase().includes(term) ||
         r.id.toLowerCase().includes(term)
      );
   }, [activeReservations, reservationSearchTerm, reservationCustomerFilterId]);

   const filteredUberPendingOrders = useMemo(() => {
      if (reservationCustomerFilterId) return [];

      const term = reservationSearchTerm.trim().toLowerCase();
      if (!term) return uberPendingOrders;

      return uberPendingOrders.filter((order) => {
         return [
            order.customerName,
            order.displayId,
            order.uberOrderId,
            order.status,
         ].some((value) => normalizeSearchToken(value).includes(term));
      });
   }, [reservationCustomerFilterId, reservationSearchTerm, uberPendingOrders]);

   const recoverableOrders = useMemo<RecoverableOrderEntry[]>(() => {
      return [
         ...filteredUberPendingOrders.map((order) => ({ kind: 'UBER_EATS' as const, order })),
         ...filteredActiveReservations.map((reservation) => ({ kind: 'RESERVATION' as const, reservation })),
      ];
   }, [filteredActiveReservations, filteredUberPendingOrders]);

   const handleRedeemCoupon = () => {
      if (blockRecoveredUberOrderMutation('aplicar cupones')) return;

      const normalizedCouponCode = couponCode.trim().toUpperCase();
      if (!normalizedCouponCode) return;

      if (redeemedCoupon) {
         alert(`Ya hay un cupón aplicado en este ticket: ${redeemedCoupon.code}. Finalice o limpie el ticket antes de aplicar otro.`);
         return;
      }

      const cartSubtotal = cart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
      if (!Number.isFinite(cartSubtotal) || cartSubtotal <= 0) {
         alert('Agregue al menos un artículo antes de aplicar el cupón.');
         return;
      }

      const result = couponService.validateCoupon(
         normalizedCouponCode,
         config,
         cartSubtotal,
         effectiveSelectedCustomer?.id
      );

      if (result.success) {
         if (result.benefit) {
            if (result.benefit.type === 'PERCENT') {
               setGlobalDiscount({ type: 'PERCENT', value: result.benefit.value });
            } else if (result.benefit.type === 'FIXED_AMOUNT') {
               setGlobalDiscount({ type: 'FIXED', value: result.benefit.value });
            }
            if (result.coupon) {
               setRedeemedCoupon({
                  id: result.coupon.id,
                  code: result.coupon.code,
                  campaignId: result.coupon.campaignId,
                  assignedTo: result.coupon.assignedTo
               });
            }
            alert(`¡Cupón Aplicado!\n${result.benefit.description}`);
            setShowCouponModal(false);
            setCouponCode('');
            returnToTicketView();
         }
      } else {
         alert(`Error: ${result.error}`);
      }
   };

   const commitAppliedCoupon = useCallback((transaction?: Transaction | null) => {
      if (!redeemedCoupon || !transaction) return;

      onUpdateConfig(couponService.commitCouponRedemption(
         redeemedCoupon.id,
         transaction.displayId || transaction.id,
         terminalId,
         config
      ));
   }, [config, onUpdateConfig, redeemedCoupon, terminalId]);

   const activeTariffTokens = useMemo(
      () => new Set([activeTariffId, activeTariff?.id, (activeTariff as any)?.code].map(normalizeSearchToken).filter(Boolean)),
      [activeTariffId, activeTariff]
   );

   const productTariffPriceById = useMemo(() => {
      const index = new Map<string, number | null>();
      for (const product of products || []) {
         if (!product?.id) continue;
         index.set(product.id, resolveActiveTariffPrice(product, activeTariffTokens, productPriceIndex));
      }
      return index;
   }, [activeTariffTokens, productPriceIndex, products]);

   const getTariffPrice = useCallback((p: Product) => {
      if (v3Operational && isV3UsdTariff(activeTariff?.currency)) {
         return p.v3SaleAuthority?.tariffId === activeTariffId && p.tariffConversion ? p.price : null;
      }
      if (p.tariffConversion && p.v3SaleAuthority?.tariffId === activeTariffId) return p.price;
      const issued=dispatchView.catalogues[p.id]?.commercialItem.metadata?.tariffs?.find((row:any)=>row.tariffId===activeTariffId);if(issued?.price!=null&&Number.isFinite(Number(issued.price)))return Number(issued.price);
      if (p?.id && productTariffPriceById.has(p.id)) {
         return productTariffPriceById.get(p.id) ?? null;
      }
      return resolveActiveTariffPrice(p, activeTariffTokens, productPriceIndex);
   }, [activeTariffTokens, productPriceIndex, productTariffPriceById,activeTariffId,activeTariff?.currency,dispatchView,v3Operational]);

   const productHasBasePrice = useCallback((p: Product) => {
      const price = Number(p?.price);
      return Number.isFinite(price) && price >= 0;
   }, []);

   const productHasActiveTariff = useCallback((p: Product) => p.v3SaleAuthority
      ? p.v3SaleAuthority.tariffId === activeTariffId && getTariffPrice(p) !== null
      : getTariffPrice(p) !== null || productHasBasePrice(p), [activeTariffId, getTariffPrice, productHasBasePrice]);

   const getProductPrice = useCallback((p: Product) => {
      const tariffPrice = getTariffPrice(p);
      if (tariffPrice !== null) return tariffPrice;
      const basePrice = Number(p?.price);
      return Number.isFinite(basePrice) && basePrice >= 0 ? basePrice : 0;
   }, [getTariffPrice]);

   const productCodeIndex = useMemo(() => {
      tableLatencyQaMark('PRICE_RESOLUTION_START', { products: products.length });
      const index = new Map<string, { product: Product; price: number; modifiers: string[]; selectedVariant?: ProductVariant; variantInfo?: string }>();
      const addCode = (code: unknown, value: { product: Product; price: number; modifiers: string[]; selectedVariant?: ProductVariant; variantInfo?: string }) => {
         if (Array.isArray(code)) {
            code.forEach((entry) => addCode(entry, value));
            return;
         }
         const normalized = String(code || '').trim();
         if (!normalized || index.has(normalized)) return;
         index.set(normalized, value);
      };

      for (const product of products || []) {
         if (!product || !productHasActiveTariff(product)) continue;
         const baseMatch = { product, price: getProductPrice(product), modifiers: [] as string[] };
         addCode(product.id, baseMatch);
         addCode(product.barcode, baseMatch);
         addCode((product as any).sku, baseMatch);
         addCode((product as any).item_code, baseMatch);
         addCode((product as any).code, baseMatch);

         for (const variant of product.variants || []) {
            const modifiersList = Object.values(variant.attributeValues || {}).map((value) => String(value || ''));
            const variantInfo = Object.entries(variant.attributeValues || {})
               .map(([key, value]) => `${key}: ${value}`)
               .join(' · ');
            const variantMatch = {
               product,
               price: resolveVariantSalesPrice(variant, baseMatch.price),
               modifiers: modifiersList,
               selectedVariant: variant,
               variantInfo,
            };
            addCode(variant.sku, variantMatch);
            addCode(variant.barcode, variantMatch);
         }
      }

      tableLatencyQaMark('PRICE_RESOLUTION_END', { indexedCodes: index.size });
      return index;
   }, [getProductPrice, productHasActiveTariff, products]);

   const handleLoyaltyScan = useCallback((code: string) => {
      // Find customer by loyalty card or gift card
      const customer = (customers || []).find(c =>
         c.cards?.some(card => card.cardNumber === code && card.status === 'ACTIVE') ||
         c.loyalty?.cardNumber === code // Backward compatibility
      );

      if (customer) {
         onSelectCustomer(customer);
         setShowLoyaltyModal(false);
         // Optional: Show success toast/alert
         // alert(`Cliente asignado: ${customer.name}`);
      } else {
         alert("Tarjeta no encontrada o inactiva.");
      }
   }, [customers, onSelectCustomer]);

   const getCartInventoryDemandByProduct = useCallback((items: CartItem[]): Record<string, number> => {
      const demand: Record<string, number> = {};

      for (const cartItem of items || []) {
         const quantity = presentationInventoryQuantity(cartItem);
         if (quantity <= 0) continue;

         const deductions = calculateInventoryDeductions(cartItem, quantity, products);
         for (const deduction of deductions) {
            demand[deduction.productId] = (demand[deduction.productId] || 0) + Math.max(0, Number(deduction.quantityToDeduct || 0));
         }
      }

      return demand;
   }, [products]);

   const cartInventoryDemandByProduct = useMemo(
      () => getCartInventoryDemandByProduct(cart as CartItem[]),
      [cart, getCartInventoryDemandByProduct]
   );

   const cartQuantityByProduct = useMemo(() => {
      const quantities: Record<string, number> = {};
      for (const item of cart || []) {
         if (!item?.id) continue;
         quantities[item.id] = (quantities[item.id] || 0) + presentationInventoryQuantity(item);
      }
      return quantities;
   }, [cart]);

   const canAddItemToCart = useCallback((product: Product, quantityToAdd: number = 1, options?: { skipStockValidation?: boolean }): boolean => {
      // 0. Sellable check
      if (product.is_sellable === false) {
         setErrorToast(`Artículo no disponible para la venta (Insumo)`);
         setTimeout(() => setErrorToast(null), 3500);
         return false;
      }

      if (!productHasActiveTariff(product)) {
         setErrorToast('Artículo no disponible en la tarifa activa.');
         setTimeout(() => setErrorToast(null), 3500);
         return false;
      }

      const activeWarehouses = resolveProductActiveWarehouseIds(product, warehouses);
      if (activeWarehouses.length === 0) {
         setErrorToast('Artículo sin almacén asignado. Configure el producto antes de venderlo.');
         setTimeout(() => setErrorToast(null), 3500);
         return false;
      }

      // 1. Warehouse enablement check
      if (!productMatchesTerminalWarehouse(product)) {
         setErrorToast(`Artículo no habilitado en este almacén. (${getTerminalWarehouseName()})`);
         setTimeout(() => setErrorToast(null), 3500);
         return false;
      }

      // 2. Stock validation
      if (!options?.skipStockValidation) {
         const consumptionMode = resolveInventoryConsumptionMode(product);
         if (consumptionMode === 'COMPONENTS' && quantityToAdd > 0) {
            const componentDeductions = calculateInventoryDeductions(product, quantityToAdd, products);
            const consolidatedDemand = componentDeductions.reduce<Record<string, number>>((acc, row) => {
               acc[row.productId] = (acc[row.productId] || 0) + Math.max(0, Number(row.quantityToDeduct || 0));
               return acc;
            }, {});

            for (const [componentId, qtyNeeded] of Object.entries(consolidatedDemand)) {
               const component = productById.get(componentId);
               if (!component) {
                  setErrorToast(`El kit ${product.name} no tiene completos sus componentes en POS.`);
                  setTimeout(() => setErrorToast(null), 3500);
                  return false;
               }

               if (!requiresProductStockAvailability(component)) continue;
               const currentStock = getScopedProductStock(component);
               if (!Number.isFinite(currentStock)) { setErrorToast('Inventario no disponible para validar el componente.'); return false; }
               const committedQty = committedByProduct[componentId] || 0;
               const inCartQty = cartInventoryDemandByProduct[componentId] || 0;
               const availableStock = Math.max(0, currentStock - committedQty);
               const totalRequested = inCartQty + qtyNeeded;

               if (totalRequested > availableStock) {
                  setErrorToast(`Stock insuficiente en componente ${component.name}. Disponible: ${availableStock}. Requerido: ${totalRequested}`);
                  setTimeout(() => setErrorToast(null), 3500);
                  return false;
               }
            }

            return true;
         }

         if (!((dispatchLocalAuthority||dispatchProjection?.mode==='WAREHOUSE_DISPATCH')&&(product.type==='SERVICE'||product.isInventoriable===false))&&requiresProductStockAvailability(product)) {
            const currentStock = getScopedProductStock(product);
            if (!Number.isFinite(currentStock)) { setErrorToast('Inventario no disponible para validar el artículo.'); return false; }
            const committedQty = product.v3SaleAuthority ? 0 : committedByProduct[product.id] || 0;
            const availableStock = Math.max(0, currentStock - committedQty);
            const inCartQty = cartQuantityByProduct[product.id] || 0;
            const totalRequested = inCartQty + quantityToAdd;

            if (totalRequested > availableStock) {
               setErrorToast(`Stock insuficiente. Disponible: ${availableStock}. En carrito: ${inCartQty}`);
               setTimeout(() => setErrorToast(null), 3500);
               return false;
            }
         }
      }

      return true;
   }, [dispatchLocalAuthority,dispatchProjection?.mode,activeTerminalConfig, cartInventoryDemandByProduct, cartQuantityByProduct, committedByProduct, config.features?.stockTracking, getScopedProductStock, getTerminalWarehouseName, productById, productHasActiveTariff, productMatchesTerminalWarehouse, products, warehouses]);

   const [lastAddedCartId, setLastAddedCartId] = useState<string | null>(null);
   const pendingAddCommit = useRef<{ trace: PosInteractionTrace; line: CartItem } | null>(null);
   useLayoutEffect(() => {
      const pending = pendingAddCommit.current;
      if (!pending || !cart.some(item => item.cartId === pending.line.cartId && item.quantity === pending.line.quantity)) return;
      pendingAddCommit.current = null;
      markInteractionStage(pending.trace, 'ADD_CART_COMMIT');
      commitInteractionDestination(pending.trace, 'POS_ADD_ITEM', undefined, uiLifetime.current.capture());
   }, [cart]);
   useLayoutEffect(() => () => {
      finishInteraction(pendingAddCommit.current?.trace, 'cancelled');
      pendingAddCommit.current = null;
   }, []);
   const latestAddCart = useRef(cart);
   latestAddCart.current = cart;
   const addQueue = useRef(new V3OperationalUIQueue());
   const scanQueue = useRef(new V3OperationalUIQueue());
   const addContext = useRef(v3Operational);
   addContext.current = v3Operational;
   const uiLifetime = useRef(new V3OperationalUILifetime());
   useLayoutEffect(() => {
      addContext.current = v3Operational;
      uiLifetime.current.activate();
      return () => { uiLifetime.current.retire(); addContext.current = undefined; };
   }, []);

   const rejectFormatQuickReturn = useCallback((product: Product, returnMode = isReturnMode): boolean => {
      try { if(returnMode)assertInventoryPresentationReturnAllowed(product);assertOriginalSaleForFormatReturn(product,returnMode); return false; }
      catch { setErrorToast('Selecciona el ticket original para devolver esta presentación.'); return true; }
   }, [isReturnMode]);

   const performAddToCart = useCallback(async (trace: PosInteractionTrace, args: [
      product: Product, quantity?: number, priceOverride?: number, modifiers?: string[], trackingData?: any[],
      selectedVariant?: ProductVariant, variantInfo?: string, note?: string, restaurantConfig?: CartItem['restaurantConfig'],
      consignmentPatch?: Pick<CartItem, 'consignmentId' | 'consignmentDocumentNo' | 'consignmentLineId'>
   ]) => {
      const [sourceProduct, quantity = 1, priceOverride, sourceModifiers, trackingData, selectedVariant, variantInfo, note, restaurantConfig, consignmentPatch] = args;
      let product = sourceProduct;
      let modifiers = sourceModifiers;
      if (v3Operational?.canAddCatalogItem?.() === false) {
         finishInteraction(trace, 'cancelled');
         return false;
      }
      if (rejectFormatQuickReturn(product,isReturnMode || quantity < 0)) {
         finishInteraction(trace, 'cancelled');
         return false;
      }
      if(product.inventoryPresentationMaster){const {inventoryPresentationMaster:_overlay,...source}=product;product=source;}
      const mounted = uiLifetime.current.capture();
      const isCurrent = () => mounted() && addContext.current === v3Operational
         && v3Operational?.canAddCatalogItem?.() !== false;
      let failed = false;
      const markCartUpdate = (line: CartItem) => {
         finishInteraction(pendingAddCommit.current?.trace, 'cancelled');
         pendingAddCommit.current = { trace, line };
         expectInteractionDestination(trace, 'POS_ADD_ITEM');
         markInteractionStateUpdate(trace, (cart || []).length + 2);
      };
      try {
      if (v3Operational) {
         if (isV3UsdTariff(activeTariff?.currency) && getTariffPrice(product) === null) {
            throw Error('SYNC_V3_TARIFF_FX_REQUIRED');
         }
         if (consignmentPatch || modifiers?.length && !restaurantConfig && !selectedVariant) {
            throw new Error('SYNC_V3_ADVANCED_ARTICLE_CONTRACT_REQUIRED');
         }
         if(!(product.operationalFlags?.usesLots||product.operationalFlags?.usesSerial)||trackingData) {
            try { await measureInteractionStage(trace, 'ADD_VALIDATE_START', 'ADD_VALIDATE_END', () => v3Operational.validate([...latestAddCart.current, { ...product, variantId: selectedVariant?.id || selectedVariant?.variantId, variantSku: selectedVariant?.sku, price: priceOverride ?? resolveVariantSalesPrice(selectedVariant, getProductPrice(product)), originalPrice: priceOverride ?? resolveVariantSalesPrice(selectedVariant, getProductPrice(product)), quantity, modifiers, note, trackingData:trackingData?trackingSelectionsForCart(trackingData,product,'candidate-validation'):undefined, restaurantConfig, selected_modifiers: restaurantConfig?.selected_modifiers, selected_combo_items: restaurantConfig?.selected_combo_items, selected_fraction_parts: restaurantConfig?.selected_fraction_parts, cartId: 'candidate-validation' } as CartItem], { ticketId: activeTable?.currentOrderId || activeDirectV3TicketId, claimId: activeDirectV3TicketId, reservationId:activeV3Reservation?.reservation.id,reservationClaimId:activeV3Reservation?.claimId, tableId: activeTable?.id === undefined ? undefined : String(activeTable.id) }, trace)); } catch (error: any) {
            if (String(error?.message || '').includes('SYNC_V3_WAREHOUSE_UNAVAILABLE')) { openWarehousePrompt(product); return false; }
            throw error;
         }
         }
         assertV3UIContext(isCurrent);
         if(restaurantConfig)modifiers=[...(restaurantConfig.selected_modifiers||[]).map((row:any)=>row.name),...(restaurantConfig.selected_combo_items||[]).map((row:any)=>row.name),...(note?[`Nota: ${note}`]:[])];
      }
      if (blockRecoveredUberOrderMutation('agregar artículos adicionales')) return;
      const authorize = () => authorizeSubtotalizedEdit('Agregar artículo a ticket subtotalizado');
      const authorized = await measureInteractionStage(trace, 'ADD_AUTHORIZATION_START', 'ADD_AUTHORIZATION_END',
         () => v3Operational ? authorizeV3UIContext(isCurrent, authorize) : authorize());
      if (!authorized) return;
      if (quantity > 0 && !ensureSalesWithOpenZPermission()) return;
      if (!canAddItemToCart(product, (product as CartItem).inventoryPresentation?presentationBaseQuantity(quantity,(product as CartItem).inventoryPresentation!.format.factor):quantity, { skipStockValidation: Boolean(consignmentPatch?.consignmentLineId) })) return;

      // TRACEABILITY INTERCEPTION
      const usesLots = product.operationalFlags?.usesLots;
      const usesSerial = product.operationalFlags?.usesSerial;
      if ((usesLots || usesSerial) && !trackingData) {
         setPendingTrackingProduct({ product, quantity, price: priceOverride, modifiers,selectedVariant,variantInfo,note,restaurantConfig });
         return 'pending' as const;
      }

      const finalPrice = priceOverride ?? resolveVariantSalesPrice(selectedVariant, getProductPrice(product));
      const lineIdentityKey = productLineIdentityKey(product, finalPrice);
      const consignmentIdentityKey = consignmentPatch?.consignmentLineId || '';
      const modifiersString = buildModifierSignature(modifiers);
      const variantSku = selectedVariant?.sku;
      const variantId = selectedVariant?.id || selectedVariant?.variantId;
      const variantBarcodes = Array.isArray(selectedVariant?.barcode)
         ? selectedVariant.barcode.map((value) => String(value || '').trim()).filter(Boolean)
         : [];
      const effectiveTaxIds = resolveEffectiveTaxIds(product.appliedTaxIds, activeTerminalConfig, product.taxable);
      const taxSignature = effectiveTaxIds.slice().sort().join('|');
      const productRestaurantConfig = resolveRestaurantProductConfig(product);
      const productionAreaId = resolveProductionAreaId(product);
      const lineRestaurantConfig = restaurantConfig
         ? {
            ...restaurantConfig,
            product_type: restaurantConfig.product_type || productRestaurantConfig.product_type,
            production_area_id: restaurantConfig.production_area_id || productionAreaId || undefined,
         }
         : undefined;

      // We look for existing item in the stable 'cart' prop/state instead of inside the setter
      // to avoid using setter for logic that triggers side effects.
      const existing = (v3Operational ? latestAddCart.current : cart || []).find(i => {
         const iMods = buildModifierSignature(i.modifiers);
         const existingTaxSignature = resolveEffectiveTaxIds(i.appliedTaxIds, activeTerminalConfig, i.taxable).slice().sort().join('|');
         const existingIdentityKey = String((i as any).cartIdentityKey || productLineIdentityKey(i, i.price));
         const existingConsignmentKey = i.consignmentLineId || '';
         return !trackingData?.length&&!i.trackingData?.length&&!i.articleFormat && !i.inventoryPresentation && !(product as CartItem).inventoryPresentation && existingIdentityKey === lineIdentityKey
            && (i.salespersonId || '') === (activeTableSellerId || '')
            && !i.subtotalizedAt
            && Math.sign(Number(i.quantity || 0)) === Math.sign(quantity)
            && existingConsignmentKey === consignmentIdentityKey
            && (i.variantSku || '') === (variantSku || '')
            && iMods === modifiersString
            && (!v3Operational || JSON.stringify([i.restaurantConfig,i.note]) === JSON.stringify([lineRestaurantConfig,note]))
            && i.price === finalPrice
            && existingTaxSignature === taxSignature
            && sameWeightPresentation(i.weightPresentation, (product as CartItem).weightPresentation);
      });

      let targetCartId: string;
      if (v3Operational) assertV3UIContext(isCurrent);

      if (existing && !usesSerial && !existing.dispatched) {
         targetCartId = existing.cartId!;

         const updatedItem = {
               ...existing,
               quantity: existing.quantity + quantity,
               isReturnLine: existing.isReturnLine || quantity < 0,
               appliedTaxIds: effectiveTaxIds,
               createdAt: existing.createdAt || new Date().toISOString(),
               production_area_id: resolveProductionAreaId(existing) || productionAreaId || undefined,
               ...consignmentPatch,
            };
         markCartUpdate(updatedItem);
         if (v3Operational) latestAddCart.current = [updatedItem, ...latestAddCart.current.filter(i => i.cartId !== existing.cartId)];
         onUpdateCart(prev => {
            return [updatedItem, ...prev.filter(i => i.cartId !== existing.cartId)];
         });
      } else {
         const newCartId = dispatchProjection?.mode==='WAREHOUSE_DISPATCH'?createUuid():Math.random().toString(36).substr(2, 9);
         targetCartId = newCartId;
         const newItem = {
            ...product,
            cartId: newCartId,
            salespersonId: activeTableSellerId,
            createdAt: new Date().toISOString(),
            quantity,
            isReturnLine: quantity < 0,
            price: finalPrice,
            modifiers,
            note,
            restaurantConfig: lineRestaurantConfig,
            selected_modifiers: lineRestaurantConfig?.selected_modifiers,
            selected_fraction_parts: lineRestaurantConfig?.selected_fraction_parts || lineRestaurantConfig?.fractions,
            selected_combo_items: lineRestaurantConfig?.selected_combo_items,
            product_type: productRestaurantConfig.product_type || product.product_type,
            variantSku,
            variantId,
            variantBarcodes,
            variantInfo,
            appliedTaxIds: effectiveTaxIds,
            production_area_id: productionAreaId || undefined,
            originalPrice: (product as CartItem).inventoryPresentation || restaurantConfig || v3Operational && selectedVariant ? finalPrice : getProductPrice(product),
            trackingData:v3Operational&&trackingData?trackingSelectionsForCart(trackingData,product,newCartId):trackingData,
            ...consignmentPatch,
         };
         markCartUpdate(newItem);
         if (v3Operational) latestAddCart.current = [newItem, ...latestAddCart.current];
         onUpdateCart(prev => [newItem, ...prev]);
      }

      // SIDE EFFECT: Move outside the state update sequence to avoid React "rendering update" warning
      setLastAddedCartId(targetCartId);
      markInteractionStage(trace, 'HANDLER_END');
      return true;
      } catch (error: any) {
         failed = true;
         if (!v3Operational) throw error;
         markSettingsReturnV3Failure('add', error);
         setErrorToast(describeV3Error(error));
         return false;
      } finally {
         if (trace.stages.HANDLER_END === undefined) markInteractionStage(trace, 'HANDLER_END');
         if (failed) finishInteraction(trace, 'failed');
         else if (!trace.renderTarget) finishInteraction(trace, 'cancelled');
      }
   }, [dispatchProjection?.mode, activeTable?.currentOrderId, activeTable?.id, activeDirectV3TicketId, activeTableSellerId, activeTerminalConfig, activeTariff?.currency, authorizeSubtotalizedEdit, blockRecoveredUberOrderMutation, canAddItemToCart, cart, ensureSalesWithOpenZPermission, getProductPrice, getTariffPrice, onUpdateCart, v3Operational, rejectFormatQuickReturn, isReturnMode]);
   const addToCart = useCallback((...args: Parameters<typeof performAddToCart>[1]) => {
      if (rejectFormatQuickReturn(args[0],isReturnMode || Number(args[1] ?? 1) < 0)) return Promise.resolve(false);
      const cardTrace = activeAddTraceRef.current;
      const trace = cardTrace?.operation === 'ADD_TICKET_ITEM'
         ? cardTrace : beginPosInteraction('ADD_TICKET_ITEM', { source: cardTrace?.operation === 'BARCODE_SCAN' ? 'barcode' : 'programmatic' });
      trace.destinationMode = true;
      if (cardTrace === trace) activeAddTraceRef.current = null;
      markInteractionStage(trace, 'ADD_QUEUE_START');
      const add = () => {
         markInteractionStage(trace, 'ADD_QUEUE_END');
         return performAddToCart(trace, args);
      };
      if (!v3Operational) return add();
      const context = v3Operational;
      const mounted = uiLifetime.current.capture();
      return addQueue.current.run(() => mounted() && addContext.current === context, add)
         .catch((error: any) => {
            markInteractionStage(trace, 'ADD_QUEUE_END');
            markSettingsReturnV3Failure('add-ui-queue', error);
            finishInteraction(trace, 'failed');
            setErrorToast(describeV3Error(error));
            return false;
         });
   }, [performAddToCart, v3Operational, rejectFormatQuickReturn, isReturnMode]);

   const addSelectedFormat = useCallback(async (product: Product, format: ArticleFormat, price: number, quantity = 1, modifiers: string[] = [],trackingData?:Parameters<typeof trackingSelectionsForCart>[0]) => {
      if (rejectFormatQuickReturn(product,isReturnMode || quantity < 0)) { setFormatSelection(null); return false; }
      if (product.tariffConversion) { setErrorToast(describeV3Error(Error('SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED'))); return false; }
      if (!articleFormatsEnabled) { setErrorToast('Presentaciones pendientes de habilitación'); return false; }
      const context = v3Operational;
      if (context?.canAddCatalogItem?.() === false) return false;
      const mounted = uiLifetime.current.capture();
      const isCurrent = () => mounted() && addContext.current === context
         && context?.canAddCatalogItem?.() !== false;
      const operation = async () => {
         try {
            if (blockRecoveredUberOrderMutation('agregar artículos adicionales')) return false;
            const authorize = () => authorizeSubtotalizedEdit('Agregar presentación a ticket subtotalizado');
            if (!(context ? await authorizeV3UIContext(isCurrent,authorize) : await authorize())) return false;
            if (!ensureSalesWithOpenZPermission()) return false;
            if (!canAddItemToCart(product,toBaseQuantity(quantity,format.factor))) return false;
            if(dispatchLocalAuthority&&(product.operationalFlags?.usesLots||product.operationalFlags?.usesSerial)&&!trackingData){setFormatSelection(null);setPendingTrackingProduct({product,quantity,price,modifiers,format});return 'pending' as const;}
            const selectedProduct = { ...product,...(dispatchLocalAuthority?{variantId:format.variantId||undefined}:{}), appliedTaxIds: resolveEffectiveTaxIds(product.appliedTaxIds,activeTerminalConfig,product.taxable) };
            const previous = latestAddCart.current;
            const created=addFormatLine(trackingData?[]:previous,selectedProduct,format,quantity,price,createUuid(),modifiers);
            const next=trackingData?[{...created[0],trackingData:trackingSelectionsForCart(trackingData,product,created[0].cartId)},...previous]:created;
            if (context && !formatRuntime&&!dispatchLocalAuthority) {
               await context.validate(next,{ticketId:activeTable?.currentOrderId || activeDirectV3TicketId,claimId:activeDirectV3TicketId,reservationId:activeV3Reservation?.reservation.id,reservationClaimId:activeV3Reservation?.claimId,tableId:activeTable?.id === undefined ? undefined : String(activeTable.id)});
               assertV3UIContext(isCurrent);
            }
            latestAddCart.current = next;
            onUpdateCart(next);
            setFormatSelection(null);
            setErrorToast(null);
            return true;
         } catch (error) { setErrorToast(error instanceof Error ? error.message : 'Presentación no válida'); return false; }
      };
      return context ? addQueue.current.run(isCurrent,operation) : operation();
   },[rejectFormatQuickReturn,isReturnMode,articleFormatsEnabled,formatRuntime,dispatchLocalAuthority,v3Operational,blockRecoveredUberOrderMutation,authorizeSubtotalizedEdit,ensureSalesWithOpenZPermission,canAddItemToCart,activeTerminalConfig,activeTable?.currentOrderId,activeTable?.id,activeDirectV3TicketId,onUpdateCart]);

   const addSelectedPresentation=useCallback((product:Product,formatId:string,quantity=1)=>{
      try{
         assertInventoryPresentationEligible(product);
         const master=product.inventoryPresentationMaster;if(!master)throw Error('INVENTORY_PRESENTATION_MASTER_REQUIRED');
         if(isReturnMode||quantity<=0)assertInventoryPresentationReturnAllowed(product);
         const selected=master.formats.find(f=>f.id===formatId&&f.active&&f.allowSale);if(!selected)throw Error('INVENTORY_PRESENTATION_SALE_NOT_ALLOWED');
         const {inventoryPresentationMaster:_overlay,...source}=product;
         const sourceCommercialPrice=presentationUnitPrice(selected,activeTariffId,master);
         const tariffConversion=product.tariffConversion?{...product.tariffConversion,sourceCommercialPrice}:undefined;
         const price=tariffConversion?convertV3TariffPrice(sourceCommercialPrice,tariffConversion):sourceCommercialPrice;
         const line={...source,price,originalPrice:price,...(tariffConversion?{tariffConversion}:{}),inventoryPresentation:{schemaVersion:1 as const,itemId:master.itemId,variantId:null,format:presentationFormatSnapshot(selected),commercialQuantity:quantity,baseQuantity:presentationBaseQuantity(quantity,selected.factor),tariffId:activeTariffId,masterRevision:master.masterRevision}};
         clearPresentationSelection();return addToCart(line as CartItem,quantity,price);
      }catch(error){setErrorToast(error instanceof Error?error.message:String(error));return Promise.resolve(false);}
   },[activeTariffId,isReturnMode,addToCart,clearPresentationSelection]);

   const presentationTariff = useRef(activeTariffId);
   presentationTariff.current = activeTariffId;
   const confirmSalePresentation = async (product: Product, formatId: string) => {
      if (presentationConfirmation.current) return;
      const preparation = presentationPreparationRef.current;
      if (!preparation) {
         clearPresentationSelection();
         setErrorToast('La presentación ya no está disponible. Vuelve a buscar el artículo.');
         return;
      }
      const confirmation = {};
      const mounted = uiLifetime.current.capture();
      const isCurrent = () => presentationConfirmation.current === confirmation
         && mounted() && addContext.current === v3Operational && presentationPreparationRef.current === preparation
         && v3Operational?.canAddCatalogItem?.() !== false;
      presentationConfirmation.current = confirmation;
      setConfirmingPresentation(true);
      setPresentationConfirmationMessage('');
      try {
         const master = await readVerifiedSalePresentation(preparation.runtime, preparation.ready, product.id);
         if (!isCurrent()) return;
         if (!master) {
            clearPresentationSelection();
            setErrorToast('La presentación ya no está disponible. Vuelve a buscar el artículo.');
            return;
         }
         if (master.masterRevision !== product.inventoryPresentationMaster?.masterRevision
             || presentationTariff.current !== activeTariffId) {
            setPresentationSelection({ ...product, inventoryPresentationMaster: master });
            setPresentationConfirmationMessage('Las presentaciones o sus precios cambiaron. Vuelve a elegir una opción.');
            return;
         }
         const isCurrentSearch = retailPresentationSearch.current;
         const added = await addSelectedPresentation(product, formatId);
         if (added) clearRetailFormatSearch(isCurrentSearch);
      } catch (error) {
         if (isCurrent()) setPresentationConfirmationMessage(describePresentationError(error));
      } finally {
         if (presentationConfirmation.current === confirmation) {
            presentationConfirmation.current = null;
            if (mounted()) setConfirmingPresentation(false);
         }
      }
   };

   /** The sale warehouse is a single terminal setting; offer it when the article is not active there. */
   const openWarehousePrompt = useCallback((product: Product) => {
      const storeId = String(activeTerminalConfig?.erpBinding?.storeId || '');
      const active = (product.activeInWarehouses || []).map(String);
      const candidates = (warehouses || [])
         .filter(row => (!storeId || !row.storeId || String(row.storeId) === storeId) && active.includes(String(row.id)))
         .map(row => ({ id: String(row.id), name: row.name || row.code || String(row.id), code: row.code }));
      if (!candidates.length) {
         setErrorToast('Este artículo no está activo en ningún almacén de esta sucursal. Pídele al administrador que lo active en el ERP.');
         return;
      }
      setWarehousePrompt({ product, candidates });
   }, [warehouses, activeTerminalConfig?.erpBinding?.storeId]);

   const applySaleWarehouse = useCallback((warehouseId: string) => {
      const target = (warehouses || []).find(row => String(row.id) === warehouseId);
      const terminalId = activeTerminal?.id;
      onUpdateConfig({
         ...config,
         terminals: (config.terminals || []).map(terminal => terminal.id !== terminalId ? terminal : ({
            ...terminal,
            config: {
               ...terminal.config,
               inventoryScope: {
                  ...(terminal.config.inventoryScope as Record<string, unknown> || {}),
                  defaultSalesWarehouseId: warehouseId,
                  ...(target ? { defaultWarehouse: target } : {}),
               } as typeof terminal.config.inventoryScope,
            },
         })),
      });
      setWarehousePrompt(null);
      setSuccessToast(`Almacén de venta de la caja: ${target?.name || warehouseId}. Toca el artículo de nuevo.`);
   }, [warehouses, activeTerminal?.id, config, onUpdateConfig]);

   const handleProductClick = useCallback(async (product: Product, preview: SalePresentationPreview | null = null, isCurrentSelection?: () => boolean) => {
      if (rejectFormatQuickReturn(product)) return;
      if (Date.now() < suppressProductInputUntilMs || v3Operational?.canAddCatalogItem?.() === false) return;
      // MOBILE INTERCEPTION
      if (isMobileViewport && !defaultSalesWarehouseId) {
         setPendingProductToAdd(product);
         setShowMobileConfigModal(true);
         return;
      }

      const isWeighted = isWeightedProduct(product);
      const hasVariants = (product.variants || []).length > 0 || (product.attributes || []).length > 0;
      const hasRestaurantConfig = productHasRestaurantConfiguration(product) || Boolean(
         (product.availableModifiers || []).length > 0
         || (product.modifier_groups || product.modifierGroups || []).length > 0
         || (product.combo_groups || product.comboGroups || []).length > 0
         || (product.fraction_rule || product.fractionRule)
         || (product.note_presets || product.notePresets || []).length > 0
      );
      const requiresConfigurationBeforeAdd = isWeighted || hasVariants || hasRestaurantConfig;

      if (!isReturnMode && !ensureSalesWithOpenZPermission()) return;
      if (requiresConfigurationBeforeAdd && !canAddItemToCart(product, v3Operational && isWeighted ? 0 : 1)) return;

      if (isWeighted) {
         try { setSaleScaleContext(resolveSaleScales(config, activeTerminalId)); }
         catch (error) { setErrorToast(error instanceof Error ? error.message : 'Configuración de balanza inválida.'); return; }
         setProductForScale(product);
      }
      else if (hasVariants) setSelectedProductForVariants(product);
      else if (hasRestaurantConfig) setProductForModifiers(product);
      else {
         const expectsPresentation = () => {
            const remembered = knownSearchPresentations.current;
            return !isReturnMode && isInventoryPresentationEligible(product)
               && (Boolean(product.inventoryPresentationMaster) || (remembered.scope === presentationSearchScope
                  && remembered.itemIds.has(product.id)));
         };
         const expectedBeforeRead = expectsPresentation();
         const preparation = presentationPreparationRef.current;
         if (preparation && v3Operational && !isReturnMode && isInventoryPresentationEligible(product)) {
            const mounted = uiLifetime.current.capture();
            const isCurrent = () => mounted() && addContext.current === v3Operational
               && v3Operational.canAddCatalogItem?.() !== false && presentationPreparationRef.current === preparation
               && (!isCurrentSelection || isCurrentSelection());
            try {
               const prepared = preparation.previewAllowed ? readPreparedSalePresentation(preview, product.id) : null;
               const master = prepared ?? await readSalePresentation(preparation.runtime, preparation.ready, product.id);
               if (!isCurrent()) return;
               if (master) {
                  clearPresentationSelection();
                  if (isCurrentSelection) retailPresentationSearch.current = isCurrentSelection;
                  setPresentationSelection({ ...product, inventoryPresentationMaster: master });
                  return true;
               }
            } catch (error) {
               if (isCurrent()) {
                  setPresentationError(String(error));
                  setErrorToast(`Presentaciones no disponibles. ${describePresentationError(error)}`);
               }
               return;
            }
         }
         if (v3Operational && (expectedBeforeRead || expectsPresentation())) {
            setErrorToast('Las presentaciones están actualizándose. Vuelve a seleccionar el artículo.');
            return;
         }
         if (product.inventoryPresentationMaster && !isReturnMode && !preparation) {
            clearPresentationSelection();
            if (isCurrentSelection) retailPresentationSearch.current = isCurrentSelection;
            setPresentationSelection(product);
            return true;
         } else if (articleFormatsEnabled && product.article_formats?.formats.length && !isReturnMode) {
            setFormatSelection({product,variantId:null,basePrice:getProductPrice(product),modifiers:[],isCurrentSearch:isCurrentSelection});
            return true;
         } else {
            void addToCart(product, isReturnMode ? -1 : 1);
         }
      }
   }, [isMobileViewport, defaultSalesWarehouseId, ensureSalesWithOpenZPermission, canAddItemToCart, addToCart, isReturnMode, suppressProductInputUntilMs, v3Operational, config, activeTerminalId, rejectFormatQuickReturn, articleFormatsEnabled, getProductPrice, clearPresentationSelection, presentationSearchScope]);

   useEffect(() => {
      if (!productForScale || !saleScaleContext) return;
      try {
         if (JSON.stringify(resolveSaleScales(config, activeTerminalId)) !== JSON.stringify(saleScaleContext)) {
            setProductForScale(null); setErrorToast('La configuración de balanza cambió. Seleccione el artículo nuevamente.');
         }
      } catch (error) { setProductForScale(null); setErrorToast(error instanceof Error ? error.message : 'Configuración de balanza inválida.'); }
   }, [config, activeTerminalId, productForScale, saleScaleContext]);

   // A V3 mobile selection resumes only after the new warehouse/tariff has rendered.
   // Context replacement unmounts this component and discards its pending selection.
   useEffect(() => {
      if (!v3Operational || !pendingProductToAdd || !defaultSalesWarehouseId || showMobileConfigModal) return;
      const pending = pendingProductToAdd;
      setPendingProductToAdd(null);
      handleProductClick(pending);
   }, [v3Operational, pendingProductToAdd, defaultSalesWarehouseId, showMobileConfigModal, handleProductClick]);

   const handleSearchConsignments = useCallback(async () => {
      setIsSearchingConsignments(true);
      setConsignmentError(null);
      try {
         const results = await consignmentSyncService.searchConsignments(consignmentSearchTerm);
         setConsignmentResults(results);
         if (results.length === 0) {
            setConsignmentError('No se encontraron consignaciones disponibles.');
         }
      } catch (error) {
         const message = error instanceof Error ? error.message : 'No se pudo consultar consignaciones.';
         setConsignmentError(message);
      } finally {
         setIsSearchingConsignments(false);
      }
   }, [consignmentSearchTerm]);

   const handleOpenConsignment = useCallback(async (consignment: ErpConsignment) => {
      setIsLoadingConsignment(true);
      setConsignmentError(null);
      try {
         const detail = await consignmentSyncService.getConsignment(String(consignment.id));
         const detailLines = getConsignmentLines(detail);
         const summaryLines = getConsignmentLines(consignment);
         setSelectedConsignment({
            ...consignment,
            ...detail,
            customerName: getConsignmentCustomerName(detail) || getConsignmentCustomerName(consignment),
            customer_name: getConsignmentCustomerName(detail) || getConsignmentCustomerName(consignment),
            lines: detailLines.length > 0 ? detailLines : summaryLines,
            items: detailLines.length > 0 ? detailLines : summaryLines,
         });
      } catch (error) {
         const message = error instanceof Error ? error.message : 'No se pudo cargar la consignación.';
         setConsignmentError(message);
      } finally {
         setIsLoadingConsignment(false);
      }
   }, []);

   const refreshProductsForConsignmentMatch = useCallback(async (): Promise<Product[]> => {
      setConsignmentError('PENDING_CATALOG_SYNC: Actualizando catálogo POS para vincular artículos ERP...');
      try {
         await syncManager.pullCatalog('products', true, { ignoreThrottle: true });
      } catch (error) {
         throw new Error(error instanceof Error ? error.message : 'No se pudo actualizar el catálogo de productos.');
      }
      const freshProducts = await db.get('products');
      return Array.isArray(freshProducts) ? freshProducts as Product[] : products;
   }, [products]);

   const handleAddConsignmentLine = useCallback(async (consignment: ErpConsignment, line: ErpConsignmentLine) => {
      let productIndexes = consignmentSyncService.buildProductIndexes(products);
      let product = consignmentSyncService.findMatchingProduct(line, productIndexes);
      if (!product) {
         try {
            const freshProducts = await refreshProductsForConsignmentMatch();
            productIndexes = consignmentSyncService.buildProductIndexes(freshProducts);
            product = consignmentSyncService.findMatchingProduct(line, productIndexes);
         } catch (error) {
            const message = error instanceof Error ? error.message : 'No se pudo actualizar el catálogo POS.';
            setConsignmentError(message);
            return;
         }
      }

      if (!product) {
         setConsignmentError(consignmentSyncService.describeProductNotFound(line, productIndexes));
         return;
      }

      const quantity = getConsignmentLineQuantity(line);
      const price = getConsignmentLinePrice(line, getProductPrice(product));
      addToCart(
         product,
         quantity,
         price,
         undefined,
         undefined,
         undefined,
         undefined,
         `Consignación ${getConsignmentDocumentNo(consignment)}`,
         undefined,
         consignmentSyncService.buildCartItemPatch(consignment, line)
      );
      setSuccessToast(`Consignación ${getConsignmentDocumentNo(consignment)} agregada al ticket.`);
      setTimeout(() => setSuccessToast(null), 2500);
   }, [addToCart, getProductPrice, products, refreshProductsForConsignmentMatch]);

   const handleAddAllConsignmentLines = useCallback(async (consignment: ErpConsignment) => {
      const lines = getConsignmentLines(consignment);
      let added = 0;
      let productSource = products;
      let productIndexes = consignmentSyncService.buildProductIndexes(productSource);
      const missingBeforeRefresh = lines.some(line => !consignmentSyncService.findMatchingProduct(line, productIndexes));
      if (missingBeforeRefresh) {
         try {
            productSource = await refreshProductsForConsignmentMatch();
            productIndexes = consignmentSyncService.buildProductIndexes(productSource);
         } catch (error) {
            const message = error instanceof Error ? error.message : 'No se pudo actualizar el catálogo POS.';
            setConsignmentError(message);
            return;
         }
      }

      const missingNames: string[] = [];
      lines.forEach((line) => {
         const product = consignmentSyncService.findMatchingProduct(line, productIndexes);
         if (!product) {
            missingNames.push(consignmentSyncService.describeProductNotFound(line, productIndexes));
            return;
         }
         addToCart(
            product,
            getConsignmentLineQuantity(line),
            getConsignmentLinePrice(line, getProductPrice(product)),
            undefined,
            undefined,
            undefined,
            undefined,
            `Consignación ${getConsignmentDocumentNo(consignment)}`,
            undefined,
            consignmentSyncService.buildCartItemPatch(consignment, line)
         );
         added += 1;
      });

      if (missingNames.length > 0) {
         setConsignmentError(`${missingNames.length} línea(s) bloqueada(s). ${missingNames.slice(0, 3).join(' || ')}`);
      }
      if (added > 0) {
         setSuccessToast(`${added} línea(s) de consignación agregada(s).`);
         setTimeout(() => setSuccessToast(null), 2500);
         setShowConsignmentModal(false);
      }
      if (added > 0 && missingNames.length === 0) {
         setConsignmentError(null);
      }
   }, [addToCart, getProductPrice, products, refreshProductsForConsignmentMatch]);

   const handleProductClickRef = useRef(handleProductClick);
   const quickActionDataRef = useRef(quickActionData);

   handleProductClickRef.current = handleProductClick;
   quickActionDataRef.current = quickActionData;

   const clearQuickActionTouchTimer = useCallback(() => {
      if (quickActionTouchTimerRef.current) {
         window.clearTimeout(quickActionTouchTimerRef.current);
         quickActionTouchTimerRef.current = null;
      }
      quickActionTouchStartRef.current = null;
      lastProductTouchAtRef.current = Date.now();
   }, []);

   const handleProductCardTouchStart = useCallback((product: Product, clientX: number, clientY: number) => {
      lastProductTouchAtRef.current = Date.now();
      quickActionTouchStartRef.current = { x: clientX, y: clientY, at: Date.now() };
      if (quickActionTouchTimerRef.current) {
         window.clearTimeout(quickActionTouchTimerRef.current);
      }
      quickActionTouchTimerRef.current = window.setTimeout(() => {
         quickActionOpenedAtRef.current = Date.now();
         lastTouchContextMenuAtRef.current = Date.now();
         setQuickActionData({ product, x: clientX, y: clientY });
         quickActionTouchTimerRef.current = null;
      }, 1200);
   }, []);

   const handleProductCardTouchMove = useCallback((clientX: number, clientY: number) => {
      const start = quickActionTouchStartRef.current;
      if (!start) return;
      const distance = Math.hypot(clientX - start.x, clientY - start.y);
      if (distance > 14) {
         clearQuickActionTouchTimer();
      }
   }, [clearQuickActionTouchTimer]);

   const handleProductCardClick = useCallback((product: Product) => {
      if (Date.now() - quickActionOpenedAtRef.current < 900) return;
      if (quickActionDataRef.current) return;
      const trace = beginPosInteraction('ADD_TICKET_ITEM', { source: 'product_card' });
      activeAddTraceRef.current = trace;
      try { handleProductClickRef.current(product); }
      finally {
         if (activeAddTraceRef.current === trace) {
            finishInteraction(trace, 'cancelled');
            activeAddTraceRef.current = null;
         }
      }
   }, []);

   const handleProductCardContextMenu = useCallback((product: Product, event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      const now = Date.now();
      // Android emits contextmenu during a long touch before touchend. Open
      // the quick actions here instead of discarding that gesture.
      if (now - lastProductTouchAtRef.current < 900) {
         if (quickActionTouchTimerRef.current) {
            window.clearTimeout(quickActionTouchTimerRef.current);
            quickActionTouchTimerRef.current = null;
         }
         quickActionOpenedAtRef.current = now;
         lastTouchContextMenuAtRef.current = now;
         setQuickActionData({ product, x: event.clientX, y: event.clientY });
         return;
      }
      if (now - lastTouchContextMenuAtRef.current < 900) return;
      quickActionOpenedAtRef.current = now;
      setQuickActionData({ product, x: event.clientX, y: event.clientY });
   }, []);

   const hasPromotionForProduct = useCallback(
      (product: Product) => hasProductPromotion(product, config, activeTerminalId),
      [config, activeTerminalId]
   );

   const openProductPromotionSheet = useCallback((product: Product) => {
      setSelectedPromoProduct(product);
      setShowPromoSheet(true);
   }, []);

   const handleVariantConfirm = (product: Product, modifiers: string[], price: number, selectedVariant?: ProductVariant, variantInfo?: string) => {
      if (rejectFormatQuickReturn(product)) { setSelectedProductForVariants(null); return; }
      if (articleFormatsEnabled && product.article_formats?.formats.length) {
         try {
            if (!selectedVariant?.sku) throw new Error('Selecciona una variante válida para esta presentación.');
            const variantId = formatVariantForSku(product,selectedVariant.sku);
            setFormatSelection({product,variantId,basePrice:(product.tariffs || []).find(t => t.tariffId === activeTariffId)?.price ?? selectedVariant.price ?? price,modifiers});
         } catch (error) { setErrorToast(error instanceof Error ? error.message : 'Variante no válida'); return; }
      } else { void addToCart(product,isReturnMode ? -1 : 1,price,modifiers,undefined,selectedVariant,variantInfo); }
      setSelectedProductForVariants(null);
   };

   // --- SEARCH LOGIC (Auto-Add Variantes) ---
   const findProductByAnyCode = useCallback((code: string) => {
      let quantity = 1;
      let searchCode = code.trim();

      // Multiplier Support: [Qty]*[SKU]
      if (searchCode.includes('*')) {
         const parts = searchCode.split('*');
         if (parts.length === 2 && !isNaN(Number(parts[0]))) {
            quantity = Number(parts[0]);
            searchCode = parts[1].trim();
         }
      }

      if (!searchCode) return null;
      if (articleFormatsEnabled) {
         const resolved = resolveFormatBarcode(products,searchCode);
         if (resolved) {
            const product = products.find(p => p.id === resolved.itemId)!;
            const variant = product.variants?.find(v => v.sku === skuForFormatVariant(product,resolved.variantId));
            const basePrice = (product.tariffs || []).find(t => t.tariffId === activeTariffId)?.price ?? variant?.price ?? product.price;
            return {product,quantity,price:formatPrice(resolved.format,activeTariffId,basePrice),modifiers:[],format:resolved.format,selectedVariant:variant,variantInfo:undefined};
         }
      }

      const indexedMatch = productCodeIndex.get(searchCode);
      if (indexedMatch) {
         const variantId = articleFormatsEnabled && indexedMatch.selectedVariant?.sku ? formatVariantForSku(indexedMatch.product,indexedMatch.selectedVariant.sku) : null;
         const format = articleFormatsEnabled ? baseCodeFormat(indexedMatch.product.article_formats,variantId) : undefined;
         if (format) return {...indexedMatch,quantity,price:formatPrice(format,activeTariffId,(indexedMatch.product.tariffs || []).find(t => t.tariffId === activeTariffId)?.price ?? indexedMatch.price),format};
         return {
            product: indexedMatch.product,
            quantity,
            price: indexedMatch.price,
            modifiers: indexedMatch.modifiers,
            selectedVariant: indexedMatch.selectedVariant,
            variantInfo: indexedMatch.variantInfo,
         };
      }

      for (const p of products) {
         // A. Check Variants (SKU or Barcode)
         if (p.variants && p.variants.length > 0) {
            for (const v of p.variants) {
               if ((v.sku === searchCode || (v.barcode && v.barcode.includes(searchCode))) && productHasActiveTariff(p)) {
                  // Map attribute values to a simple list of modifiers
                  const modifiersList = Object.entries(v.attributeValues || {}).map(([_, val]) => val);
                  const variantInfo = Object.entries(v.attributeValues || {})
                     .map(([key, value]) => `${key}: ${value}`)
                     .join(' · ');
                  const format = articleFormatsEnabled ? baseCodeFormat(p.article_formats,formatVariantForSku(p,v.sku)) : undefined;
                  if (format) return {product:p,quantity,price:formatPrice(format,activeTariffId,(p.tariffs || []).find(t => t.tariffId === activeTariffId)?.price ?? resolveVariantSalesPrice(v,getProductPrice(p))),modifiers:modifiersList,selectedVariant:v,variantInfo,format};
                  return { product: p, quantity, price: resolveVariantSalesPrice(v, getProductPrice(p)), modifiers: modifiersList, selectedVariant: v, variantInfo };
               }
            }
         }

         const rootCodeCandidates = [
            typeof p.id === 'string' ? p.id.trim() : String(p.id || '').trim(),
            typeof p.barcode === 'string' ? p.barcode.trim() : String(p.barcode || '').trim(),
            typeof (p as any).sku === 'string' ? (p as any).sku.trim() : String((p as any).sku || '').trim(),
            typeof (p as any).item_code === 'string' ? (p as any).item_code.trim() : String((p as any).item_code || '').trim(),
            typeof (p as any).code === 'string' ? (p as any).code.trim() : String((p as any).code || '').trim(),
            typeof (p as any).reference === 'string' ? (p as any).reference.trim() : String((p as any).reference || '').trim(),
            typeof (p as any).referencia === 'string' ? (p as any).referencia.trim() : String((p as any).referencia || '').trim(),
            typeof (p as any).external_reference === 'string' ? (p as any).external_reference.trim() : String((p as any).external_reference || '').trim(),
         ].filter(Boolean);

         // B. Check Parent (ID, SKU, Barcode, item_code, code)
         if (rootCodeCandidates.includes(searchCode) && productHasActiveTariff(p)) {
            const format = articleFormatsEnabled ? baseCodeFormat(p.article_formats,null) : undefined;
            if (format) return {product:p,quantity,price:formatPrice(format,activeTariffId,getProductPrice(p)),modifiers:[],selectedVariant:undefined,variantInfo:undefined,format};
            return { product: p, quantity, price: getProductPrice(p), modifiers: [] };
         }
      }

      return null;
   }, [getProductPrice, productCodeIndex, productHasActiveTariff, products, articleFormatsEnabled, activeTariffId]);

   const submitProductTextSearchRef = useRef<((rawValue: string, focusTarget?: React.RefObject<HTMLInputElement>) => boolean) | null>(null);

   const routeScannedCoupon = useCallback((rawCode: string): boolean => {
      const scannedCouponCode = resolveScannedCouponCode(rawCode, config.coupons);
      if (!scannedCouponCode) return false;

      setCouponCode(scannedCouponCode);
      setSearchTerm('');
      setShowCouponModal(true);
      setIsScannerOpen(false);
      setErrorToast(null);
      return true;
   }, [config.coupons]);

   const [missingScanMessage, setMissingScanMessage] = useState<string | null>(null);
   const missingScanLock = useRef(false);
   const acknowledgeMissingScan = useCallback(() => {
      missingScanLock.current = false;
      setMissingScanMessage(null);
   }, []);

   const announceSaleScan = useCallback((feedback: SalesScanFeedback, message: string, inCamera = false) => {
      if (!inCamera && feedback === 'added') {
         setErrorToast(null);
         setSuccessToast(message);
         playScanFeedbackSound('added');
      } else if (!inCamera && (feedback === 'not-found' || feedback === 'rejected')) {
         setSuccessToast(null);
         if (feedback === 'not-found') setErrorToast(message);
         playScanFeedbackSound('not-found');
      }
      if (feedback === 'not-found' && !missingScanLock.current) {
         missingScanLock.current = true;
         retailSelectionEpoch.current++;
         setMissingScanMessage(message);
         if (inCamera) setIsScannerOpen(false);
      }
      return { success: feedback === 'added' || feedback === 'handled', message, feedback };
   }, []);

   const resolvePresentationScan = useCallback(async (code: string) => {
      const preparation = presentationPreparationRef.current;
      if (!preparation || presentationRuntimeRef.current !== preparation.runtime || !v3Operational?.resolvePresentationProduct) return null;
      const mounted = uiLifetime.current.capture();
      const assertCurrent = () => assertV3UIContext(() => mounted() && addContext.current === v3Operational
         && presentationPreparationRef.current === preparation);
      assertCurrent();
      const selected = await readSalePresentationBarcode(preparation.runtime, code);
      assertCurrent();
      if (!selected) return null;
      const product = await v3Operational.resolvePresentationProduct(selected.master.itemId);
      assertCurrent();
      if (!product) throw Error('SYNC_V3_ARTICLE_UNAVAILABLE');
      return { product: { ...product, inventoryPresentationMaster: selected.master }, format: selected.format };
   }, [v3Operational]);

   const resolveSubmittedCode = useCallback(async (raw: string) => {
      const context = v3Operational;
      const mounted = uiLifetime.current.capture();
      const resolveAndAdd = async () => {
         if (missingScanLock.current) return { match: null, added: false, pending: false };
         const selected = await resolvePresentationScan(raw.trim());
         if (selected) {
            const added = await addSelectedPresentation(selected.product, selected.format.id);
            return {match: selected, added: added === true, pending: added === 'pending'};
         }
         const match: {product: Product; quantity: number; price: number; modifiers: string[]; selectedVariant?: ProductVariant; variantInfo?: string; format?: ArticleFormat} | null = context ? await context.resolveCode(raw) : findProductByAnyCode(raw);
         if (context) assertV3UIContext(() => mounted() && addContext.current === context);
         if (match && 'format' in match && match.format) {
            routeQuickFormat(match.format,isReturnMode,() => {});
            const added = await addSelectedFormat(match.product,match.format,match.price,match.quantity,match.modifiers);
            return {match,added:added === true,pending:added === 'pending'};
         }
         if (match && isWeightedProduct(match.product)) {
            assertWeightedCodeInput(match.product, raw);
            handleProductClick(match.product);
            return { match, added: false, pending: true };
         }
         if(match && productHasRestaurantConfiguration(match.product)){
            if(match.quantity!==1)throw Error('Configure el artículo antes de ajustar su cantidad.');
            handleProductClick(match.product);return {match,added:false,pending:true};
         }
         const added = match ? await addToCart(match.product, (isReturnMode ? -1 : 1) * match.quantity,
            match.price, match.modifiers, undefined, match.selectedVariant, match.variantInfo) : false;
         return { match, added: added === true, pending: added === 'pending' };
      };
      return scanQueue.current.run(() => mounted() && addContext.current === context, resolveAndAdd);
   }, [v3Operational, findProductByAnyCode, addToCart, isReturnMode, handleProductClick, addSelectedFormat,resolvePresentationScan,addSelectedPresentation]);

   const submitSearchOnEnter = useMemo(createPosSearchEnterHandler, []);
   const handleSearchKeyDown = useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
      void submitSearchOnEnter(event, async (rawValue) => {
         try {
            if (missingScanLock.current || routeScannedCoupon(rawValue)) return;

            const { match, added, pending } = await resolveSubmittedCode(rawValue);
            if (missingScanLock.current) return;
            if (match) {
               if (v3Operational && !added && !pending) return;
               setSearchTerm('');
               if (added) announceSaleScan('added', `Producto agregado: ${match.product.name}`);
               searchInputRef.current?.focus();
            } else if (!submitProductTextSearchRef.current?.(rawValue, searchInputRef)) {
               announceSaleScan('not-found', 'Código no encontrado');
            }
         } catch (error: any) {
            const message = describeV3Error(error);
            setErrorToast(message);
            announceSaleScan('rejected', message);
         }
      });
   }, [submitSearchOnEnter, routeScannedCoupon, resolveSubmittedCode, v3Operational, announceSaleScan]);

   // --- BARCODE SCANNER LOGIC ---
   const performBarcode = useCallback(async (
      code: string,
      context: { onReservationRecovered?: () => void; inCamera?: boolean } = {},
   ) => {
      const finish = (feedback: SalesScanFeedback, message: string) => announceSaleScan(feedback, message, context.inCamera);
      const finishProduct = (added: unknown, product: Product, rejected = 'No se pudo agregar el artículo') => {
         if (added === 'pending') return finish('handled', `${product.name}: complete su selección`);
         return added === true
            ? finish('added', `Producto agregado: ${product.name}`)
            : finish('rejected', rejected);
      };
      if (missingScanLock.current) return { success: false, feedback: 'handled' as const };
      const trimmed = code.trim();
      if (!trimmed) return finish('rejected', 'Código vacío');
      const trace = beginPosInteraction('BARCODE_SCAN', { codeLength: trimmed.length });
      activeAddTraceRef.current = trace;
      expectInteractionRender(trace, 'POS_INTERACTION_VIEW');
      try {
      // A hardware scan supersedes any pending selection from search.
      retailSelectionEpoch.current++;
      setSearchTerm('');

      if (routeScannedCoupon(trimmed)) return finish('handled', 'Cupón leído. Valide para aplicarlo.');

      // 0. Try Smart QR (JSON)
      try {
         if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            const data = JSON.parse(trimmed);
            if (data.type === 'RESERVATION_NOTE' && (data.id || data.code)) {
               const found = activeReservationByScanCode.get(String(data.id || ''))
                  || activeReservationByScanCode.get(String(data.code || ''));
               if (found) {
                  handleRecoverReservation(found);
                  context.onReservationRecovered?.();
                  return finish('handled', 'Reserva recuperada');
               }
            }
            if (data.type === 'INVOICE_RETURN' && data.id) {
               onOpenInvoiceActions(trimmed);
               return finish('handled', 'Factura identificada');
            }
         }
      } catch (e) {
         // Not a JSON or invalid
      }

      const selected = await resolvePresentationScan(trimmed);
      if (selected) {
         const added = await addSelectedPresentation(selected.product, selected.format.id);
         return finishProduct(added, selected.product, 'Presentación rechazada');
      }

      // 1. Try Scale Parser
      if (config.scaleLabelConfig?.isEnabled) {
         const scaleItem = parseScaleBarcode(trimmed, config.scaleLabelConfig);
         if (scaleItem) {
            if (v3Operational) throw new Error('SYNC_V3_SCALE_CONTRACT_REQUIRED');
            const product = productCodeIndex.get(scaleItem.plu)?.product;

            if (!product) return finish('not-found', `Producto PLU ${scaleItem.plu} no encontrado`);
            if (scaleItem.type === 'WEIGHT') {
               return finishProduct(await addToCart(product, scaleItem.value), product);
            }
            const unitPrice = getProductPrice(product);
            const added = unitPrice > 0
               ? await addToCart(product, scaleItem.value / unitPrice)
               : await addToCart(product, 1, scaleItem.value);
            return finishProduct(added, product);
         }
      }

      // 2. Normal Barcode Search. Use the memoized code index instead of scanning
      // the whole catalog on every hardware scan.
      const match: {product: Product; quantity: number; price: number; modifiers: string[]; selectedVariant?: ProductVariant; variantInfo?: string; format?: ArticleFormat} | null = v3Operational ? await v3Operational.resolveCode(trimmed) : findProductByAnyCode(trimmed);
      if (match) {
         if ('format' in match && match.format) {
            routeQuickFormat(match.format,isReturnMode,() => {});
            const added = await addSelectedFormat(match.product,match.format,match.price,match.quantity,match.modifiers);
            return finishProduct(added, match.product, 'Presentación rechazada');
         }
         setSearchTerm('');
         if (isWeightedProduct(match.product)) {
            assertWeightedCodeInput(match.product, trimmed);
            handleProductClick(match.product);
            return finish('handled', `${match.product.name}: ingrese o lea el peso`);
         }
         const hasConfiguredVariant = Boolean(match.selectedVariant || match.modifiers?.length);
         if(productHasRestaurantConfiguration(match.product)){
            if(match.quantity!==1)throw Error('Configure el artículo antes de ajustar su cantidad.');
            handleProductClick(match.product);return finish('handled', `${match.product.name}: seleccione sus opciones`);
         }
         if (!hasConfiguredVariant && ((match.product.variants || []).length > 0 || (match.product.attributes || []).length > 0)) {
            handleProductClick(match.product);
            return finish('handled', `${match.product.name}: seleccione sus opciones`);
         }
         const added = await addToCart(match.product, (isReturnMode ? -1 : 1) * match.quantity, match.price, match.modifiers, undefined, match.selectedVariant, match.variantInfo);
         return finishProduct(added, match.product);
      }

      // Invoice-like prefixes are intentionally evaluated after scale/product
      // lookup so an existing SKU such as INV001 or NC-SODA keeps POS priority.
      if (shouldRouteInvoiceScan(trimmed)) {
         onOpenInvoiceActions(trimmed);
         return finish('handled', 'Factura identificada');
      }

      // 3. Try Transaction Search only for document-looking scans. Product
      // barcodes should not pay the cost of scanning large ticket histories.
      return finish('not-found', 'Código no encontrado');
      } finally {
         markInteractionStateUpdate(trace, 1);
         if (trace.stages.HANDLER_END === undefined) markInteractionStage(trace, 'HANDLER_END');
         if (activeAddTraceRef.current === trace) activeAddTraceRef.current = null;
      }
   }, [activeReservationByScanCode, addToCart, config.scaleLabelConfig, handleProductClick, getProductPrice, handleRecoverReservation, findProductByAnyCode, productCodeIndex, routeScannedCoupon, onOpenInvoiceActions, isReturnMode, v3Operational, addSelectedFormat,resolvePresentationScan,addSelectedPresentation,announceSaleScan]);

   const processBarcode = useCallback((...args: Parameters<typeof performBarcode>) => {
      const context = v3Operational;
      const mounted = uiLifetime.current.capture();
      const operation = scanQueue.current.run(
         () => mounted() && addContext.current === context, () => performBarcode(...args),
      );
      return operation.catch((error: any) => {
         const message = describeV3Error(error);
         setErrorToast(message);
         return announceSaleScan('rejected', message, args[1]?.inCamera);
      });
   }, [performBarcode, v3Operational, announceSaleScan]);

   const isAnyModalOpen = !!(
      missingScanMessage ||
      formatSelection ||
      showSafetyGate ||
      showDiscountModal ||
      showParkAliasModal ||
      showConsignmentModal ||
      supervisorModalProps.isOpen ||
      productionRoutingPrompt ||
      showServiceTypeDialog ||
      showPaymentModal ||
      showSplitModal ||
      showTicketOptions ||
      showParkedList ||
      showGlobalDiscount ||
      showCouponModal ||
      showTableSellerModal ||
      editingItem ||
      selectedProductForVariants ||
      productForScale ||
      showLoyaltyModal ||
      isScannerOpen ||
      showPromoSheet ||
      showMobileConfigModal ||
      showReservationModal ||
      !!showReservationReceipt ||
      showRecoverReservationModal ||
      supervisorModalProps.isOpen
   );

   useEffect(() => {
      if (isAnyModalOpen) return;
      return attachSalesScannerFocus(window, () => presentationPicker.getSnapshot() ? null : salesScannerReceiverRef.current);
   }, [isAnyModalOpen, isRetailMode, isMobile, presentationPicker]);

   useEffect(() => {
      if (isAnyModalOpen) return;

      const handleCentralBarcodeScan = (event: Event) => {
         // The retained sales component still listens behind the table modal;
         // direct native scanner events must not mutate its hidden cart.
         if (presentationPicker.getSnapshot()
             || document.querySelector('[data-table-map-persistent-host][aria-modal="true"]')) return;
         const barcode = (event as CustomEvent<{ barcode?: string }>).detail?.barcode;
         if (!barcode) return;
         void processBarcode(barcode).catch(error => setErrorToast(describeV3Error(error)));
      };

      window.addEventListener('barcodeScanned', handleCentralBarcodeScan as EventListener);
      return () => window.removeEventListener('barcodeScanned', handleCentralBarcodeScan as EventListener);
   }, [isAnyModalOpen, processBarcode, presentationPicker]);

   const fiscalCompliance = useMemo(
      () => getEffectiveFiscalComplianceConfig(config, activeTerminalConfig),
      [config, activeTerminalConfig]
   );
   const isFiscalModeDisabled = fiscalCompliance.mode === 'NONE';
   const fiscalCartGrossTotal = useMemo(
      () => (cart || []).reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 0)), 0),
      [cart]
   );
   const fiscalThresholdBucket = useMemo(() => {
      const threshold = Number(activeTerminalConfig?.operational?.fiscalThreshold || 0);
      return threshold > 0 && fiscalCartGrossTotal > threshold ? 'OVER_THRESHOLD' : 'BASE';
   }, [activeTerminalConfig?.operational?.fiscalThreshold, fiscalCartGrossTotal]);
   const requiredSaleFiscalType = useMemo<FiscalDocumentCode>(() => {
      const customerFiscalType = selectedCustomer?.defaultNcfType;
      const baseLegacyType: NCFType = fiscalThresholdBucket === 'OVER_THRESHOLD'
         ? 'B01'
         : (
            customerFiscalType?.startsWith('E')
               ? mapElectronicFiscalCodeToLegacy(customerFiscalType as any) as NCFType
               : (customerFiscalType || (selectedCustomer?.requiresFiscalInvoice ? 'B01' : 'B02')) as NCFType
         );
      return resolveSaleFiscalCode(fiscalCompliance.mode, baseLegacyType);
   }, [
      fiscalCompliance.mode,
      fiscalThresholdBucket,
      selectedCustomer?.defaultNcfType,
      selectedCustomer?.requiresFiscalInvoice
   ]);

   const [fiscalReceiptRecovery, setFiscalReceiptRecovery] = useState<{
      cart: typeof cart; scope: string; customerId: string | undefined; tableId?: NonNullable<typeof activeTable>['id'];
      orderId?: NonNullable<typeof activeTable>['currentOrderId'];
   } | null>(null);
   const [receiptOnlyInitialTransaction,setReceiptOnlyInitialTransaction]=useState<Transaction|null>(null);
   const usesDelegatedEcf = Boolean(v3Operational) && fiscalCompliance.mode === 'ECF'
      && getDefaultFiscalProvider(config, activeTerminalConfig) === 'MSELLER';
   const fiscalCheckScope = JSON.stringify([
      terminalId, activeTerminalConfig?.erpTerminalId, activeTerminalConfig?.currentDeviceId,
      activeTerminalConfig?.erpBinding?.tenantId, activeTerminalConfig?.erpBinding?.companyId,
      activeTerminalConfig?.erpBinding?.storeId, activeTerminalConfig?.fiscal?.environment,
      activeTerminalConfig?.fiscal?.credentialKey, config.companyInfo?.rnc, requiredSaleFiscalType,
   ]);
   const currentFiscalCheckScope = useRef(fiscalCheckScope);
   useLayoutEffect(() => { currentFiscalCheckScope.current = fiscalCheckScope; }, [fiscalCheckScope]);
   const isFiscalDisplayScopeCurrent = !usesDelegatedEcf || fiscalStatus.verificationScope === fiscalCheckScope;
   const fiscalDisplayStatus = isFiscalDisplayScopeCurrent ? fiscalStatus : {
      type: requiredSaleFiscalType, hasNCF: false, verificationUnavailable: true,
   };
   const fiscalReceiptRecoveryAvailable = fiscalReceiptRecovery?.cart === cart
      && fiscalReceiptRecovery.scope === fiscalCheckScope
      && fiscalReceiptRecovery.customerId === effectiveSelectedCustomer?.id
      && fiscalReceiptRecovery.tableId === activeTable?.id
      && fiscalReceiptRecovery.orderId === activeTable?.currentOrderId;
   useEffect(() => {
      let active = true;
      let generation = 0;
      const refresh = async () => {
         const request = ++generation;
         const receipt = await measureSettingsReturnQa('fiscal.receiptRecovery', () => resolveCommittedFiscalReceipt()).catch(() => null);
         if (!active || request !== generation || currentFiscalCheckScope.current !== fiscalCheckScope) return;
         setFiscalReceiptRecovery(receipt ? { cart, scope: fiscalCheckScope, customerId: effectiveSelectedCustomer?.id,
            tableId: activeTable?.id, orderId: activeTable?.currentOrderId } : null);
      };
      void refresh();
      window.addEventListener('transactionsUpdated', refresh);
      window.addEventListener('offlineFiscalReserveUpdated', refresh);
      window.addEventListener('configUpdated', refresh);
      return () => {
         active = false;
         window.removeEventListener('transactionsUpdated', refresh);
         window.removeEventListener('offlineFiscalReserveUpdated', refresh);
         window.removeEventListener('configUpdated', refresh);
      };
   }, [cart, effectiveSelectedCustomer?.id, activeTable?.id, activeTable?.currentOrderId, showPaymentModal, v3Operational, fiscalCompliance.mode, fiscalCheckScope]);

   useEffect(() => {
      let cancelled = false;
      let checking = false;
      let requested = 0;

      const checkFiscalStatus = async (isCurrent: () => boolean) => {
         const type = requiredSaleFiscalType;
         if (isOrderTakerMode || isFiscalModeDisabled) {
            setStatus(null);
            setFiscalStatus({
               verificationScope: fiscalCheckScope,
               type,
               hasNCF: true,
               localBuffer: null,
               isUsingPool: false,
               isTerminalBlock: false,
               remaining: 0,
               total: 0
            });
            return;
         }

         try {
            if(v3Operational&&fiscalCompliance.mode==='ECF'){
               const allocation=await measureSettingsReturnQa('fiscal.checkoutStatus', () => fiscalWorkflowV2Client.checkoutFiscalStatus(type));
               if(!isCurrent())return;
               if(allocation){
                  setStatus(null);
                  setFiscalStatus({verificationScope:fiscalCheckScope,type,hasNCF:allocation.remaining>0,localBuffer:null,isUsingPool:false,isTerminalBlock:true,remaining:allocation.remaining,total:allocation.recovery ? 0 : allocation.total,reserveExhausted:allocation.remaining === 0 && allocation.total > 0});
                  return;
               }
            }
            let canIssue = await measureSettingsReturnQa('fiscal.canRequestMoreNCF', () => db.canRequestMoreNCF(type, terminalId, activeTerminalConfig));
            if (!isCurrent()) return;
            if (canIssue && usesDelegatedEcf && !navigator.onLine) {
               // V1 authorizes the offline sale, while the typed allocation
               // checked above supplies its document number.
               const reserve = await measureSettingsReturnQa('fiscal.offlineStatus', () => fiscalWorkflowV2Client.offlineStatus());
               canIssue = Boolean(reserve?.validUntil && reserve.remaining > 0);
               if (!isCurrent()) return;
            }
            const allocations = await measureSettingsReturnQa('fiscal.allocationsFallback', () => db.get('fiscalAllocations'));
            const authorityId = activeTerminalConfig?.erpTerminalId || terminalId;
            const allocation: any = (Array.isArray(allocations) ? allocations : []).find((entry: any) =>
               entry.terminalId === authorityId && entry.ncfType === type && entry.status === 'ACTIVE');
            if (!isCurrent()) return;
            const remaining = canIssue && allocation ? allocation.reservedEnd - allocation.nextNumber + 1 : 0;
            const total = canIssue && allocation ? allocation.reservedEnd - allocation.reservedStart + 1 : 0;
            if (canIssue && allocation) {
               const ranges = await measureSettingsReturnQa('fiscal.rangesFallback', () => db.get('fiscalRanges'));
               if (!isCurrent()) return;
               const range: any = (Array.isArray(ranges) ? ranges : []).find((entry: any) => entry.id === allocation.fiscalRangeId);
               setStatus({ isConnected: true, currentNCF: `${range.prefix}${allocation.nextNumber.toString().padStart(8, '0')}`,
                  remaining, expiryDate: range.expiryDate, batteryLevel: 100 });
            } else setStatus(null);
            setFiscalStatus({ verificationScope: fiscalCheckScope, type, hasNCF: canIssue, localBuffer: canIssue ? allocation : null,
               isUsingPool: false, isTerminalBlock: Boolean(allocation), remaining, total });
         } catch (error) {
            if (!isCurrent()) return;
            console.error('No se pudo validar la asignación fiscal de la terminal', error);
            setStatus(null);
            const reason = error instanceof Error ? error.message : undefined;
            setFiscalStatus({
               verificationScope: fiscalCheckScope,
               type, hasNCF: false, localBuffer: null, isUsingPool: false, isTerminalBlock: false,
               remaining: 0, total: 0, verificationUnavailable: usesDelegatedEcf && reason !== 'OFFLINE_FISCAL_RANGE_EXHAUSTED_CONFIRMED',
               reserveIssue: getFiscalCheckoutReserveIssue(type, reason),
               reserveExhausted: reason === 'OFFLINE_FISCAL_RANGE_EXHAUSTED_CONFIRMED',
            });
         }
      };
      const refresh = async () => {
         requested++;
         if (checking) return;
         checking = true;
         let started: number;
         do {
            started = requested;
            await measureSettingsReturnQa('fiscal.check', () => checkFiscalStatus(() => !cancelled && started === requested
               && currentFiscalCheckScope.current === fiscalCheckScope));
         } while (!cancelled && started !== requested);
         checking = false;
      };
      const refreshDocumentState = (event: Event) => {
         if ((event as CustomEvent<{ terminalId: string }>).detail?.terminalId === terminalId) void refresh();
      };
      void refresh();
      window.addEventListener('offlineFiscalReserveUpdated', refresh);
      window.addEventListener('transactionsUpdated', refresh);
      window.addEventListener('configUpdated', refresh);
      if (usesDelegatedEcf) {
         window.addEventListener('online', refresh);
         window.addEventListener('offline', refresh);
         window.addEventListener('terminalFiscalDocumentsUpdated', refreshDocumentState);
      }
      return () => {
         cancelled = true;
         window.removeEventListener('offlineFiscalReserveUpdated', refresh);
         window.removeEventListener('transactionsUpdated', refresh);
         window.removeEventListener('configUpdated', refresh);
         if (usesDelegatedEcf) {
            window.removeEventListener('online', refresh);
            window.removeEventListener('offline', refresh);
            window.removeEventListener('terminalFiscalDocumentsUpdated', refreshDocumentState);
         }
      };
   }, [
      v3Operational,
      fiscalCompliance.mode,
      showPaymentModal,
      isFiscalModeDisabled,
      isOrderTakerMode,
      requiredSaleFiscalType,
      terminalId,
      usesDelegatedEcf,
      fiscalCheckScope,
      activeTerminalConfig?.fiscal?.enabled,
      activeTerminalConfig?.fiscal?.typeConfigs,
      activeTerminalConfig?.fiscal?.fiscalAllocations,
      activeTerminalConfig?.fiscal?.fiscalRanges
   ]);

   const fiscalReserveAlert = useMemo(() => {
      if (isOrderTakerMode || isFiscalModeDisabled || !isFiscalDisplayScopeCurrent || fiscalStatus.type !== requiredSaleFiscalType) return null;
      if (fiscalStatus.reserveIssue) return { tone: 'critical', message: fiscalStatus.reserveIssue };
      if (!fiscalStatus.reserveExhausted && (!fiscalStatus.hasNCF || !fiscalStatus.remaining)) return null;
      return getFiscalReserveAlert(fiscalStatus.remaining || 0, fiscalStatus.total || 0, fiscalCompliance, requiredSaleFiscalType);
   }, [fiscalCompliance, fiscalStatus, isFiscalModeDisabled, isOrderTakerMode, isFiscalDisplayScopeCurrent, requiredSaleFiscalType]);

   const shouldShowFiscalReserveAlert = Boolean(fiscalReserveAlert && searchTerm.trim().length === 0);

   const salesCatalogProducts = useMemo(() => {
      const nonSeedBusinessKeys = new Set<string>();

      for (const product of catalogProducts) {
         if (!product || typeof product !== 'object' || Array.isArray(product)) continue;
         if (isSeedCatalogProduct(product)) continue;
         productBusinessKeys(product).forEach((key) => nonSeedBusinessKeys.add(key));
      }

      return catalogProducts.filter((product) => {
         if (!product || typeof product !== 'object' || Array.isArray(product)) return false;
         if (!isSeedCatalogProduct(product)) return true;

         const businessKeys = productBusinessKeys(product);
         return !businessKeys.some((key) => nonSeedBusinessKeys.has(key));
      });
   }, [catalogProducts]);

   const dedupedSalesCatalogProducts = useMemo(() => {
      type RankedProductEntry = { product: Product; score: number; keys: Set<string> };
      const rankedByIdentity = new Map<string, RankedProductEntry>();

      for (const product of salesCatalogProducts) {
         if (!product || typeof product !== 'object' || Array.isArray(product)) continue;

         const keys = productSalesIdentityKeys(product);
         const score = scoreProductForSales(product, warehouses);
         const matchedEntries = Array.from(
            new Set(keys.map((key) => rankedByIdentity.get(key)).filter(Boolean) as RankedProductEntry[])
         );
         const bestExisting = matchedEntries
            .sort((left, right) => right.score - left.score)[0];
         const incomingEntry: RankedProductEntry = { product, score, keys: new Set(keys) };
         const winner = !bestExisting || score > bestExisting.score ? incomingEntry : bestExisting;
         const mergedKeys = new Set<string>(keys);

         for (const entry of matchedEntries) {
            entry.keys.forEach((key) => mergedKeys.add(key));
         }

         winner.keys = mergedKeys;
         for (const key of mergedKeys) {
            rankedByIdentity.set(key, winner);
         }
      }

      const uniqueEntries = Array.from(new Set(rankedByIdentity.values()));
      return uniqueEntries.map((entry) => entry.product);
   }, [salesCatalogProducts, warehouses]);

   const salesCatalogProductEntries = useMemo<SalesCatalogProductEntry[]>(() => {
      return dedupedSalesCatalogProducts.map((product) => {
         const searchableCodes = [
            product.barcode,
            (product as any).sku,
            (product as any).item_code,
            (product as any).code,
            (product as any).description,
            (product as any).descripcion,
            (product as any).reference,
            (product as any).referencia,
            (product as any).external_reference,
            ...productReferenceCandidates(product),
         ];
         const variantCodes = Array.isArray((product as any).variants)
            ? (product as any).variants.flatMap((variant: any) => [variant?.sku, variant?.barcode])
            : [];

         return {
            product,
            displayCategory: categoryLookup.canonicalToDisplay.has(categoryLookup.identity.productCategory(product))
               ? displayCategory(categoryLookup.identity.productCategory(product)) : product.category || '',
            hasActiveTariff: productHasActiveTariff(product),
            hasErpWarehouse: resolveProductActiveWarehouseIds(product, warehouses).length > 0,
            isSellable: product.is_sellable !== false,
            normalizedCategory: categoryLookup.identity.productCategory(product),
            searchText: [product.name, ...searchableCodes, ...variantCodes]
               .map(normalizeSearchToken)
               .filter(Boolean)
               .join(' '),
         };
      });
   }, [canonicalizeCategory, categoryLookup.identity, dedupedSalesCatalogProducts, displayCategory, productHasActiveTariff, warehouses]);

   const sortedSalesCatalogProductEntries = useMemo(() => {
      tableLatencyQaMark('SORT_START', { products: salesCatalogProductEntries.length });
      const sorted = [...salesCatalogProductEntries].sort((left, right) => {
         const leftCategoryOrder = categoryLookup.presentationByCanonical.get(left.normalizedCategory)?.sortOrder ?? Number.MAX_SAFE_INTEGER;
         const rightCategoryOrder = categoryLookup.presentationByCanonical.get(right.normalizedCategory)?.sortOrder ?? Number.MAX_SAFE_INTEGER;
         if (leftCategoryOrder !== rightCategoryOrder) return leftCategoryOrder - rightCategoryOrder;
         if (left.normalizedCategory !== right.normalizedCategory) {
            return left.displayCategory.localeCompare(right.displayCategory, 'es', { sensitivity: 'base' });
         }
         return comparePosProducts(left.product, right.product);
      });
      tableLatencyQaMark('SORT_END', { products: sorted.length });
      return sorted;
   }, [categoryLookup.presentationByCanonical, salesCatalogProductEntries]);

   const filteredProducts = useMemo(() => {
      freezeCount('SEARCH_RENDER_COUNT');
      tableLatencyQaMark('FILTER_START', { products: sortedSalesCatalogProductEntries.length });
      // The retail ticket has no catalog grid. Keep only a bounded set of
      // suggestions so a 4,000-item catalog does not render on every keystroke.
      if (isRetailMode && !isCompactHandheld && !liveCatalogSearchQuery.trim()) {
         tableLatencyQaMark('FILTER_END', { products: 0 });
         return [];
      }
      const normalizedCategoryFilter = categoryFilter === 'ALL'
         ? 'ALL'
         : canonicalizeCategory(categoryFilter);
      const normalizedSearch = normalizeSearchToken(liveCatalogSearchQuery);

      const filtered = sortedSalesCatalogProductEntries.filter((entry) => {
         const matchSearch = !normalizedSearch
            || entry.searchText.includes(normalizedSearch);

         const matchCat = Boolean(normalizedSearch) || normalizedCategoryFilter === 'ALL' || entry.normalizedCategory === normalizedCategoryFilter;
         const matchAllowedCat = categoryLookup.identity.isProductAllowed(entry.product, effectiveAllowedCategorySet);
         const categoryIsVisible = categoryLookup.presentationByCanonical.get(entry.normalizedCategory)?.isActive !== false;

         // La grilla no debe quedar vacía mientras llegan bloques de stock/precios; el bloqueo duro ocurre al agregar al carrito.
         return matchSearch && matchCat && matchAllowedCat && categoryIsVisible && entry.isSellable && entry.hasActiveTariff;
      });

      // Defensive: Ensure unique IDs to prevent React key warnings
      const seenIds = new Set();
      const result = filtered.map((entry) => entry.product).filter(p => {
            if (seenIds.has(p.id)) return false;
            seenIds.add(p.id);
            return true;
         }).slice(0, isRetailMode && !isCompactHandheld ? 60 : undefined);
      const trace = searchFilterTraceRef.current;
      if (trace?.stages.FILTER_START !== undefined && trace.stages.FILTER_END === undefined) {
         trace.allocationsApprox += filtered.length + result.length + 1;
         markInteractionStage(trace, 'FILTER_END');
      }
      tableLatencyQaMark('FILTER_END', { products: result.length });
      return result;
   }, [sortedSalesCatalogProductEntries, categoryFilter, liveCatalogSearchQuery, canonicalizeCategory, effectiveAllowedCategorySet, categoryLookup.presentationByCanonical, isRetailMode, isCompactHandheld]);

   const retailPreviewKey = isRetailMode && !isMobile && v3Operational && searchTerm.trim()
      ? filteredProducts.filter(isInventoryPresentationEligible).map(product => product.id).join('|')
      : '';
   const [retailPreview, setRetailPreview] = useState<{
      key: string;
      scope: string;
      preparation: typeof presentationPreparationRef.current;
      snapshot: SalePresentationPreview | null;
   } | null>(null);
   useEffect(() => {
      if (!retailPreviewKey || presentationSearchPending) return;
      const preparation = presentationPreparationRef.current;
      let current = true;
      const publish = (snapshot: SalePresentationPreview | null) => {
         if (current && presentationPreparationRef.current === preparation) {
            const remembered = knownSearchPresentations.current;
            const itemIds = remembered.scope === presentationSearchScope ? remembered.itemIds : new Set<string>();
            for (const [id, master] of Object.entries(snapshot?.masters ?? {})) {
               if (master.formats.some(format => format.active && format.allowSale && !format.isBase)) itemIds.add(id);
               else itemIds.delete(id);
            }
            if (itemIds.size > 200) {
               for (const id of itemIds) {
                  if (itemIds.size <= 200) break;
                  itemIds.delete(id);
               }
            }
            knownSearchPresentations.current = { scope: presentationSearchScope, itemIds };
            setRetailPreview({ key: retailPreviewKey, scope: presentationSearchScope, preparation, snapshot });
         }
      };
      if (preparation?.previewAllowed) {
         void preparation.runtime.client.previewMasters(retailPreviewKey.split('|')).then(publish, () => publish(null));
      } else {
         publish(null);
      }
      return () => { current = false; };
   }, [retailPreviewKey, presentationSearchPending, v3Operational, presentationSearchScope, presentationRetry]);
   const matchingRetailPreview = retailPreviewKey && retailPreview?.key === retailPreviewKey
      && retailPreview.scope === presentationSearchScope
      && retailPreview.preparation === presentationPreparationRef.current
      ? retailPreview.snapshot : null;
   // Keep the complete result set searchable. Only the ProductCard DOM follows
   // the current scroll viewport; leaving Venta mounted preserves its state.
   const catalogWindowKey = `${categoryFilter}\u0000${catalogSearchQuery}`;
   const catalogViewportRef = useRef<HTMLDivElement>(null);
   const catalogGridRef = useRef<HTMLDivElement>(null);
   const catalogScrollFrameRef = useRef<number | null>(null);
   const [catalogScroll, setCatalogScroll] = useState({ key: catalogWindowKey, top: 0 });
   const [catalogMeasurements, setCatalogMeasurements] = useState({
      key: '', viewportHeight: 0, columns: 4, rowHeight: 0, rowGap: 12, paddingTop: 0, paddingBottom: 0,
   });
   const catalogMeasurementKey = `${isCompactHandheld}:${usesExpandedCatalog}:${usesSupermarketLayout}:${isMobile}:${uxConfig.gridDensity}:${uxConfig.showProductImages}`;
   const estimatedCatalogRowHeight = isCompactHandheld ? 120 : usesExpandedCatalog
      ? 176
      : usesSupermarketLayout
         ? 230
         : isMobile
            ? (uxConfig.showProductImages ? 194 : 148)
            : (uxConfig.showProductImages ? 214 : 166);
   const catalogProductsForGrid = tableLatencyQaEnabled && tableQa.cardLimit !== null
      ? filteredProducts.slice(0, Math.max(0, tableQa.cardLimit))
      : filteredProducts;
   const catalogRowHeight = catalogMeasurements.key === catalogMeasurementKey && catalogMeasurements.rowHeight > 0
      ? catalogMeasurements.rowHeight
      : estimatedCatalogRowHeight;
   const catalogViewportHeight = catalogMeasurements.viewportHeight || 640;
   const effectiveCatalogRowHeight = usesExpandedCatalog
      ? Math.max(176, (catalogViewportHeight - 24 - catalogMeasurements.rowGap) / 2)
      : catalogRowHeight;
   const virtualCatalogWindow = catalogViewportWindow({
      itemCount: isRetailMode && !isCompactHandheld ? 0 : catalogProductsForGrid.length,
      columns: catalogMeasurements.columns,
      rowHeight: effectiveCatalogRowHeight,
      rowGap: catalogMeasurements.rowGap,
      paddingTop: catalogMeasurements.paddingTop,
      paddingBottom: catalogMeasurements.paddingBottom,
      scrollTop: catalogScroll.key === catalogWindowKey ? catalogScroll.top : 0,
      viewportHeight: catalogViewportHeight,
      overscanRows: CATALOG_OVERSCAN_ROWS,
   });
   const visibleCatalogProducts = useMemo(
      () => {
         freezeCount('CATALOG_RENDER_COUNT');
         tableLatencyQaMark('VISIBLE_PRODUCTS_BUILD_START', { filtered: catalogProductsForGrid.length });
         const visible = catalogProductsForGrid.slice(virtualCatalogWindow.startIndex, virtualCatalogWindow.endIndex);
         tableLatencyQaMark('VISIBLE_PRODUCTS_BUILD_END', { visible: visible.length });
         return visible;
      },
      [catalogProductsForGrid, virtualCatalogWindow.startIndex, virtualCatalogWindow.endIndex]
   );
   const handleCatalogScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
      const top = event.currentTarget.scrollTop;
      if (catalogScrollFrameRef.current !== null) cancelAnimationFrame(catalogScrollFrameRef.current);
      catalogScrollFrameRef.current = requestAnimationFrame(() => {
         setCatalogScroll({ key: catalogWindowKey, top });
         catalogScrollFrameRef.current = null;
      });
   }, [catalogWindowKey]);
   useLayoutEffect(() => {
      catalogViewportRef.current?.scrollTo({ top: 0 });
      setCatalogScroll({ key: catalogWindowKey, top: 0 });
   }, [catalogWindowKey]);
   useLayoutEffect(() => {
      const viewport = catalogViewportRef.current;
      const grid = catalogGridRef.current;
      if (!viewport || !grid) return;
      const measure = () => {
         if (viewport.clientWidth < 1 || viewport.clientHeight < 1) return;
         const computed = getComputedStyle(grid);
         const columns = computed.gridTemplateColumns.split(/\s+/).filter(Boolean).length || 1;
         const rowGap = parseFloat(computed.rowGap) || 0;
         const paddingTop = parseFloat(computed.paddingTop) || 0;
         const paddingBottom = parseFloat(computed.paddingBottom) || 0;
         const firstCard = grid.querySelector<HTMLElement>('.pos-product-card');
         const measuredRowHeight = isCompactHandheld
            ? Math.max(estimatedCatalogRowHeight, ...Array.from(grid.querySelectorAll<HTMLElement>('.pos-product-card'), card => card.scrollHeight + 2))
            : firstCard?.getBoundingClientRect().height || estimatedCatalogRowHeight;
         setCatalogMeasurements(previous => {
            const next = {
               key: catalogMeasurementKey,
               viewportHeight: viewport.clientHeight,
               columns,
               rowHeight: measuredRowHeight,
               rowGap,
               paddingTop,
               paddingBottom,
            };
            return previous.key === next.key
               && previous.viewportHeight === next.viewportHeight
               && previous.columns === next.columns
               && Math.abs(previous.rowHeight - next.rowHeight) < 0.5
               && previous.rowGap === next.rowGap
               && previous.paddingTop === next.paddingTop
               && previous.paddingBottom === next.paddingBottom
               ? previous : next;
         });
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(viewport);
      return () => observer.disconnect();
   }, [catalogMeasurementKey, estimatedCatalogRowHeight, visibleCatalogProducts.length, isCompactHandheld, isCompactHandheld ? virtualCatalogWindow.startIndex : 0]);
   useEffect(() => () => {
      if (catalogScrollFrameRef.current !== null) cancelAnimationFrame(catalogScrollFrameRef.current);
   }, []);

   const submitProductTextSearch = useCallback((rawValue: string, focusTarget?: React.RefObject<HTMLInputElement>): boolean => {
      const normalizedTextSearch = normalizeSearchToken(rawValue);
      if (normalizedTextSearch) {
         setSearchTerm(rawValue.trim());
      }
      const textMatch = normalizedTextSearch
         ? salesCatalogProductEntries.find((entry) => {
            const allowedCategory = categoryLookup.identity.isProductAllowed(entry.product, effectiveAllowedCategorySet);
            const categoryIsVisible = categoryLookup.presentationByCanonical.get(entry.normalizedCategory)?.isActive !== false;
            return entry.searchText.includes(normalizedTextSearch) && allowedCategory && categoryIsVisible && entry.isSellable && entry.hasActiveTariff;
         })
         : null;

      if (textMatch?.product) {
         setErrorToast(null);
         focusTarget?.current?.focus();
         return true;
      }

      return false;
   }, [salesCatalogProductEntries, effectiveAllowedCategorySet, categoryLookup.identity, categoryLookup.presentationByCanonical]);

   submitProductTextSearchRef.current = submitProductTextSearch;

   const handleRetailSearchSubmit = useCallback(async (rawTerm?: string) => {
      if (missingScanLock.current || presentationPicker.getSnapshot()) return;
      retailSelectionEpoch.current++;
      try {
      const trimmed = (rawTerm ?? searchTerm ?? '').trim();
      if (!trimmed) {
         retailSearchInputRef.current?.focus();
         return;
      }

      const { match, added, pending } = await resolveSubmittedCode(trimmed);
      if (missingScanLock.current) return;
      if (match) {
         if (v3Operational && !added && !pending) return;
         setSearchTerm('');
         if (added) announceSaleScan('added', `Producto agregado: ${match.product.name}`);
         retailSearchInputRef.current?.focus();
         return;
      }

      if (submitProductTextSearch(trimmed, retailSearchInputRef)) {
         return;
      }

      announceSaleScan('not-found', 'Código no encontrado');

      retailSearchInputRef.current?.focus();
      } catch (error: any) { setErrorToast(describeV3Error(error)); }
   }, [searchTerm, resolveSubmittedCode, submitProductTextSearch, v3Operational, announceSaleScan, presentationPicker]);

   const categoryOptions = useMemo(() => {
      const allowedCategoryOptions = Array.from(effectiveAllowedCategorySet)
         .map((category) => {
            const id = canonicalizeCategory(category);
            const presentation = categoryLookup.presentationByCanonical.get(id);
            return {
               id,
               label: displayCategory(category),
               color: presentation?.color,
               sortOrder: presentation?.sortOrder ?? Number.MAX_SAFE_INTEGER,
               isActive: presentation?.isActive !== false,
            };
         })
         .filter((category) => category.id && category.label && category.isActive);
      const availableProducts = salesCatalogProductEntries.filter((entry) => {
         if (!entry.isSellable || !entry.hasActiveTariff || !categoryLookup.identity.isProductAllowed(entry.product, effectiveAllowedCategorySet)) return false;
         if (categoryLookup.presentationByCanonical.get(entry.normalizedCategory)?.isActive === false) return false;
         if (effectiveAllowedCategorySet.size > 0) {
            if (!categoryLookup.identity.isProductAllowed(entry.product, effectiveAllowedCategorySet)) return false;
         }
         return true;
      });

      const availableCategoryMap = new Map<string, string>();
      if (v3Operational) {
         for (const category of v3Operational.categories || []) {
            const key = canonicalizeCategory(category.key);
            if (!key || (effectiveAllowedCategorySet.size > 0 && !effectiveAllowedCategorySet.has(key))) continue;
            if (categoryLookup.presentationByCanonical.get(key)?.isActive === false) continue;
            availableCategoryMap.set(key, categoryLookup.canonicalToDisplay.has(key) ? displayCategory(key) : category.label);
         }
      }
      for (const entry of v3Operational ? [] : availableProducts) {
         const normalizedCategory = entry.normalizedCategory;
         const rawCategory = entry.displayCategory;
         if (!rawCategory || availableCategoryMap.has(normalizedCategory)) continue;
         availableCategoryMap.set(normalizedCategory, rawCategory);
      }

      const productCategories = Array.from(availableCategoryMap.entries())
         .map(([id, label]) => {
            const presentation = categoryLookup.presentationByCanonical.get(id);
            return {
               id,
               label,
               color: presentation?.color,
               sortOrder: presentation?.sortOrder ?? Number.MAX_SAFE_INTEGER,
               isActive: presentation?.isActive !== false,
            };
         })
         .filter(category => category.isActive)
         .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label, 'es', { sensitivity: 'base' }));

      const scopedCategories = productCategories.length > 0
         ? productCategories
         : allowedCategoryOptions;

      const dedupedCategoryOptions = new Map<string, { id: string; label: string; color?: string; sortOrder: number; isActive: boolean }>();
      for (const category of scopedCategories) {
         if (!category.id || dedupedCategoryOptions.has(category.id)) continue;
         dedupedCategoryOptions.set(category.id, category);
      }

      return [{ id: 'ALL', label: 'Todas', sortOrder: -1, isActive: true }, ...Array.from(dedupedCategoryOptions.values())];
   }, [canonicalizeCategory, displayCategory, effectiveAllowedCategorySet, salesCatalogProductEntries, categoryLookup.presentationByCanonical, v3Operational]);

   const categoryOptionIds = useMemo(() => categoryOptions.map((option) => option.id), [categoryOptions]);

   useEffect(() => {
      const selectedCategoryKey = categoryFilter === 'ALL' ? 'ALL' : canonicalizeCategory(categoryFilter);
      if (selectedCategoryKey !== 'ALL' && !categoryOptionIds.includes(selectedCategoryKey)) {
         setCategoryFilter('ALL');
      }
   }, [canonicalizeCategory, categoryFilter, categoryOptionIds]);

   // --- PROMOTION ENGINE INTEGRATION ---
   const processedCart = useMemo(() => {
      return activeV3Reservation ? cart : applyPromotions(cart, config, activeTerminalId, selectedCustomer || undefined);
   }, [cart, config, activeTerminalId, selectedCustomer,activeV3Reservation]);

   useEffect(() => {
      if (!activeCartItemId) return;
      const stillExists = processedCart.some((item) => item.cartId === activeCartItemId);
      if (!stillExists) {
         setActiveCartItemId(null);
      }
   }, [processedCart, activeCartItemId]);

   const toggleCartItemFocus = useCallback((cartId?: string | null) => {
      if (!cartId) return;
      setActiveCartItemId((current) => (current === cartId ? null : cartId));
   }, []);

   const operatorTerminal = config.terminals?.find(terminal => terminal.id === activeTerminalId);
   const operatorTerminalLabel = operatorTerminal
      ? String(operatorTerminal.config.terminalName || operatorTerminal.config.stationNumber || 'Caja sin nombre')
      : 'Caja no disponible';
   const renderTicketBrand = (compact = false) => (
      <div className="inline-flex min-w-0 flex-wrap items-center gap-2">
         <SalesOperatorIdentity user={currentUser} terminalLabel={operatorTerminalLabel} compact={compact} />
      </div>
   );
   const cartQuantity = useMemo(
      () => processedCart.reduce((sum, item) => sum + Math.abs(Number(item.quantity || 0)), 0),
      [processedCart]
   );
   const hasClearableFreshItems = useMemo(
      () => cart.some(item => !isKitchenDispatchedCartItem(item)),
      [cart]
   );
   const isTaxIncluded = activeV3Reservation?.pricing.isTaxIncluded ?? (activeTariff?.taxIncluded || false);
   const grossLineTotal = useMemo(
      () => processedCart.reduce((sum, item) => sum + (item.price * item.quantity), 0),
      [processedCart]
   );

   const discountAmount = useMemo(
      () => globalDiscount.type === 'PERCENT'
         ? grossLineTotal * (globalDiscount.value / 100)
         : Math.min(globalDiscount.value, grossLineTotal),
      [globalDiscount.type, globalDiscount.value, grossLineTotal]
   );

   const tipsConfig = config.tipsConfig;
   const serviceCharge = tipsConfig?.serviceCharge;
   const isRecoveredUberOrder = isUberRecoveredReservation(activeRecoveredReservation);
   const effectiveOrderServiceType: OrderServiceType = isRecoveredUberOrder ? 'DELIVERY' : orderServiceType;
   const appliedServiceTaxPolicy = useMemo(
      () => resolveAppliedServiceTaxPolicy(config, activeTerminalConfig, effectiveOrderServiceType),
      [config.serviceTaxPolicies, config.service_tax_policies, config.tipsConfig, activeTerminalConfig, effectiveOrderServiceType],
   );

   const taxBreakdown = useMemo(() => {
      if (activeV3Reservation?.pricing.taxBreakdown) return activeV3Reservation.pricing.taxBreakdown;
      if (isSelectedCustomerTaxExempt) return [];
      return calculateTaxBreakdownFromItems(processedCart, config, {
         discountAmount,
         isTaxIncluded,
         terminalConfig: activeTerminalConfig,
         taxExempt: isSelectedCustomerTaxExempt,
         allowedTaxIds: appliedServiceTaxPolicy.taxIds,
      });
   }, [processedCart, config, discountAmount, isTaxIncluded, activeTerminalConfig, isSelectedCustomerTaxExempt, appliedServiceTaxPolicy.taxIds,activeV3Reservation]);

   const displayTaxBreakdown = useMemo(
      () => consolidateTaxBreakdownForDisplay(taxBreakdown, config.taxes),
      [taxBreakdown, config.taxes]
   );

   const cartTax = activeV3Reservation?.pricing.taxAmount ?? displayTaxBreakdown.reduce((sum, t) => sum + t.amount, 0);
   const primaryTaxLabel = useMemo(() => {
      if (displayTaxBreakdown.length === 1) {
         return formatTaxLineLabel(displayTaxBreakdown[0]);
      }
      return null;
   }, [displayTaxBreakdown]);
   const combinedTaxBreakdown = useMemo(() => {
      if (displayTaxBreakdown.length <= 1) return [];
      return displayTaxBreakdown.map((tax) => ({
         id: tax.id,
         label: formatTaxLineLabel(tax),
         amount: tax.amount,
      }));
   }, [displayTaxBreakdown]);

   const shouldApplyServiceCharge = useMemo(() => {
      return shouldApplyRestaurantServiceCharge({
         isRestaurantMode,
         serviceType: effectiveOrderServiceType,
         serviceCharge,
         grossAfterDiscount: grossLineTotal - discountAmount,
         guests: activeTable?.guests || 0,
         legalTipPolicy: appliedServiceTaxPolicy.legalTip,
      });
   }, [isRestaurantMode, serviceCharge, grossLineTotal, discountAmount, activeTable, effectiveOrderServiceType, appliedServiceTaxPolicy.legalTip]);

   const {
      legalTipRate,
      cartTip,
      cartTotalWithoutTip,
      netSubtotal,
      cartTotal,
   } = useMemo(() => {
      if (activeV3Reservation) {
         const snapshot = activeV3Reservation.pricing;
         return {legalTipRate:0,cartTip:snapshot.serviceChargeAmount,cartTotalWithoutTip:snapshot.total-snapshot.serviceChargeAmount,
            netSubtotal:snapshot.netAmount,cartTotal:snapshot.total};
      }
      const nextLegalTipRate = shouldApplyServiceCharge
         ? Number(appliedServiceTaxPolicy.legalTip?.percentage ?? serviceCharge?.percentage ?? 0) / 100
         : 0;
      const nextCartTip = calculateUncoveredServiceChargeBase(processedCart, config, {
         discountAmount, isTaxIncluded, terminalConfig: activeTerminalConfig,
         taxExempt: isSelectedCustomerTaxExempt, allowedTaxIds: appliedServiceTaxPolicy.taxIds,
      }) * nextLegalTipRate;

      let nextCartTotalWithoutTip = 0;
      let nextNetSubtotal = 0;

      if (isTaxIncluded) {
         nextCartTotalWithoutTip = grossLineTotal - discountAmount;
         nextNetSubtotal = nextCartTotalWithoutTip - cartTax;
      } else {
         nextNetSubtotal = grossLineTotal - discountAmount;
         nextCartTotalWithoutTip = nextNetSubtotal + cartTax;
      }

      return {
         legalTipRate: nextLegalTipRate,
         cartTip: nextCartTip,
         cartTotalWithoutTip: nextCartTotalWithoutTip,
         netSubtotal: nextNetSubtotal,
         cartTotal: nextCartTotalWithoutTip + nextCartTip,
      };
   }, [cartTax, discountAmount, grossLineTotal, isTaxIncluded, serviceCharge?.percentage, shouldApplyServiceCharge, appliedServiceTaxPolicy.legalTip?.percentage, processedCart, config, activeTerminalConfig, isSelectedCustomerTaxExempt, appliedServiceTaxPolicy.taxIds,activeV3Reservation]);

   // Alias for compatibility if needed, though netSubtotal is what we usually display as "Subtotal"
   const cartSubtotal = grossLineTotal; // This represents the sum of list prices
   const baseCurrency = (config.currencies || []).find(c => c.isBase) || (config.currencies || [])[0];
   const salePresentationProps = (product: Product, master: InventoryPresentationMaster) => ({
      itemName: product.name,
      dto: presentationSelectorDTO(master),
      variantId: null,
      tariffId: activeTariffId,
      baseTariffPrice: product.tariffConversion?.sourceUnitPrice ?? getProductPrice(product),
      stockBase: getScopedProductStock(product) - (committedByProduct[product.id] || 0)
         - cart.filter(line => line.id === product.id).reduce((sum, line) => sum + presentationInventoryQuantity(line), 0),
      currencySymbol: product.tariffConversion ? 'US$' : baseCurrency.symbol,
   });
   const getCartItemTaxSummary = useCallback((item: CartItem) => {
      if (isSelectedCustomerTaxExempt) return 'Cliente exento';
      const lineTaxBreakdown = calculateTaxBreakdownFromItems([item], config, {
         isTaxIncluded,
         terminalConfig: activeTerminalConfig,
         absoluteLineValues: true,
         taxExempt: isSelectedCustomerTaxExempt,
         allowedTaxIds: appliedServiceTaxPolicy.taxIds,
      });
      if (lineTaxBreakdown.length === 0) {
         return 'Sin impuestos';
      }
      const lineTaxAmount = Math.abs(lineTaxBreakdown.reduce((sum, tax) => sum + Number(tax.amount || 0), 0));
      return `${lineTaxBreakdown.map((tax) => formatTaxLineLabel(tax)).join(' + ')} (${baseCurrency.symbol}${lineTaxAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`;
   }, [config, isTaxIncluded, activeTerminalConfig, baseCurrency.symbol, isSelectedCustomerTaxExempt, appliedServiceTaxPolicy.taxIds]);
   const reservationAdvanceApplied = activeRecoveredReservation
      ? (isRecoveredUberOrder
         ? Math.min(activeRecoveredReservation.prepaidPayment?.amount || activeRecoveredReservation.balancePaid || 0, cartTotal)
         : activeV3Reservation ? activeRecoveredReservation.balancePaid : Math.min(activeRecoveredReservation.balancePaid || 0, cartTotal))
      : 0;
   const reservationBalanceDue = isRecoveredUberOrder
      ? 0
      : Math.max(0, cartTotal - reservationAdvanceApplied);
   const activeParkedTicket = activeTable?.currentOrderId
      ? parkedTickets.find(ticket => ticket.id === activeTable.currentOrderId)
      : parkedTickets.find(ticket => ticket.id === activeDirectV3TicketId);
   const activePaymentFraction = activeParkedTicket?.paymentFraction;
   const isCurrentPaymentFraction = isPaymentFractionPlanCurrent(activePaymentFraction, cartTotal);
   const nextPaymentFractionPart = isCurrentPaymentFraction
      ? activePaymentFraction?.parts.find(part => part.status === 'PENDING')
      : undefined;
   const pendingPaymentFractionCount = isCurrentPaymentFraction
      ? activePaymentFraction?.parts.filter(part => part.status === 'PENDING').length || 0
      : 0;
   const isIntermediateFractionPayment = Boolean(nextPaymentFractionPart && pendingPaymentFractionCount > 1);
   const [retainedDispatchPayment,setRetainedDispatchPayment]=useState<{phase:string;payments:PaymentEntry[];receipt?:Transaction}|null>(null);
   useEffect(()=>{let live=true;setRetainedDispatchPayment(null);if(!showPaymentModal)return;
      void dbAdapter.readDispatchPendingCheckout?.(processedCart.map(line=>line.cartId)).then(pending=>{if(!live||!pending)return;const source=pending.receipt||pending.source as Record<string,any>;if(source.total===cartTotal&&source.customerId===effectiveSelectedCustomer?.id&&source.items?.length===processedCart.length&&processedCart.every(line=>source.items.some((original:CartItem)=>original.cartId===line.cartId&&original.id===line.id&&original.quantity===line.quantity&&original.price===line.price)))setRetainedDispatchPayment(pending);}).catch(()=>{if(live)setErrorToast('No se pudo recuperar el intento anterior. No registre otro cobro hasta revisarlo.');});
      return()=>{live=false;};
   },[showPaymentModal,processedCart,cartTotal,effectiveSelectedCustomer?.id]);
   const amountDueNow = activeRecoveredReservation
      ? (isRecoveredUberOrder ? 0 : reservationBalanceDue)
      : nextPaymentFractionPart?.amount ?? cartTotal;
   useEffect(() => {
      recordCheckoutDiagnostic('CART_RENDER', { items: processedCart, expectedItemCount: cart.length, total: cartTotal,
         tableId: activeTable?.id, orderId: activeTable?.currentOrderId, terminalId: activeTerminalId });
   }, [processedCart, cartTotal, activeTable?.id, activeTable?.currentOrderId]);

   const canCheckoutWithFiscalPolicy = isOrderTakerMode || isFiscalModeDisabled
      || (isFiscalDisplayScopeCurrent && (fiscalStatus.hasNCF || fiscalReceiptRecoveryAvailable));
   const checkoutActionLabel = isOrderTakerMode
      ? 'GUARDAR PEDIDO'
      : !canCheckoutWithFiscalPolicy
      ? (fiscalDisplayStatus.verificationUnavailable ? 'Sin confirmar' : 'Sin Secuencia')
      : isRecoveredUberOrder
         ? 'FACTURAR UBER'
         : activeRecoveredReservation
            ? 'COBRAR SALDO'
            : nextPaymentFractionPart
               ? `COBRAR CUOTA ${nextPaymentFractionPart.index} DE ${activePaymentFraction?.count}`
               : 'COBRAR';
   useLayoutEffect(() => {
      markSettingsReturnQa(checkoutActionLabel === 'Sin confirmar' ? 'ui.unconfirmed'
         : checkoutActionLabel === 'Sin Secuencia' ? 'ui.noSequence' : 'ui.checkoutLabel');
   }, [checkoutActionLabel]);
   const editableRecoveredReservation = isRecoveredUberOrder ? null : activeRecoveredReservation;
   const isEditingRecoveredReservation = !!editableRecoveredReservation;

   useEffect(() => {
      const orderId = activeTable?.currentOrderId;
      if (offlineTablePaymentFenceRef.current) return;
      if (!orderId) return;
      if (closedTableOrderIdsRef.current.has(String(orderId))) return;
      if (cart.length === 0) return;

      const existing = parkedTicketsRef.current.find(ticket => ticket.id === orderId);
      const nextDigest = buildCartDigest(cart);
      const existingDigest = buildCartDigest(existing?.items || []);
      const sameCustomer = (existing?.customerId || '') === (selectedCustomer?.id || '');
      const sameCustomerName = (existing?.customerName || '') === (selectedCustomer?.name || '');
      const existingTotal = Number(existing?.total || 0);
      const sameFinalTotal = Math.abs(existingTotal - cartTotal) < 0.01;
      const sameDiscount =
         Math.abs(Number(existing?.discountAmount || 0) - discountAmount) < 0.01 &&
         (existing?.discountType || 'PERCENT') === globalDiscount.type &&
         Math.abs(Number(existing?.discountValue || 0) - globalDiscount.value) < 0.01;
      const sameGuests = Number(existing?.guests || 0) === Number(activeTable?.guests || 0);
      const sameServiceType = (existing?.serviceType || 'DINE_IN') === effectiveOrderServiceType;

      if (existingDigest === nextDigest && sameCustomer && sameCustomerName && sameFinalTotal && sameDiscount && sameGuests && sameServiceType) {
         return;
      }

      const syncedTicket: ParkedTicket = {
         id: orderId,
         name: existing?.name || activeBarTabName || `Mesa: ${activeTableContext.compactLabel || activeTable.nombre || activeTable.name || orderId}`,
         alias: existing?.alias,
         tableSellerId: existing?.tableSellerId || getTableSellerId(parkedTicketsRef.current, String(activeTable.id)),
         items: [...cart],
         total: cartTotal,
         discountAmount,
         discountType: globalDiscount.type,
         discountValue: globalDiscount.value,
         guests: activeTable.guests,
         customerId: selectedCustomer?.id,
         customerName: selectedCustomer?.name,
         customerSnapshot: selectedCustomer ? {
            name: selectedCustomer.name,
            taxId: selectedCustomer.taxId,
            address: selectedCustomer.address,
            phone: selectedCustomer.phone,
            email: selectedCustomer.email,
            isTaxExempt: selectedCustomer.isTaxExempt
         } : undefined,
         timestamp: existing?.timestamp || new Date().toISOString(),
         // Editing from any member must retain the shared account's owner and membership.
         tableId: existing?.primaryTableId || activeTable.id,
         primaryTableId: existing?.primaryTableId,
         joinedTableIds: existing?.joinedTableIds,
         orderNumber: readCartOrderNumber(cart) || existing?.orderNumber,
         tableDisplayLabel: activeTableContext.compactLabel || existing?.tableDisplayLabel,
         tableRoomLabel: activeTableContext.roomLabel || existing?.tableRoomLabel,
         barTabId: existing?.barTabId || activeBarTabId || undefined,
         barTabName: existing?.barTabName || activeBarTabName || undefined,
         serviceType: effectiveOrderServiceType,
         paymentFraction: retainCurrentPaymentFractionPlan(existing?.paymentFraction, cartTotal),
      };

      const nextTickets = [
         ...parkedTicketsRef.current.filter(ticket => ticket.id !== orderId),
         syncedTicket
      ];
      // Actualizar la referencia antes de persistir: el siguiente cambio de
      // carrito puede ocurrir antes de que el padre entregue las nuevas props.
      parkedTicketsRef.current = nextTickets;
      const batchClientSync = isClientTerminalMode();

      if (ticketAutoSyncTimeoutRef.current) {
         window.clearTimeout(ticketAutoSyncTimeoutRef.current);
      }

      if (batchClientSync) {
         void Promise.resolve(onUpdateParkedTicketsRef.current(nextTickets, {
            deferRemote: true,
            reason: 'cart_changed',
            changedTicketId: orderId,
         })).catch((error) => {
            console.error('[TABLE_SYNC] No se pudo persistir la cola local de la mesa:', error);
         });
      }

      const flushTicketSync = async () => {
         if (offlineTablePaymentFenceRef.current || closedTableOrderIdsRef.current.has(String(orderId))) {
            ticketAutoSyncFlushRef.current = null;
            ticketAutoSyncTimeoutRef.current = null;
            return;
         }
         try {
            await Promise.resolve(onUpdateParkedTicketsRef.current(nextTickets, {
               reason: batchClientSync ? 'debounced' : 'explicit',
               changedTicketId: orderId,
            }));
            if (closedTableOrderIdsRef.current.has(String(orderId))) {
               return;
            }
            await Promise.resolve(onTableOrderSavedRef.current?.(activeTable, syncedTicket));
         } catch (error) {
            console.error('[TABLE_SYNC] No se pudo sincronizar automáticamente la mesa:', error);
            const syncErrorCode = error instanceof Error ? error.message.slice(0, 80) : 'ERROR_DESCONOCIDO';
            setErrorToast(batchClientSync
               ? 'Cambios guardados localmente. Pendiente de sincronizar.'
               : `La Master no confirmó esta mesa (${syncErrorCode}). No cambies de mesa todavía.`);
            window.setTimeout(() => setErrorToast(null), 5000);
         } finally {
            if (ticketAutoSyncFlushRef.current === flushTicketSync) {
               ticketAutoSyncFlushRef.current = null;
               ticketAutoSyncTimeoutRef.current = null;
            }
         }
      };

      ticketAutoSyncFlushRef.current = flushTicketSync;
      const timeoutId = window.setTimeout(
         () => void flushTicketSync(),
         batchClientSync ? 2_000 : 120,
      );
      ticketAutoSyncTimeoutRef.current = timeoutId;

      return () => {
         if (ticketAutoSyncTimeoutRef.current === timeoutId) {
            window.clearTimeout(timeoutId);
            ticketAutoSyncTimeoutRef.current = null;
         }
         if (ticketAutoSyncFlushRef.current === flushTicketSync) {
            ticketAutoSyncFlushRef.current = null;
         }
      };
   }, [
      activeTable?.id,
      activeTable?.currentOrderId,
      activeTableContext.compactLabel,
      activeTableContext.roomLabel,
      activeTable?.nombre,
      activeTable?.name,
      activeBarTabId,
      activeBarTabName,
      cart,
      cartTotal,
      discountAmount,
      globalDiscount.type,
      globalDiscount.value,
      selectedCustomer?.id,
      selectedCustomer?.name,
   ]);

   const handleCreateReservation = async () => {
      if (activeV3Reservation) { setErrorToast('La reserva recuperada sólo puede facturarse sin editar.'); return; }
      if (cart.length === 0) {
         alert('No hay artículos en el ticket para reservar.');
         return;
      }

      const customer = customers.find(c => c.id === reservationCustomerId) || selectedCustomer;
      if (!customer) {
         alert(`Debe seleccionar un cliente para ${isEditingRecoveredReservation ? 'actualizar' : 'crear'} la reserva.`);
         return;
      }

      if (!reservationDeliveryDate) {
         alert('Debe indicar la fecha de entrega de la reserva.');
         return;
      }

      const advance = Math.max(0, parseFloat(reservationAdvanceInput || '0') || 0);
      const minAdvance = reservationPolicy.requireAdvance
         ? (cartTotal * (Math.max(0, reservationPolicy.minimumAdvancePercent || 0) / 100))
         : 0;

      if (reservationPolicy.requireAdvance && advance < minAdvance) {
         alert(`Anticipo insuficiente. Mínimo requerido: ${baseCurrency.symbol}${minAdvance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${reservationPolicy.minimumAdvancePercent}%).`);
         return;
      }

      if (advance > cartTotal) {
         alert('El abono no puede exceder el total de la reserva.');
         return;
      }

      const now = new Date();
      const expiryDate = new Date(now);
      expiryDate.setDate(expiryDate.getDate() + Math.max(1, reservationPolicy.validityDays || 7));

      const reservationId = editableRecoveredReservation?.id || `RSV-${Date.now()}`;
      const reservationCode = editableRecoveredReservation?.code || `RSV-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      const qrPayload = editableRecoveredReservation?.qrPayload || JSON.stringify({ type: 'RESERVATION_NOTE', id: reservationId, code: reservationCode });
      const warehouseId = editableRecoveredReservation?.warehouseId || defaultSalesWarehouseId || 'wh_central';
      const reservationItems = processedCart.filter(i => (i.quantity || 0) > 0).map(item => ({ ...item }));

      if (reservationItems.length === 0) {
         alert('La reserva requiere al menos una línea de venta positiva.');
         return;
      }

      const reservation: Reservation = {
         id: reservationId,
         code: reservationCode,
         qrPayload,
         customerId: customer.id,
         customerName: customer.name,
         total: cartTotal,
         balancePaid: advance,
         expiryDate: editableRecoveredReservation?.expiryDate || expiryDate.toISOString(),
         status: 'ACTIVE',
         items: reservationItems,
         warehouseId,
         deliveryDate: reservationDeliveryDate ? new Date(`${reservationDeliveryDate}T00:00:00`).toISOString() : undefined,
         terminalId,
         createdById: editableRecoveredReservation?.createdById || currentUser.id,
         createdByName: editableRecoveredReservation?.createdByName || currentUser.name,
         createdAt: editableRecoveredReservation?.createdAt || now.toISOString(),
         updatedAt: now.toISOString(),
         ...(v3Operational ? {v3Snapshot:{binding:reservationItems[0].v3SaleAuthority!.binding,total:cartTotal,
            netAmount:Math.round((cartTotal-cartTax)*100)/100,taxAmount:cartTax,discountAmount,discountType:globalDiscount.type,
            discountValue:globalDiscount.value,isTaxIncluded,serviceChargeAmount:cartTip,serviceType:effectiveOrderServiceType,
            serviceTaxPolicySnapshot:appliedServiceTaxPolicy,taxBreakdown,customerSnapshot:buildTransactionCustomerSnapshot(customer)}} : {})
      };

      if (v3Operational) {
         assertFormatsPostingClosed(reservationItems);
         await v3Operational.validate(reservationItems);
         validateV3ReservationPricing(reservation,config);
      }
      await db.saveDocument('reservations', reservation);
      if (editableRecoveredReservation) {
         const previousWarehouseId = editableRecoveredReservation.warehouseId || defaultSalesWarehouseId || 'wh_central';
         await transferStockToCommitted(editableRecoveredReservation.items || [], previousWarehouseId, products, 'RELEASE');
         await transferStockToCommitted(reservation.items, warehouseId, products, 'COMMIT');
      } else {
         await transferStockToCommitted(reservation.items, warehouseId, products, 'COMMIT');
      }
      await reloadReservations();

      setShowReservationModal(false);
      setShowReservationReceipt(reservation);
      setReservationAdvanceInput('0');
      setReservationDeliveryDate('');
      setReservationCustomerId('');
      recordCheckoutDiagnostic('CART_CLEAR_REQUEST', { items: cart, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, reason: 'POS_CLEAR_03' });
      onUpdateCart([]);
      onSelectCustomer(null);
      setActiveRecoveredReservation(null);
      setActiveV3Reservation(null);
      setSuccessToast(`Reserva ${reservation.code} ${isEditingRecoveredReservation ? 'actualizada' : 'creada'}`);
   };

   const loyaltyEnabled = useSyncExternalStore(
      subscribeErpLoyaltyBindingStore,
      () => Boolean(getEffectiveLoyaltyConfig(config)?.isEnabled),
      () => Boolean(config.loyalty?.isEnabled),
   );
   const pointsEarned = useMemo(
      () => loyaltyEnabled ? calculatePointsEarned(processedCart, config) : 0,
      [processedCart, config, loyaltyEnabled],
   );
   const primaryLoyaltyCard = selectedCustomer ? getPrimaryLoyaltyCard(selectedCustomer) : undefined;
   const currentPoints = primaryLoyaltyCard?.pointsBalance || 0;

   // --- VISOR SYNC ---
   useEffect(() => {
      const displayConfig = activeTerminalConfig?.hardware?.customerDisplay;
      // Always push state to visor if it's listening - the visor will only display if opened
      visorSync.pushState({
         cart: processedCart,
         subtotal: cartSubtotal,
         tax: cartTax,
         discountAmount: discountAmount,
         total: cartTotal,
         welcomeMessage: displayConfig?.welcomeMessage || '¡Bienvenidos!',
         ads: (displayConfig?.ads || []).filter(ad => ad.active),
         currencySymbol: baseCurrency.symbol,
         salesQuantityDecimals: quantityPresentation.salesDecimals
      });
   }, [processedCart, cartSubtotal, cartTax, discountAmount, cartTotal, activeTerminalConfig, baseCurrency, quantityPresentation.salesDecimals]);

   useEffect(() => {
      const isVisorMode = isCustomerDisplaySurface();
      if (isVisorMode) return;
      void maybeAutoLaunchCustomerDisplay(
         activeTerminalConfig?.hardware?.customerDisplay,
         { contextKey: terminalId || activeTerminal?.id || 'default' },
      );
   }, [activeTerminal?.id, activeTerminalConfig?.hardware?.customerDisplay, terminalId]);

   useEffect(() => {
      if (cart.length > 0) {
         cartEndRef.current?.scrollIntoView({ behavior: 'smooth' });
      }
   }, [cart.length]);

   useEffect(() => {
      if (cart.length === 0 && activeRecoveredReservation) {
         setActiveRecoveredReservation(null);
      setActiveV3Reservation(null);
      }
   }, [cart.length, activeRecoveredReservation]);

   useEffect(() => {
      if (cart.length > 0 || !redeemedCoupon) return;
      setRedeemedCoupon(null);
      setCouponCode('');
      setGlobalDiscount({ type: 'PERCENT', value: 0 });
   }, [cart.length, redeemedCoupon]);
   const updateCartItem = async (updatedItem: CartItem | null, cartIdToDelete?: string) => {
      if (blockRecoveredUberOrderMutation('editar el pedido')) return;
      const isSubtotalizedMutation = hasSubtotalizedCart;
      const isDeletingItem = Boolean(cartIdToDelete || updatedItem === null);
      if (!(await authorizeSubtotalizedEdit('Modificar artículo o cantidad de ticket subtotalizado'))) return;

      let newCart: CartItem[] = [];
      let invalidatesPriorSubtotal = false;

      if (cartIdToDelete || updatedItem === null) {
         const targetCartId = cartIdToDelete || editingItem?.cartId;
         const originalItem = (cart || []).find(i => i.cartId === targetCartId);
         invalidatesPriorSubtotal = Boolean(originalItem?.subtotalizedAt);
         const isHotRestaurantReversal = canReverseRestaurantDraftWithoutApproval(isRestaurantOrderContext, originalItem);
         if (isKitchenDispatchedCartItem(originalItem)) {
            alert(isKdsReturnedCartItem(originalItem)
               ? 'Este artículo ya fue devuelto en cocina y queda bloqueado para auditoría.'
               : 'Este artículo ya fue enviado al KDS. Usa Devolver para marcarlo en cocina; no se puede borrar directamente.'
            );
            return;
         }

         // Void Line Check
         if ((!isSubtotalizedMutation && !isHotRestaurantReversal) || activeTerminalConfig?.security?.requirePinForVoid) {
            const authorized = await requestApproval({
               permission: 'POS_VOID_ITEM',
               actionDescription: 'Eliminar artículo del carrito',
               context: { itemId: targetCartId }
            });
            if (!authorized) return;
         }

         newCart = cart.filter(i => i.cartId !== targetCartId);
      } else {
         // Update Check (Price Override / Discount)
         const originalItem = (cart || []).find(i => i.cartId === updatedItem.cartId);
         invalidatesPriorSubtotal = Boolean(originalItem?.subtotalizedAt);

         if (originalItem && !sameWeightPresentation(originalItem.weightPresentation, updatedItem.weightPresentation)) {
            setErrorToast('La unidad capturada de esta línea no puede cambiarse.'); return;
         }
         if (!originalItem || !isValidCartQuantityTransition(originalItem.quantity, updatedItem.quantity)) {
            setErrorToast('La cantidad no puede llegar a cero ni cambiar una venta en devolución. Use Eliminar o el modo Devolución.');
            window.setTimeout(() => setErrorToast(null), 4000);
            return;
         }

         if (isKitchenDispatchedCartItem(originalItem)) {
            const originalQty = Number(originalItem.quantity || 0);
            const nextQty = Number(updatedItem.quantity || 0);
            if (Math.abs(nextQty - originalQty) > 0.0001) {
               alert(isKdsReturnedCartItem(originalItem)
                  ? 'Este artículo ya fue devuelto en cocina y queda bloqueado para auditoría.'
                  : 'Este artículo ya fue enviado al KDS. Para cancelar la preparación usa Devolver; para agregar más cantidad, agrega una línea nueva.'
               );
               return;
            }
         }

         if (
            (!isSubtotalizedMutation
              && requiresRestaurantReductionApproval(isRestaurantOrderContext, originalItem, Number(updatedItem.quantity)))
            || (activeTerminalConfig?.security?.requirePinForVoid === true
              && Math.abs(Number(updatedItem.quantity)) < Math.abs(Number(originalItem.quantity)))
         ) {
            const authorized = await requestApproval({
               permission: 'POS_VOID_ITEM',
               actionDescription: 'Rebajar cantidad de artículo guardado en mesa',
               context: {
                  itemId: updatedItem.cartId,
                  ticketId: activeTable?.currentOrderId || activeDirectV3TicketId,
                  originalValue: originalItem.quantity,
                  newValue: updatedItem.quantity,
               }
            });
            if (!authorized) return;
         }

         updatedItem = resizeInventoryPresentationLine(updatedItem,updatedItem.quantity);
         // Stock Check (Quantity Increase), in historical base units for formats.
         if (originalItem && updatedItem.quantity > originalItem.quantity) {
            const diff = presentationInventoryQuantity(updatedItem) - presentationInventoryQuantity(originalItem);
            if (!canAddItemToCart(updatedItem, diff)) return;
         }
         const requestedLineDiscountPercent = updatedItem.adjustmentSource === 'MANUAL_DISCOUNT'
            ? Math.max(0, Number(updatedItem.discountRate || 0) * 100)
            : 0;
         const previousLineDiscountPercent = originalItem.adjustmentSource === 'MANUAL_DISCOUNT'
            ? Math.max(0, Number(originalItem.discountRate || 0) * 100)
            : 0;
         if (requestedLineDiscountPercent > previousLineDiscountPercent + 0.0001) {
            const authorized = await requestApproval({
               permission: 'POS_DISCOUNT',
               actionDescription: `Aplicar ${requestedLineDiscountPercent.toFixed(2)}% de descuento a ${updatedItem.name}`,
               context: {
                  itemId: updatedItem.cartId,
                  originalValue: previousLineDiscountPercent,
                  newValue: requestedLineDiscountPercent,
               },
            });
            if (!authorized) return;
         }
         newCart = cart.map(item => item.cartId === updatedItem.cartId ? updatedItem : item);
      }

      // Editing a line printed on the prior pre-check invalidates that proof.
      // Changing a later line must preserve the marked lines and their history.
      if (invalidatesPriorSubtotal) newCart = clearCartSubtotalization(newCart);

      // Borrar la última línea debe cerrar esta cuenta mediante el mismo flujo
      // explícito usado al salir de una mesa vacía. Persistir `items: []` sobre
      // el ticket anterior dejaría su total viejo y reviviría un cargo fantasma
      // después de reiniciar la app.
      if (isDeletingItem && activeTable && newCart.length === 0) {
         setActiveCartItemId(null);
         setEditingItem(null);
         await releaseActiveEmptyTable({ silent: true, force: true });
         return;
      }

      onUpdateCart(newCart);

      // KDS Sync (if active table)
      if (activeTable) {
         const ticketId = activeTable.currentOrderId;

         // Update Local Persistence
         if (onUpdateParkedTickets) {
            const updatedTickets = parkedTickets.map(p => p.id === ticketId ? { ...p, items: newCart } : p);
            onUpdateParkedTickets(updatedTickets);
         }
      }
   };

   const handleClearAllCartItems = async () => {
      if (!cart.length) return;
      if (!await clicConfirm('¿Eliminar todos los artículos del ticket?')) return;
      onUpdateCart([]);
   };

   const handleClearFreshCartItems = async () => {
      if (blockRecoveredUberOrderMutation('limpiar los artículos nuevos del ticket')) return;
      if (hasSubtotalizedCart) {
         if (!await clicConfirm('¿Eliminar por completo este ticket subtotalizado? Esta acción liberará la mesa.')) return;
         const authorized = await requestApproval({
            permission: 'POS_VOID_SUBTOTALIZED_TICKET',
            actionDescription: 'Eliminar ticket subtotalizado',
            context: {
               ticketId: activeTable?.currentOrderId || activeDirectV3TicketId,
               reason: 'Eliminación completa posterior a la impresión del subtotal'
            }
         });
         if (!authorized) return;
         setGlobalDiscount({ type: 'PERCENT', value: 0 });
         setRedeemedCoupon(null);
         setCouponCode('');
         if (activeTable) {
            await releaseActiveEmptyTable({ force: true });
         } else {
            recordCheckoutDiagnostic('CART_CLEAR_REQUEST', { items: cart, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, reason: 'POS_CLEAR_04' });
            onUpdateCart([]);
         }
         return;
      }
      if (cart.length === 0) return;

      const freshItems = cart.filter(item => !isKitchenDispatchedCartItem(item));
      const dispatchedItems = cart.filter(item => isKitchenDispatchedCartItem(item));
      const allFreshItemsAreHotRestaurantDrafts = freshItems.every(item =>
         canReverseRestaurantDraftWithoutApproval(isRestaurantOrderContext, item)
      );

      if (freshItems.length === 0) {
         alert('No hay artículos nuevos para borrar. Los artículos enviados a cocina deben devolverse.');
         return;
      }

      const confirmMessage = dispatchedItems.length > 0
         ? `Se borrarán ${freshItems.length} artículo(s) nuevo(s). ${dispatchedItems.length} artículo(s) ya enviados a cocina se mantendrán en el ticket.`
         : `Se borrarán todos los artículos nuevos del ticket (${freshItems.length}).`;

      if (!await clicConfirm(`${confirmMessage}\n\n¿Continuar?`)) return;

      if (!allFreshItemsAreHotRestaurantDrafts || activeTerminalConfig?.security?.requirePinForVoid) {
         const authorized = await requestApproval({
            permission: 'POS_VOID_ITEM',
            actionDescription: 'Limpiar artículos nuevos del ticket',
            context: {
               ticketId: activeTable?.currentOrderId || activeDirectV3TicketId,
               reason: `Limpiar ${freshItems.length} artículo(s) nuevo(s); mantener ${dispatchedItems.length} enviado(s) a cocina`,
            }
         });
         if (!authorized) return;
      }

      setActiveCartItemId(null);
      setEditingItem(null);

      // When every line is removed, the table closure owns the cart change.
      // Publishing an empty cart first can start a second ticket sync while
      // the release is still in flight.
      if (activeTable && dispatchedItems.length === 0) {
         await releaseActiveEmptyTable({ silent: true, force: true });
      } else {
         onUpdateCart(dispatchedItems);
      }

      if (activeTable && dispatchedItems.length > 0) {
         const ticketId = activeTable.currentOrderId;
         if (ticketId) {
            const total = dispatchedItems.reduce((sum, i) => sum + (Number(i.price || 0) * Number(i.quantity || 0)), 0);
            const updatedTickets = (Array.isArray(parkedTickets) ? parkedTickets : []).map(p =>
               p.id === ticketId ? { ...p, items: dispatchedItems, total } : p
            );
            await Promise.resolve(onUpdateParkedTickets(updatedTickets));

         }
      }

      const keptMessage = dispatchedItems.length > 0
         ? ` ${dispatchedItems.length} enviado(s) a cocina se mantienen.`
         : '';
      setSuccessToast(`${freshItems.length} artículo(s) nuevo(s) borrado(s).${keptMessage}`);
   };

   const syncConsignmentSettlement = useCallback(async (transaction: Transaction): Promise<Transaction> => {
      const consignmentItems = (transaction.items || []).filter(item => item.consignmentId && item.consignmentLineId);
      if (consignmentItems.length === 0) return transaction;

      const alreadySyncedKeys = readConsignmentSyncKeys();
      const grouped = new Map<string, CartItem[]>();
      consignmentItems.forEach(item => {
         const consignmentId = String(item.consignmentId || '').trim();
         if (!consignmentId) return;
         grouped.set(consignmentId, [...(grouped.get(consignmentId) || []), item]);
      });

      const responses: unknown[] = [];
      try {
         for (const [consignmentId, items] of grouped.entries()) {
            const payload = {
               transaction: {
                  id: transaction.id,
                  displayId: transaction.displayId,
                  date: transaction.date,
                  terminalId: transaction.terminalId,
                  userId: transaction.userId,
                  userName: transaction.userName,
               },
               lines: items
                  .map(item => {
                     const idempotencyKey = `${consignmentId}:${item.consignmentLineId}:${transaction.id}`;
                     if (alreadySyncedKeys.has(idempotencyKey)) return null;
                     return {
                        consignmentLineId: String(item.consignmentLineId),
                        productId: item.id,
                        quantity: Math.abs(Number(item.quantity || 0)),
                        unitPrice: Number(item.price || 0),
                        total: Math.abs(Number(item.quantity || 0)) * Number(item.price || 0),
                        localCartId: item.cartId,
                        idempotencyKey,
                     };
                  })
                  .filter(Boolean) as Array<{
                     consignmentLineId: string;
                     productId: string;
                     quantity: number;
                     unitPrice: number;
                     total: number;
                     localCartId?: string;
                     idempotencyKey: string;
                  }>,
            };

            if (payload.lines.length === 0) continue;

            const response = transaction.documentType === 'REFUND'
               ? await consignmentSyncService.returnConsignment(consignmentId, payload)
               : await consignmentSyncService.liquidateConsignment(consignmentId, payload);
            responses.push(response);
            payload.lines.forEach(line => alreadySyncedKeys.add(line.idempotencyKey));
            saveConsignmentSyncKeys(alreadySyncedKeys);
         }

         const updated: Transaction = {
            ...transaction,
            consignmentSyncStatus: 'SYNCED',
            consignmentSyncedAt: new Date().toISOString(),
            consignmentSyncError: undefined,
            consignmentSyncResponse: responses,
         };
         await db.saveDocument('transactions', updated);
         await db.saveDocument('transactionHistory', { ...updated, syncStatus: updated.syncStatus || 'PENDING' } as any).catch(() => undefined);
         return updated;
      } catch (error) {
         const updated: Transaction = {
            ...transaction,
            consignmentSyncStatus: 'ERROR',
            consignmentSyncError: error instanceof Error ? error.message : 'No se pudo sincronizar la consignación.',
         };
         await db.saveDocument('transactions', updated).catch(() => undefined);
         await db.saveDocument('transactionHistory', { ...updated, syncStatus: updated.syncStatus || 'PENDING' } as any).catch(() => undefined);
         setErrorToast('Ticket guardado, pero la liquidación de consignación quedó pendiente.');
         setTimeout(() => setErrorToast(null), 4000);
         return updated;
      }
   }, []);


   const completedReservationForReceipt = async (): Promise<Transaction | null> => {
      if (!activeV3Reservation || !v3Operational?.completedReservation) return null;
      return v3Operational.completedReservation(activeV3Reservation.reservation,cart,selectedCustomer?.id);
   };

   const clearCompletedReservationCart = () => {
      onUpdateCart([]);
      resetCompletedSaleDiscount(setGlobalDiscount);
      setRedeemedCoupon(null); setCouponCode(''); onSelectCustomer(null);
      setIsReturnMode(false); setRefundAuthorizedBy(null);
      setActiveRecoveredReservation(null); setActiveV3Reservation(null); setOrderServiceType('DINE_IN');
   };

   const canReconcileOrdinaryOfflineFiscalSale = () => Boolean(v3Operational && isRetailMode
      && !activeTable && !activeParkedTicket && !activeDirectV3TicketId && !hasV3ReservationCart
      && !activeV3Reservation && !activeRecoveredReservation && !activePaymentFraction && !isReturnMode
      && !redeemedCoupon && dispatchProjection?.mode !== 'WAREHOUSE_DISPATCH' && !dispatchCheckoutRef.current && !trackingCheckoutRef.current
      && processedCart.length && processedCart.every(line => line.quantity > 0 && !line.articleFormat
         && !line.trackingData?.length && !line.consignmentId));

   const retireInterruptedOrdinaryFiscalSale = async (checkout: FiscalWorkflowCheckoutV2) => {
      try {
         const scope = readFiscalWorkflowLocalScope(activeTerminalConfig, terminalId);
         const retired = await retirePreparedOrdinaryFiscalAttempt({
            checkout, scope, cartIdentity: currentFiscalCheckoutCartIdentity(),
         }, fiscalWorkflowV2Client.localCheckoutForReceipt, attempt => fiscalWorkflowV2Client.retirePendingAllocation(attempt));
         if (retired) setSuccessToast('Se cerró el intento sin cobro. Revisa el ticket y vuelve a cobrar.');
      } catch (error) {
         // A concurrent effect or a storage error leaves the checkout protected.
         console.warn('[PAYMENT] No se pudo cerrar el intento fiscal sin efectos.', error);
      }
   };

   const matchesLiveOrdinaryFiscalAttempt = (checkout: FiscalWorkflowCheckoutV2) => {
      const ui = fiscalRetirementUIRef.current;
      if (fiscalCheckoutRef.current !== checkout || ui.currentFiscalCheckoutCartIdentity() !== checkout.cartIdentity) return false;
      try {
         return fiscalWorkflowScopeKey(readFiscalWorkflowLocalScope(ui.terminalConfig, ui.terminalId)) === checkout.scopeKey;
      } catch {
         return false;
      }
   };

   const legacyFiscalAttemptRef=useRef(new LegacyFiscalCheckoutAttempt());

   const handlePaymentConfirm = async (payments: PaymentEntry[], voluntaryTip?: number, confirmLocalPayment?: (draft: Transaction) => Promise<boolean>): Promise<Transaction | null> => {
      recordCheckoutDiagnostic('CHECKOUT_CONFIRM', { items: processedCart, expectedItemCount: cart.length, total: cartTotal, payments, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, terminalId: activeTerminalId });
      if (paymentFinalizationInFlightRef.current) {
         const startedAt = paymentFinalizationStartedAtRef.current;
         const stale = !startedAt || Date.now() - startedAt >= PAYMENT_FINALIZATION_STALE_MS;
         if (!stale) {
            console.warn('[PAYMENT] Se ignoró un segundo intento de finalizar la misma venta.');
            // Never answer with a bare null: the cashier would see "revise el motivo" with no motivo.
            throw new Error('PAYMENT_FINALIZATION_IN_FLIGHT');
         }
         // A finalize that never settled (network/native hang) must not leave the box unable to charge.
         console.warn('[PAYMENT] El intento de cobro anterior quedó sin respuesta; se libera para reintentar.');
      }
      const paymentTrace = getLatestPosInteraction('PAYMENT_CONFIRM');
      paymentFinalizationStartedAtRef.current = Date.now();
      paymentFinalizationInFlightRef.current = true;
         const withTimeout = async <T,>(promise: Promise<T>, timeoutMs: number, timeoutLabel: string): Promise<T> => {
         let timeoutHandle: number | undefined;
         try {
            return await Promise.race([
               promise,
               new Promise<T>((_, reject) => {
                  timeoutHandle = window.setTimeout(() => reject(new Error(timeoutLabel)), timeoutMs);
               })
            ]);
         } finally {
            if (timeoutHandle) window.clearTimeout(timeoutHandle);
         }
      };

      try {
         const legacyAttemptIdentity=JSON.stringify({terminalId:activeTerminalId,cart:processedCart,customerId:effectiveSelectedCustomer?.id||null,
            payments,total:cartTotal,tip:voluntaryTip||0,fiscalType:fiscalStatus.type,discount:globalDiscount,userId:currentUser.id});
         const pendingLegacyDraft=legacyFiscalAttemptRef.current.resume(legacyAttemptIdentity);
         const retainedLegacyTxn=pendingLegacyDraft
            ?await withTimeout(pendingLegacyDraft,25000,'TIMEOUT_CREATE_TRANSACTION'):undefined;
         const completed = await completedReservationForReceipt();
         if (completed) { clearCompletedReservationCart(); return completed; }
         const receipt=await resolveCommittedFiscalReceipt(payments.map(payment=>payment.id));
         if(receipt)bindCommittedFiscalReceipt(receipt);
         if(fiscalCheckoutRef.current&&['COMMITTED','ACKNOWLEDGED'].includes(fiscalCheckoutRef.current.phase)){
            const prior=(await db.getDocument('transactions',fiscalCheckoutRef.current.transactionId)||await db.getDocument('transactionHistory',fiscalCheckoutRef.current.transactionId)) as Transaction|null;
            if(!prior)throw Error('FISCAL_WORKFLOW_COMMITTED_RECEIPT_REQUIRED');
            assertFiscalWorkflowCheckoutReplay(fiscalCheckoutRef.current,prior as Transaction,currentFiscalCheckoutCartIdentity(),readFiscalWorkflowLocalScope(activeTerminalConfig,activeTerminal?.id||'T1'),payments.map(payment=>payment.id));
            if(receipt)await authorizeFiscalReceiptRecovery();
            if(prior.fiscalSaleContext&&activeTable&&prior.fiscalSaleContext.accountId===String(activeTable.currentOrderId)){
              const remaining=parkedTicketsRef.current.filter(ticket=>ticket.id!==prior.fiscalSaleContext!.accountId);
              parkedTicketsRef.current=remaining;
              await Promise.resolve(onUpdateParkedTicketsRef.current(remaining));
              await Promise.resolve(onTableOrderClosedRef.current?.(activeTable,activeTable.currentOrderId,remaining));
              onClearActiveTable?.();
            }
            await fiscalWorkflowV2Client.acknowledge(fiscalCheckoutRef.current);trackingCheckoutRef.current=null;fiscalCheckoutRef.current=null;fiscalCheckoutOperationRef.current=null;offlineTableFiscalContextRef.current=undefined;offlineTablePaymentFenceRef.current=false;
            if((prior as any).articleFormatWire?.schema_version===2)void fiscalWorkflowV2Client.prefetch().catch(()=>undefined);
            trackingCheckoutRef.current=null;onUpdateCart([]);onSelectCustomer(null);return prior as Transaction;
         }

         const dispatchReceipt=await resolveCommittedDispatchReceipt();
         if(dispatchReceipt){await onTransactionComplete(dispatchReceipt);onUpdateCart([]);resetCompletedSaleDiscount(setGlobalDiscount);setRedeemedCoupon(null);setCouponCode('');onSelectCustomer(null);dispatchCheckoutRef.current=null;return dispatchReceipt;}
         if(dispatchCheckoutRef.current?.recoveryPayments){
            const retained=dispatchCheckoutRef.current,source=retained.source;
            if(dispatchPaymentIntents(payments)!==dispatchPaymentIntents(retained.recoveryPayments))throw Error('DISPATCH_PRECHARGE_EFFECT_CONFLICT');
            if(fiscalCheckoutRef.current){
               const checkout=fiscalCheckoutRef.current;
               if(checkout.checkoutId!==retained.checkoutId||checkout.transactionId!==retained.transactionId||checkout.phase!=='EFFECT_POSSIBLE'||!checkout.allocation||!checkout.offlineSaleDate||!checkout.allocationIssuance)throw Error('DISPATCH_JOINT_CHECKOUT_RECONCILIATION_REQUIRED');
               const reservation=await fiscalWorkflowV2Client.allocationDraft(checkout);
               if(reservation.ncf!==checkout.allocation.ncf||JSON.stringify(reservation.fiscalIssuance)!==JSON.stringify(checkout.allocationIssuance)||reservation.fiscalEnvironment!==checkout.allocation.environment)throw Error('DISPATCH_JOINT_CHECKOUT_RECONCILIATION_REQUIRED');
               const fiscalFields={fiscalWorkflowCheckoutId:checkout.checkoutId,fiscalAllocationAuthorizationId:checkout.allocation.authorizationId,date:checkout.offlineSaleDate,ncf:checkout.allocation.ncf,ncfType:checkout.allocation.ncfType,electronicNcf:checkout.allocation.ncf,fiscalIssuance:checkout.allocationIssuance,fiscalEnvironment:reservation.fiscalEnvironment,fiscalMode:'ECF' as const,fiscalProvider:'MSELLER' as const,...(checkout.fiscalSaleContext?{fiscalSaleContext:checkout.fiscalSaleContext}:{})};
               const matchesFiscal=(value:Transaction)=>value.id===checkout.transactionId&&value.fiscalWorkflowCheckoutId===checkout.checkoutId&&value.fiscalAllocationAuthorizationId===checkout.allocation!.authorizationId&&value.date===checkout.offlineSaleDate&&value.ncf===checkout.allocation!.ncf&&value.ncfType===checkout.allocation!.ncfType&&value.fiscalEnvironment===reservation.fiscalEnvironment&&value.fiscalMode==='ECF'&&value.fiscalProvider==='MSELLER'&&JSON.stringify(value.fiscalIssuance)===JSON.stringify(checkout.allocationIssuance);
               const draft=await transactionService.createTransaction({...source,...fiscalFields,id:retained.transactionId,documentType:'TICKET',seriesId:resolveTerminalDocumentSeriesId(activeTerminalConfig,'TICKET'),terminalId:activeTerminalId,userId:source.userId,userName:currentUser.name,status:'COMPLETED',payments} as Partial<Transaction>,{deferDurablePersistence:true});
               if(!matchesFiscal(draft))throw Error('DISPATCH_JOINT_CHECKOUT_RECONCILIATION_REQUIRED');
               await onTransactionComplete({...draft,...source,...fiscalFields,id:retained.transactionId,payments} as Transaction);
               const captured=(await db.getDocument('transactions',retained.transactionId)||await db.getDocument('transactionHistory',retained.transactionId)) as Transaction|null;
               if(!captured?.companyDispatchSource?.sequence||!matchesFiscal(captured))throw Error('DISPATCH_NATIVE_CAPTURE_REQUIRED');
               await fiscalWorkflowV2Client.acknowledge(checkout);
               fiscalCheckoutRef.current=null;fiscalCheckoutOperationRef.current=null;offlineTableFiscalContextRef.current=undefined;offlineTablePaymentFenceRef.current=false;
               onUpdateCart([]);resetCompletedSaleDiscount(setGlobalDiscount);setRedeemedCoupon(null);setCouponCode('');onSelectCustomer(null);dispatchCheckoutRef.current=null;return captured;
            }
            const draft=await transactionService.createTransaction({...source,id:retained.transactionId,documentType:'TICKET',seriesId:resolveTerminalDocumentSeriesId(activeTerminalConfig,'TICKET'),date:new Date().toISOString(),terminalId:activeTerminalId,userId:source.userId,userName:currentUser.name,status:'COMPLETED',fiscalMode:'NONE',fiscalProvider:'NONE',payments} as Partial<Transaction>,{deferDurablePersistence:true});
            await onTransactionComplete({...draft,...source,id:retained.transactionId,payments} as Transaction);
            const captured=(await db.getDocument('transactions',retained.transactionId)||await db.getDocument('transactionHistory',retained.transactionId)) as Transaction|null;
            if(!captured?.companyDispatchSource?.sequence)throw Error('DISPATCH_NATIVE_CAPTURE_REQUIRED');
            onUpdateCart([]);resetCompletedSaleDiscount(setGlobalDiscount);setRedeemedCoupon(null);setCouponCode('');onSelectCustomer(null);dispatchCheckoutRef.current=null;return captured;
         }
         const trackingReceipt=await resolveCommittedTrackingReceipt(payments.map(payment=>payment.id));
         if(trackingReceipt){
            await authorizeFiscalReceiptRecovery();
            if(trackingReceipt.restaurantOrderId&&activeTable&&String(trackingReceipt.restaurantOrderId)===String(activeTable.currentOrderId)){
               const remaining=parkedTicketsRef.current.filter(ticket=>ticket.id!==String(trackingReceipt.restaurantOrderId));parkedTicketsRef.current=remaining;
               await Promise.resolve(onUpdateParkedTicketsRef.current(remaining));await Promise.resolve(onTableOrderClosedRef.current?.(activeTable,activeTable.currentOrderId,remaining));onClearActiveTable?.();
            }
            trackingCheckoutRef.current=null;onUpdateCart([]);resetCompletedSaleDiscount(setGlobalDiscount);onSelectCustomer(null);return trackingReceipt;
         }

         if(processedCart.some(line=>line.articleFormat)&&!dispatchCheckoutRef.current){
            if(!formatRuntime||!fiscalCheckoutRef.current?.permit||processedCart.some(line=>line.quantity<=0)||activeTable||activeDirectV3TicketId||activeV3Reservation||activeRecoveredReservation)throw Error('FISCAL_WORKFLOW_FORMAT_NOT_READY');
            await formatRuntime.assertCurrent();const result=await formatRuntime.commitSale({checkout:fiscalCheckoutRef.current,lines:processedCart,ncfType:requiredSaleFiscalType,buyer:buildTransactionCustomerSnapshot(effectiveSelectedCustomer)||{},customerId:effectiveSelectedCustomer?.id,payments,seriesId:resolveTerminalDocumentSeriesId(activeTerminalConfig,'TICKET')!,userId:currentUser.id,userName:currentUser.name});
            await onTransactionComplete(result);await fiscalWorkflowV2Client.acknowledge(fiscalCheckoutRef.current);trackingCheckoutRef.current=null;fiscalCheckoutRef.current=null;fiscalCheckoutOperationRef.current=null;offlineTableFiscalContextRef.current=undefined;offlineTablePaymentFenceRef.current=false;
            void fiscalWorkflowV2Client.prefetch().catch(()=>undefined);
            onUpdateCart([]);resetCompletedSaleDiscount(setGlobalDiscount);onSelectCustomer(null);return result;
         }
         if(!dispatchCheckoutRef.current)assertFormatsPostingClosed(processedCart);
         if(!retainedLegacyTxn)await assertCheckoutFiscalAuthority();
         if (!retainedLegacyTxn&&v3Operational&&!dispatchCheckoutRef.current) {
            try { await (v3Operational.validateCheckout ?? v3Operational.validate)(processedCart, { ticketId: activeTable?.currentOrderId || activeDirectV3TicketId, claimId: activeDirectV3TicketId, reservationId:activeV3Reservation?.reservation.id,reservationClaimId:activeV3Reservation?.claimId, tableId: activeTable?.id === undefined ? undefined : String(activeTable.id) }); }
            catch (error: any) {
               // Name the warehouse where the ticket's articles actually live: "no disponible" alone
               // leaves the cashier without a decision.
               if (/SYNC_V3_WAREHOUSE_UNAVAILABLE/.test(String(error?.message || ''))) {
                  const alternative = alternativeWarehouseForLines(processedCart as any, warehouses, defaultSalesWarehouseId);
                  const current = (warehouses || []).find(row => row.id === defaultSalesWarehouseId);
                  if (alternative) throw Error(`Este ticket usa artículos que no están activos en ${current?.name || current?.code || 'el almacén de esta caja'}; están activos en ${alternative.name}. Cambia el almacén de venta de la caja en Ajustes → Configuración Local o actívalos en el ERP.`);
               }
               throw error;
            }
         }
         const invalidQuantityItem = processedCart.find(item => !isValidCartQuantity(item.quantity));
         if (invalidQuantityItem) {
            alert(`La cantidad de "${invalidQuantityItem.name}" no es válida. Elimine la línea y agréguela nuevamente.`);
            return null;
         }
         const unclassifiedReturnItem = processedCart.find(item => Number(item.quantity) < 0 && item.isReturnLine !== true);
         if (unclassifiedReturnItem && !refundAuthorizedBy) {
            alert(`La línea negativa "${unclassifiedReturnItem.name}" no fue creada desde el modo Devolución. Corrija el ticket antes de cobrar.`);
            return null;
         }

         const activeOrderId = String(activeTable?.currentOrderId || activeParkedTicket?.id || '').trim();
         const liveActiveParkedTicket = parkedTicketsRef.current.find(ticket => (
            String(ticket.id) === activeOrderId
         ));
         const fractionPlan = liveActiveParkedTicket?.paymentFraction;
         const currentFractionPart = isPaymentFractionPlanCurrent(fractionPlan, cartTotal)
            ? fractionPlan?.parts.find(part => part.status === 'PENDING')
            : undefined;
         const pendingFractionParts = fractionPlan?.parts.filter(part => part.status === 'PENDING') || [];

         if (currentFractionPart && pendingFractionParts.length > 1) {
            cancelTicketAutoSync();
            const paidAt = new Date().toISOString();
            const nextPlan = {
               ...fractionPlan!,
               parts: fractionPlan!.parts.map(part => part.index === currentFractionPart.index ? {
                  ...part,
                  status: 'PAID' as const,
                  payments,
                  voluntaryTip: voluntaryTip || 0,
                  paidAt,
                  ...(paymentFractionPartProofRef.current || createPaymentFractionPartProof()),
                  effectPhase: 'PAID' as const,
                  paymentIDs: payments.map(payment => payment.id).filter(Boolean),
                  planFingerprint: paymentFractionPlanFingerprint(fractionPlan!),
               } : part)
            };
            const nextTickets = parkedTicketsRef.current.map(ticket => String(ticket.id) === activeOrderId ? {
               ...ticket,
               paymentFraction: nextPlan
            } : ticket);
            parkedTicketsRef.current = nextTickets;
            await Promise.resolve(onUpdateParkedTicketsRef.current(nextTickets));

            return {
               id: `fraction-${activeOrderId}-${currentFractionPart.index}-${Date.now()}`,
               documentType: 'TICKET',
               date: paidAt,
               items: [],
               total: currentFractionPart.amount,
               payments,
               userId: currentUser.id,
               userName: currentUser.name,
               terminalId: activeTerminalId,
               status: 'PENDING',
               customerId: effectiveSelectedCustomer?.id,
               customerName: effectiveSelectedCustomer?.name,
               observations: `Cuota ${currentFractionPart.index} de ${fractionPlan?.count}`
            };
         }

         if (currentFractionPart && pendingFractionParts.length === 1) {
            const priorParts = fractionPlan?.parts.filter(part => part.status === 'PAID') || [];
            payments = [
               ...priorParts.flatMap(part => part.payments || []),
               ...payments
            ];
            voluntaryTip = priorParts.reduce((sum, part) => sum + Number(part.voluntaryTip || 0), 0) + Number(voluntaryTip || 0);
         }

         const terminalId = activeTerminalId || 't1';
         const fiscalCompliance = getEffectiveFiscalComplianceConfig(config, activeTerminalConfig);
         const isFiscalModeDisabledForCheckout = fiscalCompliance.mode === 'NONE';
         const uberRecoveredOrder = isUberRecoveredReservation(activeRecoveredReservation) ? activeRecoveredReservation : null;
         const customerForCheckout = uberRecoveredOrder ? null : effectiveSelectedCustomer;
         const checkoutCustomerSnapshot = customerForCheckout
            ? buildTransactionCustomerSnapshot(customerForCheckout)
            : undefined;
         const couponAssignedTo = redeemedCoupon?.assignedTo?.trim();
         if (couponAssignedTo && couponAssignedTo !== customerForCheckout?.id) {
            alert('El cupón aplicado está asignado a un cliente específico. Seleccione ese cliente antes de finalizar la venta.');
            return null;
         }
         const couponSyncFields = redeemedCoupon
            ? {
               couponCode: redeemedCoupon.code,
               coupons: [{
                  id: redeemedCoupon.id,
                  code: redeemedCoupon.code,
                  campaignId: redeemedCoupon.campaignId
               }]
            }
            : {};
         const hasReturns = processedCart.some(i => i.quantity < 0);
         const hasSales = processedCart.some(i => i.quantity > 0);
         if (hasSales && !ensureSalesWithOpenZPermission()) return null;
         const productsById = new Map(products.map(product => [product.id, product] as const));
         const isRefundOnly = hasReturns && !hasSales;
         const refundSeriesId = resolveTerminalDocumentSeriesId(activeTerminalConfig, 'REFUND') || 'REFUND';
         const assignedSequenceId = resolveTerminalDocumentSeriesId(activeTerminalConfig, 'TICKET')!;
         const normalizedRefundItems = processedCart
            .filter(i => i.quantity < 0)
            .map(item => ({ ...item, quantity: Math.abs(item.quantity) }));
         const sellableConditions = new Map<string, 'SELLABLE' | 'DAMAGED'>();
         normalizedRefundItems.forEach(item => sellableConditions.set(item.cartId, 'SELLABLE'));

         // --- FISCAL COMPLIANCE CHECK (DGII RNC VALIDATION) ---
         const isCreditFiscalDocument = !isFiscalModeDisabledForCheckout && !isRefundOnly && fiscalStatus && (fiscalStatus.type === 'B01' || fiscalStatus.type === 'E31');
         if (isCreditFiscalDocument) {
            const buyerTaxDigits = String(customerForCheckout?.taxId || '').replace(/\D/g, '');
            const hasValidBuyerTaxId = buyerTaxDigits.length === 9 || buyerTaxDigits.length === 11;
            if (!customerForCheckout || !hasValidBuyerTaxId) {
               alert(
                  `⛔ COMPROBANTE BLOQUEADO\n\n` +
                  `Para emitir Crédito Fiscal (${fiscalStatus.type}) debe seleccionar un cliente con RNC/Cédula válido.\n\n` +
                  `Acción requerida: complete el RNC/Cédula del cliente o cambie el tipo de comprobante a Consumo (${fiscalStatus.type === 'E31' ? 'E32' : 'B02'}).`
               );
               return null;
            }

            if (customerForCheckout.fiscalStatus && customerForCheckout.fiscalStatus !== 'ACTIVO') {
               alert(
                  `⛔ COMPROBANTE BLOQUEADO\n\n` +
                  `El contribuyente ${customerForCheckout.name} tiene estatus: ${customerForCheckout.fiscalStatus || 'DESCONOCIDO'}.\n` +
                  `No se puede emitir Crédito Fiscal (${fiscalStatus.type}) según normas de la DGII.\n\n` +
                  `Acción requerida: Cambie el tipo de comprobante a Consumo (${fiscalStatus.type === 'E31' ? 'E32' : 'B02'}) o seleccione otro cliente.`
               );
               return null;
            }
         }

         const validation = validateTerminalSeries(activeTerminalConfig, isRefundOnly ? 'REFUND' : 'TICKET');
         if (!validation.isValid) {
            alert(validation.message);
            return null;
         }

         if (hasReturns && hasSales) {
            const refundValidation = validateTerminalSeries(activeTerminalConfig, 'REFUND');
            if (!refundValidation.isValid) {
               alert(refundValidation.message);
               return null;
            }
         }

         if(!retainedLegacyTxn)for (const item of processedCart) {
            const sourceProduct = productsById.get(item.id);
            if (!sourceProduct) {
               alert(`No se pudo validar el artículo ${item.name}. Refresque la lista e intente nuevamente.`);
               return null;
            }
            if (!canAddItemToCart(sourceProduct, 0)) {
               alert(`El artículo "${sourceProduct.name}" no tiene un almacén válido para esta terminal. Corrija la ficha del producto antes de continuar.`);
               return null;
            }
         }

         const reservationAdvance = activeRecoveredReservation && !uberRecoveredOrder
            ? activeV3Reservation ? activeRecoveredReservation.balancePaid : Math.min(activeRecoveredReservation.balancePaid || 0, cartTotal)
            : 0;
         const reservationAdvanceEntry: PaymentEntry = activeV3Reservation ? reservationAdvancePayment(activeV3Reservation.reservation)! : {
            id: `ADV-${Date.now()}`,
            method: 'ADVANCE',
            amount: reservationAdvance,
            timestamp: new Date()
         };
         const paymentsForTransaction = reservationAdvance > 0
            ? [...payments, reservationAdvanceEntry]
            : payments;
         const creditAmount = sumCreditPaymentsBase(paymentsForTransaction);
         const hasCreditOverrideApproval = paymentsForTransaction.some(
            (payment) => paymentEntryIsCxCCredit(payment) && payment.creditOverrideApproved
         );

         if (activeRecoveredReservation && hasReturns) {
            alert('La recuperación de reserva no admite líneas de devolución. Finalice la reserva y procese devoluciones por separado.');
            return null;
         }

         if (creditAmount > 0 && !retainedLegacyTxn) {
            const creditGate = evaluateCreditSupervisorGate(customerForCheckout, 0, creditAmount);
            if (creditGate?.reason === 'NO_CUSTOMER') {
               alert('No se puede guardar un ticket con pago pendiente a crédito sin un cliente asociado.');
               onOpenCustomers();
               return null;
            }

            if (creditGate && !hasCreditOverrideApproval) {
               if (creditGate.reason === 'NO_LIMIT') {
                  alert('El cliente no tiene un límite de crédito configurado. Solicite autorización para guardar este ticket.');
               } else {
                  alert(`El cliente excede su límite de crédito (${baseCurrency.symbol}${creditGate.limit.toFixed(2)}). No se guardó el ticket.`);
               }
               return null;
            }
         }

         const retainLegacyFiscalAttempt=Boolean(isRetailMode&&v3Operational&&Capacitor.isNativePlatform()
            &&!hasReturns&&!activeTable&&!activeOrderId&&!activeV3Reservation&&!activeRecoveredReservation&&!activeDirectV3TicketId
            &&!uberRecoveredOrder&&!dispatchCheckoutRef.current&&!trackingCheckoutRef.current&&!fiscalCheckoutRef.current
            &&['B01','B02'].includes(fiscalStatus.type)&&!processedCart.some(line=>line.trackingData?.length));

         const refundFiscalType = resolveCreditNoteFiscalCode(fiscalCompliance.mode);
         let reservedRefundNcf: string | undefined;
         let refundIssuance: Transaction['fiscalIssuance'];
         let finalIssuance: Transaction['fiscalIssuance'];
         if (hasReturns && !isFiscalModeDisabledForCheckout) {
            if (!await db.canRequestMoreNCF(refundFiscalType, terminalId, activeTerminalConfig)) {
               alert(`No hay comprobantes ${refundFiscalType} habilitados y disponibles para esta terminal.`);
               return null;
            }
            if (hasSales && !await db.canRequestMoreNCF(fiscalStatus.type, terminalId, activeTerminalConfig)) {
               alert('No hay comprobantes de venta disponibles para esta terminal.');
               return null;
            }
            const reservation=await db.reserveFiscalNumber(refundFiscalType,terminalId,1,activeTerminalConfig,undefined,undefined,true);
            reservedRefundNcf=reservation?.ncf; refundIssuance=reservation?.fiscalIssuance;
            if (!reservedRefundNcf) {
               alert(`No se pudo reservar el comprobante ${refundFiscalType}. La devolución fue bloqueada.`);
               return null;
            }
         }

         let finalNcf: string | undefined;
         let finalNcfType: FiscalDocumentCode | undefined;
         markInteractionStage(paymentTrace, 'SQL_START');

         if (
            !isOrderTakerMode
            && isFiscalModeDisabledForCheckout
            && isTerminalFiscalReceiptRequired(activeTerminalConfig)
         ) {
            alert(
               'CRÍTICO: La terminal está configurada para emitir comprobantes fiscales, pero el modo fiscal efectivo está deshabilitado.\n\n' +
               'La venta fue bloqueada para evitar una factura sin NCF. Sincronice la configuración o contacte a soporte.'
            );
            return null;
         }

         if(retainedLegacyTxn){
            finalNcf=retainedLegacyTxn.ncf;finalNcfType=retainedLegacyTxn.ncfType;finalIssuance=retainedLegacyTxn.fiscalIssuance;
         } else if (isFiscalModeDisabledForCheckout) {
            finalNcf = undefined;
            finalNcfType = undefined;
         } else if (isRefundOnly) {
            finalNcf = reservedRefundNcf; finalIssuance=refundIssuance;
            finalNcfType = refundFiscalType;
         } else {
            const reservation=fiscalCheckoutRef.current?.allocation?await fiscalWorkflowV2Client.allocationDraft(fiscalCheckoutRef.current):await db.reserveFiscalNumber(fiscalStatus.type,terminalId,1,activeTerminalConfig,undefined,undefined,true);
            finalNcf=reservation?.ncf; finalIssuance=reservation?.fiscalIssuance;

            if (!finalNcf) {
               alert(`CRÍTICO: No hay NCF de ${fiscalStatus.type === 'B01' || fiscalStatus.type === 'E31' ? 'Crédito Fiscal' : 'Consumo'} disponible para esta terminal. Verifique en ERP la asignación y la secuencia fiscal.`);
               return null;
            }

            finalNcfType = fiscalStatus.type;
         }

         const allocationType = fiscalCheckoutRef.current?.allocation?.ncfType;
         const interruptedOrdinaryCheckout = canReconcileOrdinaryOfflineFiscalSale() && (allocationType === 'E31' || allocationType === 'E32')
            && payments.length > 0 && (confirmLocalPayment || fiscalCheckoutRef.current?.localConfirmedPayments
               || payments.every(payment => payment.method === 'CASH' && !payment.gatewayProvider && !payment.paymentIntentId))
            ? fiscalCheckoutRef.current : null;
         try {
            // If it's a mixed transaction, use the split endpoint
            if (hasReturns && hasSales) {
               const rawSaleItems = processedCart.filter(i => i.quantity > 0);
               const returnItems = processedCart.filter(i => i.quantity < 0);

               // Calculate totals for each part
               let saleTotal = rawSaleItems.reduce((acc, i) => acc + (i.price * i.quantity), 0);
               let normalizedSplitRefundItems = returnItems.map(item => ({ ...item, quantity: Math.abs(item.quantity) }));
               let returnTotal = normalizedSplitRefundItems.reduce((acc, i) => acc + (i.price * i.quantity), 0);
               const v3FiscalOptions = { isTaxIncluded, terminalConfig: activeTerminalConfig,
                  taxExempt: isSelectedCustomerTaxExempt, allowedTaxIds: appliedServiceTaxPolicy.taxIds };
               const v3SaleFiscal = v3Operational ? calculateLineFiscalValuesForTransaction(rawSaleItems, config, v3FiscalOptions) : [];
               const v3RefundFiscal = v3Operational ? calculateLineFiscalValuesForTransaction(normalizedSplitRefundItems, config, v3FiscalOptions) : [];
               const sumFiscal = (rows: typeof v3SaleFiscal, key: 'netAmount' | 'taxAmount' | 'totalAmount') =>
                  Math.round(rows.reduce((sum, row) => sum + row[key], 0) * 100) / 100;
               if (v3Operational) {
                  saleTotal = sumFiscal(v3SaleFiscal, 'totalAmount') + cartTip;
                  returnTotal = sumFiscal(v3RefundFiscal, 'totalAmount');
                  normalizedSplitRefundItems = freezeAuthoritativeLineFiscalAmounts(normalizedSplitRefundItems, config, {
                     ...v3FiscalOptions, transactionNetAmount: sumFiscal(v3RefundFiscal, 'netAmount'),
                     transactionTaxAmount: sumFiscal(v3RefundFiscal, 'taxAmount'), transactionTotal: returnTotal,
                  });
               }
               const saleTaxBreakdown = calculateTaxBreakdownFromItems(rawSaleItems, config, {
                  isTaxIncluded,
                  terminalConfig: activeTerminalConfig,
                  taxExempt: isSelectedCustomerTaxExempt,
                  allowedTaxIds: appliedServiceTaxPolicy.taxIds,
               });
               const saleTaxAmount = v3Operational ? sumFiscal(v3SaleFiscal, 'taxAmount') : Math.round((
                  saleTaxBreakdown.reduce((sum, tax) => sum + Number(tax.amount || 0), 0)
                  + Number.EPSILON
               ) * 100) / 100;
               const saleNetAmount = v3Operational ? sumFiscal(v3SaleFiscal, 'netAmount') + cartTip : isTaxIncluded
                  ? Math.round(((saleTotal - saleTaxAmount) + Number.EPSILON) * 100) / 100
                  : saleTotal;
               const saleItems = freezeAuthoritativeLineFiscalAmounts(rawSaleItems, config, {
                  isTaxIncluded,
                  terminalConfig: activeTerminalConfig,
                  transactionNetAmount: saleNetAmount,
                  transactionTaxAmount: saleTaxAmount,
                  transactionTotal: saleTotal,
                  taxExempt: isSelectedCustomerTaxExempt,
                  allowedTaxIds: appliedServiceTaxPolicy.taxIds,
               });
               const salePayments = payments.filter(p => !['WALLET', 'ADVANCE'].includes(p.method));
               const salePayableTotal = saleTotal + (voluntaryTip || 0);
               const saleSettlement = buildTransactionSettlementFields(salePayments, salePayableTotal, baseCurrency.code);

               // Prepare wallet operations
               const walletDepositAmount = payments.filter(p => p.method === 'ADVANCE').reduce((acc, p) => acc + p.amount, 0);
               const walletPaymentAmount = payments.filter(p => p.method === 'WALLET').reduce((acc, p) => acc + p.amount, 0);
               const refundNcf = reservedRefundNcf;

               const splitPayload: Parameters<typeof transactionService.createSplitTransaction>[0] = {
                     saleTransaction: {
                        documentType: 'TICKET' as const,
                        seriesId: assignedSequenceId,
                        items: saleItems,
                        total: saleTotal,
                        restaurantOrderId: activeOrderId || undefined,
                        v3RestoredTicketId: activeDirectV3TicketId,
                        restaurantTableId: activeTable?.id === undefined ? undefined : String(activeTable.id),
                        ...(v3Operational ? { isTaxIncluded } : {}),
                        payments: salePayments,
                        ...getConsignmentTicketFields(saleItems),
                        consignmentSyncStatus: saleItems.some(item => item.consignmentId) ? 'PENDING' : undefined,
                        serviceChargeAmount: cartTip,
                        serviceType: effectiveOrderServiceType,
                        serviceTaxPolicySnapshot: appliedServiceTaxPolicy,
                        voluntaryTipAmount: voluntaryTip,
                        ...saleSettlement,
                        ...couponSyncFields,
                        userId: currentUser.id,
                        userName: currentUser.name,
                        terminalId: terminalId,
                        status: creditAmount > 0 ? 'PENDING' : 'COMPLETED',
                        customerId: customerForCheckout?.id,
                        customerName: customerForCheckout?.name,
                        ncf: finalNcf, fiscalIssuance:finalIssuance,
                        ncfType: finalNcfType,
                        legacyNcf: finalNcfType?.startsWith('E') ? undefined : finalNcf,
                        electronicNcf: finalNcfType?.startsWith('E') ? finalNcf : undefined,
                        fiscalMode: fiscalCompliance.mode,
                        fiscalProvider: finalNcfType?.startsWith('E') ? getDefaultFiscalProvider(config, activeTerminalConfig) : 'NONE',
                        taxAmount: saleTaxAmount,
                        netAmount: saleNetAmount,
                        taxBreakdown: saleTaxBreakdown,
                        pendingBalance: creditAmount || undefined,
                        dueDate: creditAmount > 0 ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() : undefined,
                        balanceDueAtSale: creditAmount > 0 ? creditAmount : undefined,
                        customerSnapshot: checkoutCustomerSnapshot,
                        walletPaymentAmount: walletPaymentAmount > 0 ? walletPaymentAmount : undefined
                     },
                     refundTransaction: {
                        documentType: 'REFUND' as const,
                        seriesId: refundSeriesId,
                        items: normalizedSplitRefundItems,
                        total: returnTotal,
                        ...(v3Operational ? { netAmount: sumFiscal(v3RefundFiscal, 'netAmount'),
                           taxAmount: sumFiscal(v3RefundFiscal, 'taxAmount'), isTaxIncluded } : {}),
                        userId: currentUser.id,
                        userName: currentUser.name,
                        terminalId: terminalId,
                        customerId: customerForCheckout?.id,
                        customerName: customerForCheckout?.name,
                        status: 'COMPLETED',
                        ...(v3Operational ? { customerSnapshot: checkoutCustomerSnapshot } : {}),
                        ncf: refundNcf, fiscalIssuance:refundIssuance,
                        ncfType: refundNcf ? refundFiscalType : undefined,
                        walletDepositAmount: walletDepositAmount > 0 ? walletDepositAmount : undefined,
                        walletPaymentAmount: walletPaymentAmount > 0 ? walletPaymentAmount : undefined,
                        serviceChargeAmount: v3Operational ? 0 : cartTip,
                        serviceType: effectiveOrderServiceType,
                        serviceTaxPolicySnapshot: appliedServiceTaxPolicy,
                        voluntaryTipAmount: voluntaryTip,
                        authorizedById: refundAuthorizedBy?.id,
                        authorizedByName: refundAuthorizedBy?.name
                     },
                     walletDeposit: customerForCheckout?.id && walletDepositAmount > 0 ? { customerId: customerForCheckout.id, amount: walletDepositAmount } : undefined,
                     walletPayment: customerForCheckout?.id && walletPaymentAmount > 0 ? { customerId: customerForCheckout.id, amount: walletPaymentAmount } : undefined
                  };

               if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
                  const durableSplitSaleCommit = isSyncFeatureEnabled('sqlite_outbox_v2') || Boolean(v3Operational);
                  const result = await withTimeout(
                     transactionService.createSplitTransaction(splitPayload, {
                        deferDurableSalePersistence: durableSplitSaleCommit,
                        deferV3RefundPersistence: Boolean(v3Operational),
                        v3FinancialContext: v3Operational ? { config,
                           warehouseId: defaultSalesWarehouseId!,
                           terminalName: activeTerminalConfig?.terminalName || terminalId } : undefined,
                     }),
                     25000,
                     'TIMEOUT_SPLIT_LOCAL'
                  );

                  if (result.sale) {
                     if (durableSplitSaleCommit) {
                        await Promise.resolve(onTransactionComplete(result.sale));
                        if (result.sale.consignmentId) {
                           result.sale = await syncConsignmentSettlement(result.sale);
                        }
                     } else {
                        result.sale = await syncConsignmentSettlement(result.sale);
                        await persistStandaloneSaleHistory({
                           ...result.sale,
                           syncStatus: 'PENDING'
                        });
                     }
                  }

                  if (result.refund && v3Operational) {
                     await Promise.resolve(onTransactionComplete(result.refund));
                  }
                  if (result.refund && !v3Operational) {
                     await persistStandaloneRefundTransaction(
                        {
                           ...result.refund,
                           items: normalizedSplitRefundItems,
                           total: returnTotal,
                           ncf: refundNcf, fiscalIssuance:refundIssuance,
                           ncfType: refundNcf ? refundFiscalType : undefined,
                           status: 'REFUNDED',
                           refundReason: 'Devolución en transacción mixta',
                           authorizedById: refundAuthorizedBy?.id,
                           authorizedByName: refundAuthorizedBy?.name,
                           syncStatus: 'PENDING'
                        },
                        {
                           warehouseId: defaultSalesWarehouseId || 'wh_central',
                           terminalId
                        }
                     );
                  }

                  if (result.sale) commitAppliedCoupon(result.sale);

                  recordCheckoutDiagnostic('CART_CLEAR_REQUEST', { items: cart, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, reason: 'POS_CLEAR_05' });
                  onUpdateCart([]);
                  resetCompletedSaleDiscount(setGlobalDiscount);
                  setRedeemedCoupon(null);
                  setCouponCode('');
                  onSelectCustomer(null);
                  setIsReturnMode(false);
                  setRefundAuthorizedBy(null);
                  return result.sale || result.refund || null;
               }

               const response = await dispatchLegacyLanMutation<any>({
                  url: await resolveValidatedOperationalApiUrl('/api/transactions/split'),
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(splitPayload),
                  timeoutMs: 25000,
                  operation: 'SPLIT_TRANSACTION',
                  validateResponse: (data) => {
                     validateLegacySuccessResponse(data);
                     if (!data.result || (!data.result.sale && !data.result.refund)) throw new Error('SPLIT_TRANSACTION_RESULT_REQUIRED');
                  },
               });

               const data = response.data;
               if (data.success) {
                  if (data.result?.sale) {
                     data.result.sale = await syncConsignmentSettlement(data.result.sale);
                     commitAppliedCoupon(data.result.sale);
                  }
                  recordCheckoutDiagnostic('CART_CLEAR_REQUEST', { items: cart, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, reason: 'POS_CLEAR_06' });
                  onUpdateCart([]);
                  resetCompletedSaleDiscount(setGlobalDiscount);
                  setRedeemedCoupon(null);
                  setCouponCode('');
                  onSelectCustomer(null);
                  setIsReturnMode(false);
                  setRefundAuthorizedBy(null);
                  await response.completeAfterDurableCommit(
                     `POSInterface:split:${data.result?.sale?.id || data.result?.refund?.id || response.correlationId}`,
                     () => persistLegacyLanMutationCompletion(
                        response.correlationId,
                        `POSInterface:split:${data.result?.sale?.id || data.result?.refund?.id || 'completed'}`,
                        response.response.status,
                     ),
                  );
                  return data.result.sale || data.result.refund;
               } else {
                  alert(`Error en transacción: ${data.message}`);
                  return null;
               }
            } else {
               // Standard single transaction logic
               const walletDepositAmount = payments.filter(p => p.method === 'ADVANCE').reduce((acc, p) => acc + p.amount, 0);
               const walletPaymentAmount = payments.filter(p => p.method === 'WALLET').reduce((acc, p) => acc + p.amount, 0);
               const refundDocumentTotal = normalizedRefundItems.reduce((acc, item) => acc + (item.price * item.quantity), 0);
               const rawDocumentItems = isRefundOnly ? normalizedRefundItems : processedCart;
               const saleOrderNumber = retainedLegacyTxn?.orderNumber || (!isRefundOnly
                  ? (readCartOrderNumber(processedCart) || reserveNextOrderNumber())
                  : undefined);
               const contextualDocumentItems = !isRefundOnly
                  ? applyOrderContextToItems(rawDocumentItems, saleOrderNumber)
                  : rawDocumentItems;
               const v3RefundFiscal = isRefundOnly && v3Operational
                  ? calculateLineFiscalValuesForTransaction(contextualDocumentItems, config, {
                     isTaxIncluded, terminalConfig: activeTerminalConfig, taxExempt: isSelectedCustomerTaxExempt,
                     allowedTaxIds: appliedServiceTaxPolicy.taxIds,
                  }) : [];
               const documentTotal = v3RefundFiscal.length
                  ? Math.round(v3RefundFiscal.reduce((sum, row) => sum + row.totalAmount, 0) * 100) / 100
                  : isRefundOnly ? refundDocumentTotal : cartTotal;
               const taxAmount = v3RefundFiscal.length
                  ? Math.round(v3RefundFiscal.reduce((sum, row) => sum + row.taxAmount, 0) * 100) / 100
                  : cartTax;
               const offlineTableInvoice=Boolean((fiscalCheckoutRef.current?.permit?.leaseId||fiscalCheckoutRef.current?.allocation)&&fiscalCheckoutRef.current.fiscalSaleContext);
               const offlineFiscalHeader=Boolean(fiscalCheckoutRef.current?.permit?.leaseId||fiscalCheckoutRef.current?.allocation);
               const netAmount = Math.round(((documentTotal - taxAmount - (offlineFiscalHeader?cartTip:0)) + Number.EPSILON) * 100) / 100;
               const documentItems = !isRefundOnly || v3Operational
                  ? freezeAuthoritativeLineFiscalAmounts(contextualDocumentItems, config, {
                     discountAmount: isRefundOnly ? 0 : discountAmount,
                     isTaxIncluded,
                     terminalConfig: activeTerminalConfig,
                     transactionNetAmount: netAmount,
                     transactionTaxAmount: taxAmount,
                     transactionTotal: documentTotal-(offlineFiscalHeader?cartTip:0),
                     taxExempt: isSelectedCustomerTaxExempt,
                     allowedTaxIds: appliedServiceTaxPolicy.taxIds,
                  })
                  : contextualDocumentItems;
               const documentConsignmentFields = getConsignmentTicketFields(documentItems);
               const payableTotal = documentTotal + (voluntaryTip || 0);
               const transactionSettlement = buildTransactionSettlementFields(paymentsForTransaction, payableTotal, baseCurrency.code);
               const salesCommission = !isRefundOnly
                  ? calculateSalesCommission(documentTotal, currentUser)
                  : {};

               const newDirectFiscalEnvironment = fiscalCheckoutRef.current?.allocation ? fiscalCheckoutRef.current.allocation.environment : fiscalCheckoutRef.current?.permit?.leaseId ? fiscalCheckoutRef.current.permit.environment : v3Operational && !hasReturns && !activeV3Reservation && !activeRecoveredReservation
                  && !activeDirectV3TicketId && ((!activeTable&&!activeOrderId)||offlineTableInvoice) && !uberRecoveredOrder
                  && ['E31', 'E32', 'E44', 'E45'].includes(finalNcfType || '')
                  ? explicitTerminalFiscalEnvironment(activeTerminal, terminalId, getDefaultFiscalProvider(config, activeTerminalConfig), fiscalCompliance.mode)
                  : undefined;
               const createOrdinaryDraft=()=>transactionService.createTransaction({
                  ...(newDirectFiscalEnvironment !== undefined ? { fiscalEnvironment: newDirectFiscalEnvironment } : {}),
                  ...(dispatchCheckoutRef.current?{id:dispatchCheckoutRef.current.transactionId,inventoryEffectsContract:'WAREHOUSE_RESERVATION_V1',companyDispatchSource:dispatchCheckoutRef.current.source.companyDispatchSource}:{}),
                  ...(trackingCheckoutRef.current?{id:trackingCheckoutRef.current.transactionId,trackingCheckoutId:trackingCheckoutRef.current.checkoutId,trackingEffectAt:trackingCheckoutRef.current.effectAt}:{}),
                  ...(fiscalCheckoutRef.current?{id:fiscalCheckoutRef.current.transactionId,fiscalWorkflowCheckoutId:fiscalCheckoutRef.current.checkoutId,...(fiscalCheckoutRef.current.permit?.leaseId?{fiscalOfflineLeaseId:fiscalCheckoutRef.current.permit.leaseId}:{}),...(fiscalCheckoutRef.current.allocation?{fiscalAllocationAuthorizationId:fiscalCheckoutRef.current.allocation.authorizationId}:{}),...(fiscalCheckoutRef.current.fiscalSaleContext?{fiscalSaleContext:fiscalCheckoutRef.current.fiscalSaleContext}:{})}:{}),
                  ...(activeV3Reservation ? {id:reservationInvoiceId(activeV3Reservation.reservation.id),v3ReservationClaimId:activeV3Reservation.claimId} : {}),
                  documentType: hasReturns ? 'REFUND' : 'TICKET',
                  seriesId: hasReturns
                     ? (activeTerminalConfig?.documentAssignments?.['REFUND'] || 'REFUND-GENERIC')
                     : assignedSequenceId,
                  date:activeV3Reservation?.invoiceDate || fiscalCheckoutRef.current?.offlineSaleDate || new Date().toISOString(),
                  items: documentItems,
                  total: documentTotal,
                  ...(v3Operational&&!hasReturns&&baseCurrency.code==='DOP'?{currency:'DOP'}:{}),
                  ...(documentItems.some(line => line.tariffConversion) ? { exchangeRate: 1 } : {}),
                  payments: paymentsForTransaction,
                  ...documentConsignmentFields,
                  consignmentSyncStatus: documentConsignmentFields.consignmentId ? 'PENDING' : undefined,
                  ...transactionSettlement,
                  userId: currentUser.id,
                  userName: currentUser.name,
                  ...salesCommission,
                  terminalId: terminalId,
                  status: !isRefundOnly && creditAmount > 0 ? 'PENDING' : 'COMPLETED',
                  customerId: customerForCheckout?.id,
                  customerName: customerForCheckout?.name || activeRecoveredReservation?.customerName,
                  orderNumber: saleOrderNumber,
                  tableDisplayLabel: activeTableContext.compactLabel || undefined,
                  tableRoomLabel: activeTableContext.roomLabel || undefined,
                  restaurantOrderId: activeOrderId || undefined,
                  v3RestoredTicketId: activeDirectV3TicketId,
                  restaurantTableId: activeTable?.id !== undefined ? String(activeTable.id) : undefined,
                  restaurantSettlementStatus: activeOrderId ? 'PENDING' : undefined,
                  pendingBalance: creditAmount > 0 ? creditAmount : undefined,
                  dueDate: creditAmount > 0 ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() : undefined, // Default 30 days
                  ncf: finalNcf, fiscalIssuance:finalIssuance,
                  ncfType: finalNcfType,
                  legacyNcf: finalNcfType?.startsWith('E') ? undefined : finalNcf,
                  electronicNcf: finalNcfType?.startsWith('E') ? finalNcf : undefined,
                  fiscalMode: fiscalCompliance.mode,
                  fiscalProvider: finalNcfType?.startsWith('E') ? getDefaultFiscalProvider(config, activeTerminalConfig) : 'NONE',
                  taxAmount: taxAmount,
                  netAmount: netAmount,
                  taxBreakdown: isRefundOnly ? undefined : taxBreakdown,
                  discountAmount: discountAmount,
                  discountType: globalDiscount.type,
                  discountValue: globalDiscount.value,
                  ...(isRefundOnly ? {} : couponSyncFields),
                  customerSnapshot: activeV3Reservation?.pricing.customerSnapshot || checkoutCustomerSnapshot || (activeRecoveredReservation ? {
                     name: activeRecoveredReservation.customerName
                  } : undefined),
                  isTaxIncluded: isTaxIncluded,
                  authorizedById: hasReturns ? refundAuthorizedBy?.id : undefined,
                  authorizedByName: hasReturns ? refundAuthorizedBy?.name : undefined,
                  reservationId: uberRecoveredOrder?.sourceOrderId || activeRecoveredReservation?.id,
                  reservationCode: uberRecoveredOrder?.code || activeRecoveredReservation?.code,
                  priorAdvancePaid: reservationAdvance > 0 ? reservationAdvance : undefined,
                  balanceDueAtSale: creditAmount > 0
                     ? creditAmount
                     : activeRecoveredReservation ? reservationBalanceDue : undefined,
                  walletDepositAmount: walletDepositAmount > 0 ? walletDepositAmount : undefined,
                  walletPaymentAmount: walletPaymentAmount > 0 ? walletPaymentAmount : undefined,
                  serviceChargeAmount: isRefundOnly && v3Operational ? 0 : cartTip,
                  serviceType: effectiveOrderServiceType,
                  serviceTaxPolicySnapshot: appliedServiceTaxPolicy,
                  voluntaryTipAmount: voluntaryTip,
                  marketplaceSourceChannel: uberRecoveredOrder ? 'UBER_EATS' : undefined,
                  marketplaceSourceOrderId: uberRecoveredOrder?.sourceOrderId,
                  marketplaceSourceStoreId: uberRecoveredOrder?.sourceStoreId,
                  marketplaceTenantId: uberRecoveredOrder?.tenantId,
                  marketplaceCompanyId: uberRecoveredOrder?.companyId,
                  marketplaceStoreId: uberRecoveredOrder?.storeId,
                  skipErpSaleSync: Boolean(uberRecoveredOrder),
                  erpConfirmationStatus: uberRecoveredOrder ? 'PENDING' : undefined,
                  observations: uberRecoveredOrder
                     ? `Uber Eats ${uberRecoveredOrder.code} / ${uberRecoveredOrder.sourceOrderId}`
                     : undefined
               }, { deferDurablePersistence: !isRefundOnly || Boolean(v3Operational), deferLegacySaleNumbering:retainLegacyFiscalAttempt });
               const txn = retainedLegacyTxn || await withTimeout(retainLegacyFiscalAttempt
                  ?legacyFiscalAttemptRef.current.create(legacyAttemptIdentity,createOrdinaryDraft):createOrdinaryDraft(),25000,'TIMEOUT_CREATE_TRANSACTION').catch(async (error: any) => {
                  if(retainLegacyFiscalAttempt)throw error;

                  if (!/TIMEOUT_CREATE_TRANSACTION/.test(String(error?.message || error))) throw error;
                  if (interruptedOrdinaryCheckout) throw Error('La venta no se registró a tiempo. Revisa el intento pendiente en Ajustes → Sistema y Auditoría → Diagnóstico fiscal y reintenta.');
                  // The native commit may have finished after the watchdog fired: the durable
                  // transaction is the truth. Otherwise the uncertain attempt is released so the
                  // cashier can retry instead of being locked out by its own previous click.
                  const pendingId = fiscalCheckoutRef.current?.transactionId || trackingCheckoutRef.current?.transactionId || null;
                  if (pendingId) {
                     const committed = await db.getDocument('transactions', pendingId).catch(() => null)
                        || await db.getDocument('transactionHistory', pendingId).catch(() => null);
                     if (committed) return committed as any;
                  }
                  const released = await fiscalWorkflowV2Client.cancelUnreconcilableAttempt({ tags: [...new Set(cart.map(line => (line as any).fiscalCheckoutOperationId).filter(Boolean))] as string[] }).catch(() => null);
                  throw Error(released?.cancelled
                     ? 'La venta no se registró a tiempo. Se liberó el intento anterior; puedes reintentar el cobro.'
                     : 'La venta no se registró a tiempo. Revisa el intento pendiente en Ajustes → Sistema y Auditoría → Diagnóstico fiscal y reintenta.');
               });

               // Ensure seriesId is preserved (Backend might not return it in the root object)
               const finalTxn = {
                  ...txn,
                  ...(dispatchCheckoutRef.current?{...dispatchCheckoutRef.current.source,id:txn.id,payments:txn.payments}:{}),
                  seriesId: txn.seriesId || (isRefundOnly ? refundSeriesId : assignedSequenceId)
               };
               const durableSaleCommit = !isRefundOnly && (Boolean(dispatchCheckoutRef.current)||isSyncFeatureEnabled('sqlite_outbox_v2')||processedCart.some(line=>line.trackingData?.length));
               let settledFinalTxn = durableSaleCommit
                  ? finalTxn
                  : await syncConsignmentSettlement(finalTxn);

               if (isRefundOnly) {
                  await persistStandaloneRefundTransaction(
                     {
                        ...settledFinalTxn,
                        ...(v3Operational ? {} : { items: normalizedRefundItems, total: refundDocumentTotal }),
                        status: 'REFUNDED',
                        ncf: finalNcf, fiscalIssuance:finalIssuance,
                        ncfType: finalNcfType,
                        refundReason: 'Devolución POS',
                        authorizedById: refundAuthorizedBy?.id,
                        authorizedByName: refundAuthorizedBy?.name,
                        syncStatus: 'PENDING'
                     },
                     {
                        warehouseId: defaultSalesWarehouseId || 'wh_central',
                        terminalId,
                        conditions: sellableConditions
                     }
                  );
               } else {
                  if (confirmLocalPayment) {
                     if (!interruptedOrdinaryCheckout || !await confirmLocalPayment(settledFinalTxn)) return null;
                     const confirmedDate = interruptedOrdinaryCheckout.offlineSaleDate;
                     if (!confirmedDate) throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
                     settledFinalTxn.date = txn.date = confirmedDate;
                  }
                  if(retainLegacyFiscalAttempt)legacyFiscalAttemptRef.current.retain(legacyAttemptIdentity,settledFinalTxn);
                  await Promise.resolve(onTransactionComplete(settledFinalTxn));
                  if(dispatchCheckoutRef.current){const captured=(await db.getDocument('transactions',settledFinalTxn.id)||await db.getDocument('transactionHistory',settledFinalTxn.id)) as Transaction|null;if(!captured?.companyDispatchSource?.sequence)throw Error('DISPATCH_NATIVE_CAPTURE_REQUIRED');settledFinalTxn=captured as Transaction;setDispatchLocalRefresh(value=>value+1);dispatchCheckoutRef.current=null;}
                  if (durableSaleCommit && settledFinalTxn.consignmentId) {
                     settledFinalTxn = await syncConsignmentSettlement(settledFinalTxn);
                  }
                  commitAppliedCoupon(settledFinalTxn);
               }

               if (activeRecoveredReservation && !uberRecoveredOrder && !activeV3Reservation) {
                  const warehouseId = activeRecoveredReservation.warehouseId || defaultSalesWarehouseId || 'wh_central';
                  await withTimeout(
                     transferStockToCommitted(activeRecoveredReservation.items || [], warehouseId, products, 'RELEASE'),
                     10000,
                     'TIMEOUT_RELEASE_COMMITTED'
                  );
                  await withTimeout(db.saveDocument('reservations', {
                     ...activeRecoveredReservation,
                     status: 'INVOICED',
                     invoicedAt: new Date().toISOString(),
                     invoicedTransactionId: txn.id,
                     updatedAt: new Date().toISOString()
                  }), 6000, 'TIMEOUT_SAVE_RESERVATION_INVOICE');
                  await withTimeout(reloadReservations(), 6000, 'TIMEOUT_RELOAD_RESERVATIONS');
               }

               if (uberRecoveredOrder?.sourceOrderId) {
                  await confirmExistingUberTransaction(uberRecoveredOrder.sourceOrderId, finalTxn);
                  await loadUberPendingOrders();
               }

               // --- CRITICAL: Ticket Closing Logic ---
               if (activeTable) {
                  if (activeOrderId) {
                     rememberClosedRestaurantOrder({
                        orderId: activeOrderId,
                        tableId: String(activeTable.id),
                        transactionId: settledFinalTxn.id,
                     });
                  }
                  try {
                     const closedOrderId = String(activeTable.currentOrderId || '').trim();
                     const activeTableId = String(activeTable.id ?? '').trim();
                     const activeBarTabId = String((activeTable as any).activeBarTabId || (activeTable as any).barTabId || '').trim();
                     [closedOrderId, activeBarTabId].filter(Boolean).forEach(id => closedTableOrderIdsRef.current.add(id));
                     if (ticketAutoSyncTimeoutRef.current) {
                        window.clearTimeout(ticketAutoSyncTimeoutRef.current);
                        ticketAutoSyncTimeoutRef.current = null;
                     }
                     ticketAutoSyncFlushRef.current = null;
                     const remaining = parkedTicketsRef.current.filter(p => {
                        const ticketId = String(p.id || '').trim();
                        const ticketBarTabId = String((p as any).barTabId || '').trim();
                        const isClosedOrder = closedOrderId && ticketId === closedOrderId;
                        const isClosedBarTab = activeBarTabId && (ticketId === activeBarTabId || ticketBarTabId === activeBarTabId);
                        return !isClosedOrder && !isClosedBarTab;
                     });
                     parkedTicketsRef.current = remaining;
                     await Promise.resolve(onUpdateParkedTicketsRef.current(remaining));

                     const hasOtherTableAccounts = remaining.some(ticket => (
                        parkedTicketBelongsToTable(ticket, activeTableId)
                     ));
                     await Promise.resolve(onTableOrderClosedRef.current?.(activeTable, activeTable.currentOrderId, remaining));
                     if (!hasOtherTableAccounts) {
                        const releaseEndpoint = await resolveValidatedOperationalApiUrl('/api/mesas/liberar');
                        // 1. Free table in the main API so status/currentOrderId are reset.
                        const releaseRes = await dispatchLegacyLanMutation<any>({
                              url: releaseEndpoint,
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ tableId: activeTable.id, expectedOrderId: closedOrderId }),
                              timeoutMs: 4000,
                              operation: 'POS_TABLE_RELEASE',
                              validateResponse: validateLegacySuccessResponse,
                           });
                        if (!releaseRes.response.ok) {
                           throw new Error(`HTTP ${releaseRes.response.status}`);
                        }
                        const releaseData = releaseRes.data;
                        if (releaseData && releaseData.success === false) {
                           throw new Error(releaseData.message || 'No se pudo liberar la mesa');
                        }
                        await releaseRes.completeAfterDurableCommit(`POSInterface:release:${activeTable.id}`, () =>
                           persistLegacyLanMutationCompletion(releaseRes.correlationId, `POSInterface:release:${activeTable.id}`, releaseRes.response.status)
                        );
                     }
                     if (activeOrderId) {
                        const confirmedSettlement: Transaction = {
                           ...settledFinalTxn,
                           restaurantSettlementStatus: 'CONFIRMED',
                           restaurantSettlementError: undefined,
                           restaurantSettledAt: new Date().toISOString(),
                        };
                        await db.saveDocument('transactions', confirmedSettlement).catch(() => undefined);
                        await db.saveDocument('transactionHistory', {
                           ...confirmedSettlement,
                           syncStatus: confirmedSettlement.syncStatus || 'PENDING',
                        } as any).catch(() => undefined);
                        settledFinalTxn = confirmedSettlement;
                     }
                  } catch (e) {
                     console.error("Failed to free table:", e);
                     if (activeOrderId) {
                        const pendingSettlement: Transaction = {
                           ...settledFinalTxn,
                           restaurantSettlementStatus: 'PENDING',
                           restaurantSettlementError: e instanceof Error ? e.message : String(e),
                        };
                        await db.saveDocument('transactions', pendingSettlement).catch(() => undefined);
                        await db.saveDocument('transactionHistory', {
                           ...pendingSettlement,
                           syncStatus: pendingSettlement.syncStatus || 'PENDING',
                        } as any).catch(() => undefined);
                        settledFinalTxn = pendingSettlement;
                     }
                  }
                  // 3. Clear Active Table in UI
                  if (onClearActiveTable) onClearActiveTable();
               } else {
                  // If not a table (e.g. Counter Sale), check if it was a parked ticket we just recovered
                  // Heuristic: If we have a selected customer or just checking if the current cart matches a parked ID?
                  // For now, mostly relevant for Tables.
               }

               if(fiscalCheckoutRef.current){
                  await fiscalWorkflowV2Client.acknowledge(fiscalCheckoutRef.current);trackingCheckoutRef.current=null;fiscalCheckoutRef.current=null;fiscalCheckoutOperationRef.current=null;offlineTableFiscalContextRef.current=undefined;offlineTablePaymentFenceRef.current=false;
                  void fiscalWorkflowV2Client.prefetch().catch(()=>undefined);
               }
               legacyFiscalAttemptRef.current.complete(legacyAttemptIdentity);
               recordCheckoutDiagnostic('CART_CLEAR_REQUEST', { items: cart, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, reason: 'POS_CLEAR_07' });
               trackingCheckoutRef.current=null;
               onUpdateCart([]);
               resetCompletedSaleDiscount(setGlobalDiscount);
               setRedeemedCoupon(null);
               setCouponCode('');
               onSelectCustomer(null);
               setIsReturnMode(false);
               setRefundAuthorizedBy(null);
               setActiveRecoveredReservation(null);
      setActiveV3Reservation(null);
               setOrderServiceType('DINE_IN');
               // Keep the payment modal mounted so it can show the completed-sale
               // actions. Returning to TABLE_MAP here unmounted it before
               // PaymentModal could render Ticket / Email / Nueva Venta.
               if (activeTable && onOpenTableMap) {
                  setReturnToTableMapAfterPayment(true);
               }
               return activeV3Reservation ? settledFinalTxn : txn;
            }
         } catch (error: any) {
            console.error('Split Transaction Error:', error);
            if (interruptedOrdinaryCheckout && matchesLiveOrdinaryFiscalAttempt(interruptedOrdinaryCheckout)) {
               const receipt = await (async () => {
                  const ui = fiscalRetirementUIRef.current;
                  const scope = readFiscalWorkflowLocalScope(ui.terminalConfig, ui.terminalId);
                  return recoverCommittedOrdinaryFiscalAttempt({
                     checkout: interruptedOrdinaryCheckout, scope, cartIdentity: ui.currentFiscalCheckoutCartIdentity(),
                  }, payments.map(payment => payment.id), fiscalWorkflowV2Client.localCheckoutForReceipt,
                  async id => await db.getDocument('transactionHistory', id) as Transaction | null);
               })().catch(() => null);
               if (receipt && matchesLiveOrdinaryFiscalAttempt(interruptedOrdinaryCheckout)) {
                  onRecoveredFiscalTransaction?.(receipt.transaction);
                  try {
                     await fiscalWorkflowV2Client.acknowledge(receipt.checkout);
                  } catch (ackError) {
                     console.warn('[PAYMENT] La venta está registrada y su confirmación local sigue pendiente.', ackError);
                     if (matchesLiveOrdinaryFiscalAttempt(interruptedOrdinaryCheckout)) {
                        setErrorToast('Venta registrada. Reabre el mismo ticket para completar la confirmación local sin volver a cobrar.');
                     }
                     void backgroundSyncManager.triggerSync().catch(console.error);
                     return receipt.transaction;
                  }
                  if (matchesLiveOrdinaryFiscalAttempt(interruptedOrdinaryCheckout)) {
                     fiscalCheckoutRef.current = null;
                     fiscalCheckoutOperationRef.current = null;
                     offlineTableFiscalContextRef.current = undefined;
                     offlineTablePaymentFenceRef.current = false;
                     void fiscalWorkflowV2Client.prefetch().catch(() => undefined);
                     clearCompletedReservationCart();
                  }
                  void backgroundSyncManager.triggerSync().catch(console.error);
                  return receipt.transaction;
               }
            }
            alert(`No se pudo registrar la venta: ${error.message}`);
            return null;
         }
      } catch (error: any) {
         console.error('Payment confirm error:', error);
         // El código fiscal se queda en el trace; en pantalla va la causa y el siguiente paso.
         alert(`Error al finalizar venta: ${describeFiscalCheckoutFailure(error?.message) || error?.message || 'Error desconocido'}`);
         return null;
      } finally {
         if (paymentTrace?.stages.SQL_START !== undefined && paymentTrace.stages.SQL_END === undefined) {
            markInteractionStage(paymentTrace, 'SQL_END');
         }
         paymentFinalizationInFlightRef.current = false;
         paymentFinalizationStartedAtRef.current = 0;
      }
   };

   const handleSplitConfirm = (remainingItems: CartItem[], newTicketItems: CartItem[], extraNewTickets: CartItem[][] = [], splitCount = 2) => {
      onUpdateCart(remainingItems);

      const baseName = activeTable?.name || activeTable?.nombre || 'Mesa';
      const now = Date.now();
      const splitGroups = [newTicketItems, ...extraNewTickets].filter(items => items.length > 0);
      const customerSnapshot = selectedCustomer ? {
         name: selectedCustomer.name,
         taxId: selectedCustomer.taxId,
         address: selectedCustomer.address,
         phone: selectedCustomer.phone,
         email: selectedCustomer.email,
         isTaxExempt: selectedCustomer.isTaxExempt
      } : undefined;
      const originalOrderId = activeTable?.currentOrderId;
      const existingOriginal = originalOrderId
         ? parkedTicketsRef.current.find(ticket => ticket.id === originalOrderId)
         : undefined;
      const splitTableId = existingOriginal?.primaryTableId || existingOriginal?.tableId || activeTable?.id || 'manual';
      const splitPrimaryTableId = existingOriginal?.primaryTableId;
      const splitJoinedTableIds = existingOriginal?.joinedTableIds;
      const splitBarTabId = existingOriginal?.barTabId || activeBarTabId || undefined;
      const splitBarTabName = existingOriginal?.barTabName || activeBarTabName || undefined;
      const remainingTotal = remainingItems.reduce((acc, item) => acc + (Number(item.price || 0) * Number(item.quantity || 0)), 0);
      const remainingTicket: ParkedTicket | null = originalOrderId && remainingItems.length > 0 ? {
         ...(existingOriginal || {}),
         id: originalOrderId,
         name: existingOriginal?.name || `${baseName} - Cuenta 1/${splitCount}`,
         alias: existingOriginal?.alias,
         tableId: splitTableId,
         primaryTableId: splitPrimaryTableId,
         joinedTableIds: splitJoinedTableIds,
         items: remainingItems,
         total: remainingTotal,
         customerId: selectedCustomer?.id || existingOriginal?.customerId,
         customerName: selectedCustomer?.name || existingOriginal?.customerName,
         customerSnapshot: customerSnapshot || existingOriginal?.customerSnapshot,
         timestamp: existingOriginal?.timestamp || new Date().toISOString(),
         orderNumber: readCartOrderNumber(remainingItems) || existingOriginal?.orderNumber,
         tableDisplayLabel: activeTableContext.compactLabel || existingOriginal?.tableDisplayLabel,
         tableRoomLabel: activeTableContext.roomLabel || existingOriginal?.tableRoomLabel,
         barTabId: splitBarTabId,
         barTabName: splitBarTabName,
         serviceType: existingOriginal?.serviceType || effectiveOrderServiceType,
      } : null;
      const newTickets: ParkedTicket[] = splitGroups.map((items, index) => ({
         id: `split-${now}-${index + 2}`,
         tableId: splitTableId,
         tableSellerId: existingOriginal?.tableSellerId,
         primaryTableId: splitPrimaryTableId,
         joinedTableIds: splitJoinedTableIds,
         name: `${baseName} - Cuenta ${index + 2}/${splitCount}`,
         alias: `${baseName} - Cuenta ${index + 2}/${splitCount}`,
         items,
         total: items.reduce((acc, item) => acc + (Number(item.price || 0) * Number(item.quantity || 0)), 0),
         customerId: selectedCustomer?.id,
         customerName: selectedCustomer?.name,
         customerSnapshot,
         tableDisplayLabel: activeTableContext.compactLabel || undefined,
         tableRoomLabel: activeTableContext.roomLabel || undefined,
         barTabId: splitBarTabId,
         barTabName: splitBarTabName,
         serviceType: effectiveOrderServiceType,
         timestamp: new Date().toISOString()
      }));

      const nextTickets = [
         ...parkedTicketsRef.current.filter(ticket => ticket.id !== originalOrderId),
         ...(remainingTicket ? [remainingTicket] : []),
         ...newTickets
      ];
      parkedTicketsRef.current = nextTickets;
      onUpdateParkedTicketsRef.current(nextTickets);
      if (activeTable && remainingTicket) {
         void Promise.resolve(onTableOrderSaved?.(activeTable, remainingTicket));
      }
      setShowSplitModal(false);
      setSuccessToast(`Cuenta dividida en ${splitCount}: cuentas guardadas en Tickets en Espera`);
   };

   const checkoutProgressRef=useRef<InteractionProgressHandle|null>(null);
   const checkoutAdmissionRef=useRef<{cancelled:boolean;locked:boolean;assertCurrent:()=>void}|null>(null);
   const checkoutAdmissionContextRef=useRef<any>(null);
   checkoutAdmissionContextRef.current={cart,customerId:effectiveSelectedCustomer?.id||null,fiscalType:requiredSaleFiscalType,
      tableId:activeTable?.id,accountId:activeTable?.currentOrderId,terminalId,user:currentUser,canCheckout,canSellWithOpenZ,
      activePaymentFraction,isCurrentPaymentFraction,refundAuthorizedBy,sessionStartedAt:terminalTransactions[0]?.date||null,mode:fiscalCompliance.mode,v3:Boolean(v3Operational),terminal:activeTerminalConfig};
   const readCheckoutAdmissionIdentity=()=>{
      const {terminal,...context}=checkoutAdmissionContextRef.current;
      return JSON.stringify({...context,sessionPolicy:{forceZChange:Boolean(terminal?.workflow?.session?.forceZChange),businessStartHour:terminal?.workflow?.session?.businessStartHour||0},scope:context.v3&&context.mode==='ECF'?readFiscalWorkflowLocalScope(terminal,context.terminalId):null});
   };
   useEffect(()=>()=>{if(checkoutAdmissionRef.current&&!checkoutAdmissionRef.current.locked)checkoutAdmissionRef.current.cancelled=true;},[]);

   const proceedToCheckout = (trace: PosInteractionTrace,validateFiscal=false) => {
      if(checkoutAdmissionRef.current)return Promise.resolve();
      let identity:string;try{identity=readCheckoutAdmissionIdentity();}catch(error){setErrorToast(error instanceof Error?error.message:String(error));return Promise.resolve();}
      const originalCheckout=fiscalCheckoutRef.current?.checkoutId;
      const admission={cancelled:false,locked:false,assertCurrent:()=>{
         if(admission.cancelled||readCheckoutAdmissionIdentity()!==identity||!admission.locked&&fiscalCheckoutRef.current?.checkoutId!==originalCheckout)throw Error('CHECKOUT_ADMISSION_CONTEXT_CHANGED');
      }};
      checkoutAdmissionRef.current=admission;
      checkoutProgressRef.current?.show('Preparando cobro…',()=>{if(!admission.locked)admission.cancelled=true;});
      return observeDestinationAttempt(trace, async () => {
      try{
      await yieldInteractionPaint();admission.assertCurrent();
      if(!await canProceedWithOperationalSession())return;admission.assertCurrent();
      try {
         const completed = await completedReservationForReceipt();admission.assertCurrent();
         if (completed) {
            setReturnToTableMapAfterPayment(false);
            expectInteractionDestination(trace, 'PAYMENT_MODAL');
            paymentModalTraceRef.current = trace;
            setShowPaymentModal(true);
            markInteractionStateUpdate(trace, 2);
            markInteractionStage(trace, 'HANDLER_END');
            return;
         }
      } catch (error: any) { setErrorToast(describeV3Error(error)); return; }
      try {
         const recovered=await completeCommittedFiscalReceipt([],()=>{admission.assertCurrent();admission.locked=true;checkoutProgressRef.current?.lock();});
         if(recovered){
            setReceiptOnlyInitialTransaction(recovered);setReturnToTableMapAfterPayment(false);
            expectInteractionDestination(trace,'PAYMENT_MODAL');paymentModalTraceRef.current=trace;setShowPaymentModal(true);
            markInteractionStateUpdate(trace,2);markInteractionStage(trace,'HANDLER_END');return;
         }
      }catch(error:any){setErrorToast(describeV3Error(error));return;}
      admission.assertCurrent();
      if(validateFiscal&&!isOrderTakerMode){const validation=validateTerminalDocument(config,terminalId,'TICKET');if(!validation.isValid){alert(validation.error);return;}}
      if (hasV3ReservationCart && !activeV3Reservation) { setErrorToast('La referencia de la reserva aún no está validada.'); return; }
      // La autoridad fiscal y la validación V3 se confirman antes de EMITIR, no antes de mostrar la
      // pantalla de cobro: el cajero la ve al instante y, si algo falla, el aviso aparece sin haber
      // cobrado nada. El finalizar vuelve a validar ambas antes de emitir cualquier comprobante.
      const fiscalConfirmation = (async () => {
         await assertNewCheckoutFiscalAuthority(admission.assertCurrent);
         admission.assertCurrent();
         if (!v3Operational) return;
         if (processedCart.some(line=>line.articleFormat)) {
            if(dispatchProjection?.mode==='WAREHOUSE_DISPATCH'||await dbAdapter.readDispatchActivePoolState?.()==='WAREHOUSE_DISPATCH')return; // issued quota preparation is rechecked before effects
            if (!formatRuntime) throw Error('FISCAL_WORKFLOW_FORMAT_NOT_READY');
            await formatRuntime.prepareIssuance(requiredSaleFiscalType);
            return;
         }
         await v3Operational.validate(cart, { ticketId: activeTable?.currentOrderId || activeDirectV3TicketId, claimId: activeDirectV3TicketId, reservationId:activeV3Reservation?.reservation.id,reservationClaimId:activeV3Reservation?.claimId, tableId: activeTable?.id === undefined ? undefined : String(activeTable.id) });
         admission.assertCurrent();
      })();
      void fiscalConfirmation.catch(async (error:any) => {
         if (/CHECKOUT_ADMISSION_CONTEXT_CHANGED/.test(String(error?.message || ''))) return;
         try {
            admission.assertCurrent();
            const recovered=await completeCommittedFiscalReceipt([],()=>{admission.assertCurrent();admission.locked=true;checkoutProgressRef.current?.lock();});
            if(recovered){setReceiptOnlyInitialTransaction(recovered);setReturnToTableMapAfterPayment(false);expectInteractionDestination(trace,'PAYMENT_MODAL');paymentModalTraceRef.current=trace;setShowPaymentModal(true);markInteractionStateUpdate(trace,2);markInteractionStage(trace,'HANDLER_END');return;}
         } catch { /* el error original es el que se muestra */ }
         setErrorToast(describeV3Error(error));
      });
      if (isOrderTakerMode) {
         admission.assertCurrent();admission.locked=true;checkoutProgressRef.current?.lock();
         try {
            await handleSendAndExit();
         } catch (error) {
            console.error('[ORDER_TAKER_SAVE_FAILED]', error);
            setErrorToast('No se pudo guardar el pedido en la terminal principal. La mesa permanece abierta.');
            window.setTimeout(() => setErrorToast(null), 3500);
         }
         return;
      }
      const invalidQuantityItem = cart.find(item => !isValidCartQuantity(item.quantity));
      if (invalidQuantityItem) {
         alert(`La cantidad de "${invalidQuantityItem.name}" no es válida. Elimine la línea y agréguela nuevamente.`);
         return;
      }
      const unclassifiedReturnItem = cart.find(item => Number(item.quantity) < 0 && item.isReturnLine !== true);
      if (unclassifiedReturnItem && !refundAuthorizedBy) {
         alert(`La línea negativa "${unclassifiedReturnItem.name}" no fue creada desde el modo Devolución. Corrija el ticket antes de cobrar.`);
         return;
      }
      const hasSaleLines = cart.some(item => Number(item.quantity || 0) > 0);
      if (hasSaleLines && !ensureSalesWithOpenZPermission()) return;
      if (activePaymentFraction && !isCurrentPaymentFraction) {
         alert('El total de la cuenta cambió después de fraccionarla. Vuelva a usar Fraccionar antes de cobrar.');
         return;
      }
      if (!canCheckout) {
         const authorized = await requestApproval({
            permission: 'POS_CHECKOUT',
            actionDescription: 'Autorizar Cobro / Finalizar Venta',
            context: { originalValue: amountDueNow }
         });
         admission.assertCurrent();
         if (!authorized) {
            setErrorToast('Tu rol no permite cobrar. Solicita intervención de supervisor.');
            window.setTimeout(() => setErrorToast(null), 3500);
            return;
         }
      }

      const threshold = activeTerminalConfig?.operational?.fiscalThreshold || 0;
      if (!isFiscalModeDisabled && threshold > 0 && cartTotal > threshold && !selectedCustomer) {
         alert(`ATENCIÓN: El monto de la venta (${baseCurrency.symbol}${cartTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}) excede el umbral fiscal permitido para facturas de consumo (${baseCurrency.symbol}${threshold.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}).\n\nEs obligatorio identificar al cliente y emitir una Factura de Crédito Fiscal (B01).`);
         onOpenCustomers();
         return;
      }

      if (activeRecoveredReservation && amountDueNow <= 0.0001) {
         const marketplacePayment = isRecoveredUberOrder
            ? buildUberRecoveredPayment(activeRecoveredReservation, cartTotal)
            : null;
         handlePaymentConfirm(marketplacePayment ? [marketplacePayment] : []).catch(console.error);
         return;
      }
      if (processedCart.some(line => line.articleFormat)) await fiscalConfirmation;
      admission.assertCurrent();
      if (v3Operational && !activeTable && fiscalCompliance.mode === 'ECF') {
         const cartKey = currentFiscalCheckoutCartIdentity();
         const current = paymentAttemptRef.current;
         const id = current?.cartKey === cartKey ? current.id : stableCheckoutAttemptId(cartKey, createUuid);
         const verifiedId = await fiscalWorkflowV2Client.reconcileRetiredOfflinePaymentNamespace(cartKey, id);
         admission.assertCurrent();
         paymentAttemptRef.current = { cartKey, id: verifiedId };
      }
      setReturnToTableMapAfterPayment(false);
      recordCheckoutDiagnostic('CHECKOUT_OPEN', { items: processedCart, expectedItemCount: cart.length, total: cartTotal, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, terminalId: activeTerminalId });
      expectInteractionDestination(trace, 'PAYMENT_MODAL');
      paymentModalTraceRef.current = trace;
      setShowPaymentModal(true);
      markInteractionStateUpdate(trace, 2);
      markInteractionStage(trace, 'HANDLER_END');
      }catch(error){if(!admission.cancelled)setErrorToast(error instanceof Error?error.message:String(error));}
      finally{if(checkoutAdmissionRef.current===admission){checkoutAdmissionRef.current=null;checkoutProgressRef.current?.hide();}}
      });
   };

   const assertCheckoutFiscalAuthority = async () => {
      if(await resolveCommittedFiscalReceipt())return;
      return assertNewCheckoutFiscalAuthority();
   };
   const assertNewCheckoutFiscalAuthority = async (assertAdmissionCurrent?:()=>void) => {
      const usdCheckout = processedCart.some(line => line.tariffConversion)
         || v3Operational && isV3UsdTariff(activeTariff?.currency);
      if (usdCheckout) {
         if (!v3Operational) throw Error('SYNC_V3_TARIFF_FX_REQUIRED');
         if (baseCurrency.code !== 'DOP') throw Error('SYNC_V3_TARIFF_FX_BASE_REQUIRED');
         if (activeTable || isOrderTakerMode || hasV3ReservationCart || activeV3Reservation || activeRecoveredReservation
             || activeDirectV3TicketId || dispatchProjection?.mode === 'WAREHOUSE_DISPATCH' || activePaymentFraction
             || redeemedCoupon || discountAmount !== 0 || cartTip !== 0) throw Error('SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED');
         assertStandaloneV3TariffFxLines(processedCart);
      }
      if(usdCheckout||processedCart.some(line=>line.inventoryPresentation!==undefined)){
         if(!v3Operational||isOrderTakerMode)throw Error('INVENTORY_PRESENTATION_CHECKOUT_REQUIRED');
         await (v3Operational.validateCheckout ?? v3Operational.validate)(processedCart);assertAdmissionCurrent?.();
      }
      if (isOrderTakerMode) return;
      if (isFiscalModeDisabled) {
         if (isTerminalFiscalReceiptRequired(activeTerminalConfig)) throw new Error('La terminal exige comprobantes fiscales. Sincronice su configuración.');
         return;
      }
      const types = new Set<FiscalDocumentCode>();
      if (processedCart.some(item => item.quantity > 0)) types.add(requiredSaleFiscalType);
      if (processedCart.some(item => item.quantity < 0)) types.add(resolveCreditNoteFiscalCode(fiscalCompliance.mode));
      for (const type of types) {
         await db.assertFiscalIssuerAuthority(type);assertAdmissionCurrent?.();
         const allocation = v3Operational && fiscalCompliance.mode === 'ECF'
            ? await fiscalWorkflowV2Client.checkoutFiscalStatus(type).catch(error => {
               const message = getFiscalCheckoutReserveIssue(type, error instanceof Error ? error.message : undefined);
               throw message ? new Error(message, { cause: error }) : error;
            })
            : null;
         assertAdmissionCurrent?.();
         const canIssue=allocation?allocation.remaining>0:await db.canRequestMoreNCF(type, terminalId, activeTerminalConfig);assertAdmissionCurrent?.();
         if (!canIssue) {
            const issue = allocation && allocation.total > 0
               ? getFiscalCheckoutReserveIssue(type, 'OFFLINE_FISCAL_RANGE_EXHAUSTED_CONFIRMED')
               : undefined;
            throw new Error(issue || `Esta caja no tiene un rango ${type} vigente y disponible. Sincroniza la caja o consulta al supervisor.`);
         }
      }
   };

   const offlineTableFiscalContextRef=useRef<TableFiscalSaleContext|undefined>(undefined);
   const currentFiscalCheckoutCartIdentity=(fiscalSaleContext=offlineTableFiscalContextRef.current)=>JSON.stringify({...(fiscalSaleContext?{fiscalSaleContext}:{}),...(!activeTable&&cartTip>0?{serviceChargeAmount:cartTip,serviceType:effectiveOrderServiceType,serviceTaxPolicySnapshot:appliedServiceTaxPolicy,discountAmount,taxExempt:isSelectedCustomerTaxExempt}:{}),items:processedCart.map(({fiscalCheckoutOperationId:_op,...line}:any)=>line),customerId:effectiveSelectedCustomer?.id||null,fiscalType:requiredSaleFiscalType});
   const visibleFiscalCartIdentity = showPaymentModal && !activeTable ? currentFiscalCheckoutCartIdentity() : null;
   const [retainedOfflineCash, setRetainedOfflineCash] = useState<PaymentEntry[] | null>(null);
   useEffect(() => {
      let active = true;
      setRetainedOfflineCash(null);
      if (!visibleFiscalCartIdentity || !v3Operational || fiscalCompliance.mode !== 'ECF') return;
      void fiscalWorkflowV2Client.localCheckout().then(checkout => {
         if (!active || !checkout) return;
         const scope = readFiscalWorkflowLocalScope(activeTerminalConfig, terminalId);
         setRetainedOfflineCash(recoverableLocalTenders(checkout, fiscalWorkflowScopeKey(scope), visibleFiscalCartIdentity));
      }).catch(() => {/* The submission rechecks the native owner before any new effects. */});
      return () => { active = false; };
   }, [visibleFiscalCartIdentity, v3Operational, fiscalCompliance.mode, activeTerminalConfig, terminalId]);
   const currentTrackingCartIdentity=()=>JSON.stringify({lineSources:processedCart.map(v3RetainedLineFingerprint),lineQuantities:processedCart.map(line=>line.quantity),customerId:effectiveSelectedCustomer?.id||null,fiscalType:requiredSaleFiscalType,tableId:activeTable?.id===undefined?null:String(activeTable.id),accountId:activeTable?.currentOrderId||null,total:amountDueNow,serviceChargeAmount:cartTip});
   const trackingLocalScope=():TrackingScope=>({...readFiscalWorkflowLocalScope(activeTerminalConfig,terminalId),warehouseId:defaultSalesWarehouseId!});
   // Stable identity for the payment entries of the current cart attempt: retrying a checkout must
   // not mint new payment ids, otherwise the retained checkout looks like another operation.
   const paymentAttemptRef=useRef<{cartKey:string;id:string}|null>(null);
   // El importe de la cuenta guardada puede diferir del de hoy si cambió la tasa de impuesto:
   // se avisa en una línea antes de emitir, nunca se cobra distinto en silencio.
   const amountChangeNotice=(()=>{
      if(!activeTable?.currentOrderId)return null;
      const parked=parkedTickets.find(ticket=>String(ticket.id)===String(activeTable.currentOrderId)) as any;
      const stored=Number(parked?.total);
      const current=Number(amountDueNow);
      if(!Number.isFinite(stored)||!Number.isFinite(current)||Math.abs(stored-current)<0.01)return null;
      const notice=`El total de la cuenta cambió con la configuración de hoy: era RD$${stored.toFixed(2)} y ahora es RD$${current.toFixed(2)}.`;
      recordCheckoutTrace('AMOUNT_CHANGED', notice);
      return notice;
   })();
   const fiscalCheckoutRef=useRef<FiscalWorkflowCheckoutV2|null>(null);
   const dispatchCheckoutRef=useRef<{checkoutId:string;transactionId:string;source:Record<string,any>;effectPossible:boolean;recoveryPayments?:PaymentEntry[]}|null>(null);
   const [offlineFiscalReserveInfo,setOfflineFiscalReserveInfo]=useState<{remaining:number;validUntil:string|null;remainingByType?:Record<string,number>}|null>(null);
   useEffect(()=>{
      setOfflineFiscalReserveInfo(null);
      if (!showPaymentModal) return;
      let disposed=false;
      const update=()=>{void fiscalWorkflowV2Client.offlineStatus().then(value=>{if(!disposed)setOfflineFiscalReserveInfo(value);});};
      update();window.addEventListener('offlineFiscalReserveUpdated',update);window.addEventListener('transactionsUpdated',update);
      return ()=>{disposed=true;window.removeEventListener('offlineFiscalReserveUpdated',update);window.removeEventListener('transactionsUpdated',update);};
   },[terminalId,showPaymentModal]);

   const fiscalCheckoutOperationRef=useRef<string|null>(null);
   const paymentFractionPartProofRef=useRef<{receiptId:string;operationId:string}|null>(null);
   useEffect(()=>{if(cart.length===0)fiscalCheckoutOperationRef.current=null;},[cart.length]);
   const handleClockAction = async (renew: boolean) => {
      if (clockAction.current || clockBusy) return;
      if (!renew) {
         void reconcileNow('manual');
         return;
      }
      if (renew && (!hasPermission('SETTINGS_ACCESS') || !clockNotice.reauthorize || showPaymentModal || cart.length)) return;
      clockAction.current = true;
      setClockBusy(true);
      setClockFeedback('');
      try {
         if (!await clicConfirm('¿Reautorizar esta terminal con el ERP? Puede sincronizar ventas pendientes y renovar la reserva fiscal.')) return;
         const { reauthorizeTerminal } = await import('../services/sync/TerminalReauthorizationService');
         const result = await reauthorizeTerminal();
         setClockNotice(fiscalWorkflowV2Client.clockNotice());
         if (!result.ok) {
            setClockFeedback(result.deferred ? 'Hay ventas fiscales pendientes de sincronizar. Reintenta cuando se hayan enviado.' : 'No se pudo reautorizar. Consulta el diagnóstico fiscal en Ajustes.');
            return;
         }
         const readiness = await fiscalWorkflowV2Client.offlineReadiness();
         if (['READY_ALLOCATION','READY_V1'].includes(readiness.reason)) setClockAlert(false);
         else setClockFeedback('La terminal fue reautorizada. Aún falta confirmar la reserva fiscal.');
      } catch {
         setClockFeedback('No se pudo verificar la reserva. Consulta el diagnóstico fiscal en Ajustes.');
      } finally {
         clockAction.current = false;
         setClockBusy(false);
      }
   };
   useEffect(()=>{
      setClockBusy(false);
      setClockFeedback('');
      setClockAlert(false);
      if (!v3Operational || fiscalCompliance.mode !== 'ECF') return;
      let active = true;
      const stop = subscribeFiscalReconciliation(state => {
         if (!active || document.hidden) return;
         setClockNotice(fiscalWorkflowV2Client.clockNotice());
         if (state === 'ready') {
            setClockAlert(false);
            setClockFeedback('');
            setClockBusy(false);
            return;
         }
         if (clockAction.current) return;
         setClockBusy(state === 'checking');
         setClockFeedback({
            checking: 'Comprobando la fecha fiscal…',
            offline: 'Sin conexión. Se reintentará cuando vuelva la red.',
            pending: 'La fecha sigue pendiente. Se reintentará automáticamente.',
            paused: 'No se pudo confirmar la fecha. Revisa el diagnóstico fiscal en Ajustes.',
            exhausted: 'La fecha sigue pendiente. Comprueba la conexión y vuelve a intentarlo.',
         }[state]);
      });
      const refresh = async () => {
         await fiscalWorkflowV2Client.prepareOfflineAuthority().catch(() => undefined);
         if (active && !document.hidden) setClockNotice(fiscalWorkflowV2Client.clockNotice());
      };
      const prepare = () => {
         void refresh();
         if (fiscalWorkflowV2Client.enabled()) void fiscalWorkflowV2Client.prefetch().catch(() => undefined);
      };
      let lastWall = Date.now();
      let lastTick = performance.now();
      const checkJump = () => {
         const wall = Date.now(), tick = performance.now();
         if (document.hidden) return;
         if (navigator.onLine && Math.abs(wall - lastWall - (tick - lastTick)) > 60000) void refresh();
         lastWall = wall;
         lastTick = tick;
      };
      const clockStatus = (event: Event) => {
         const status = (event as CustomEvent).detail;
         if (document.hidden) return;
         if (status === 'ok') { void fiscalClockConfirmed(); return; }
         if (status !== 'blocked') return;
         setClockAlert(true);
         setClockNotice(fiscalWorkflowV2Client.clockNotice());
         notifyOfflineFiscalReserveDegraded('OFFLINE_FISCAL_CLOCK_INVALID');
      };
      window.addEventListener('posFiscalClock',clockStatus);
      document.addEventListener('visibilitychange',checkJump);
      const timer = window.setInterval(checkJump,30000);
      const unsubscribe=subscribeFiscalWorkflowCapability(prepare);
      prepare();
      return () => {
         active = false;
         stop();
         unsubscribe();
         window.clearInterval(timer);
         window.removeEventListener('posFiscalClock',clockStatus);
         document.removeEventListener('visibilitychange',checkJump);
      };
   },[v3Operational,terminalId,activeTerminalId,fiscalCompliance.mode]);
   const fiscalRetirementUIRef=useRef({cart,terminalConfig:activeTerminalConfig,terminalId,currentFiscalCheckoutCartIdentity,onUpdateCart});
   fiscalRetirementUIRef.current={cart,terminalConfig:activeTerminalConfig,terminalId,currentFiscalCheckoutCartIdentity,onUpdateCart};
   useEffect(() => {
      function clearRetiredAttempt(event: Event) {
         const retired = (event as CustomEvent<{scopeKey:string;checkoutId:string;operationId:string;cartIdentity:string;paymentId?:string}>).detail;
         const ui = fiscalRetirementUIRef.current;
         if (!retired) return;
         try {
            if (retired.scopeKey !== fiscalWorkflowScopeKey(readFiscalWorkflowLocalScope(ui.terminalConfig, ui.terminalId))) return;
         } catch { return; }
         if (fiscalCheckoutRef.current?.checkoutId === retired.checkoutId) fiscalCheckoutRef.current = null;
         if (fiscalCheckoutOperationRef.current === retired.operationId) fiscalCheckoutOperationRef.current = null;
         const paymentAttempt = paymentAttemptRef.current;
         if (paymentAttempt?.cartKey === retired.cartIdentity && retired.paymentId === `${paymentAttempt.id}:payment:0`) paymentAttemptRef.current = null;
         if (ui.currentFiscalCheckoutCartIdentity() !== retired.cartIdentity) return;
         if (ui.cart.some(line => (line as any).fiscalCheckoutOperationId === retired.operationId)) {
            ui.onUpdateCart(ui.cart.map(line => {
               if ((line as any).fiscalCheckoutOperationId !== retired.operationId) return line;
               const { fiscalCheckoutOperationId: _retiredOperation, ...current } = line as any;
               return current;
            }));
         }
         setRetainedOfflineCash(null);
         setShowPaymentModal(false);
      }
      window.addEventListener('offlineFiscalAttemptRetired', clearRetiredAttempt);
      return () => window.removeEventListener('offlineFiscalAttemptRetired', clearRetiredAttempt);
   }, []);
   const onFiscalAttemptClosed = (record:import('../services/fiscal/FiscalWorkflowV2Types').FiscalRetirementRecord) => {
      if(record.phase!=='CLOSED'||!record.receipt||fiscalWorkflowScopeKey(readFiscalWorkflowLocalScope(fiscalRetirementUIRef.current.terminalConfig,fiscalRetirementUIRef.current.terminalId))!==record.scopeKey)throw Error('FISCAL_WORKFLOW_RETIREMENT_RECONCILIATION_REQUIRED');
      if(fiscalCheckoutRef.current?.checkoutId===record.checkoutId)fiscalCheckoutRef.current=null;
      if(fiscalCheckoutOperationRef.current===record.originalOperationId)fiscalCheckoutOperationRef.current=null;
      onUpdateCart(fiscalRetirementUIRef.current.cart.map(line=>{if((line as any).fiscalCheckoutOperationId!==record.originalOperationId)return line;const {fiscalCheckoutOperationId:_op,...current}=line as any;return current;}));
      setShowPaymentModal(false);
      setSuccessToast('Intento fiscal vencido cerrado. Revisa el ticket actual y selecciona el pago para iniciar un nuevo intento.');
   };
   // Read-only original-receipt proof; never asks whether a NEW fiscal sale is eligible.
   const resolveCommittedFiscalReceipt = async (paymentIds:string[]=[]) => {
      const localReceiptCandidate = !fiscalCheckoutRef.current && !activeTable && v3Operational && fiscalCompliance.mode === 'ECF'
         ? await fiscalWorkflowV2Client.localCheckout?.().catch(() => null) : null;
      const original = fiscalCheckoutRef.current || (localReceiptCandidate?.allocation && !localReceiptCandidate.fiscalSaleContext
         && ['COMMITTED', 'ACKNOWLEDGED'].includes(localReceiptCandidate.phase)
         && localReceiptCandidate.cartIdentity === currentFiscalCheckoutCartIdentity() ? localReceiptCandidate : null);
      const originalOffline=Boolean(original?.allocation||original?.permit?.leaseId);
      if(fiscalWorkflowV2Client.localCheckoutForReceipt&&(originalOffline||activeTable&&v3Operational&&fiscalCompliance.mode==='ECF')){
        const scope=readFiscalWorkflowLocalScope(activeTerminalConfig,terminalId);
        const durable=await fiscalWorkflowV2Client.localCheckoutForReceipt(scope,originalOffline?original!.checkoutId:undefined,
          activeTable?.currentOrderId===undefined?undefined:String(activeTable.currentOrderId),activeTable?.id===undefined?undefined:String(activeTable.id));
        if(originalOffline&&(!durable||durable.checkoutId!==original!.checkoutId||durable.transactionId!==original!.transactionId||durable.operationId!==original!.operationId
          ||durable.scopeKey!==original!.scopeKey||durable.cartIdentity!==original!.cartIdentity||JSON.stringify(durable.fiscalSaleContext)!==JSON.stringify(original!.fiscalSaleContext)
          ||durable.allocation?.authorizationId!==original!.allocation?.authorizationId||durable.permit?.permitId!==original!.permit?.permitId||durable.permit?.leaseId!==original!.permit?.leaseId
          ||JSON.stringify([...durable.paymentIds].sort())!==JSON.stringify([...original!.paymentIds].sort())))throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
        if(durable&&['COMMITTED','ACKNOWLEDGED'].includes(durable.phase)){
          if(durable.fiscalSaleContext&&(!activeTable||durable.fiscalSaleContext.accountId!==String(activeTable.currentOrderId)||durable.fiscalSaleContext.tableId!==String(activeTable.id)))throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
          const source=await db.getDocument('transactions',durable.transactionId)||await db.getDocument('transactionHistory',durable.transactionId);
          if(!source)throw Error('FISCAL_WORKFLOW_COMMITTED_RECEIPT_REQUIRED');
          assertFiscalWorkflowCheckoutReplay(durable,source as Transaction,currentFiscalCheckoutCartIdentity(durable.fiscalSaleContext),scope,paymentIds);
          if(durable.fiscalSaleContext){const account=await db.getDocument('parkedTickets',durable.fiscalSaleContext.accountId);if(account&&await tableFiscalSourceDigest(JSON.stringify(account))!==durable.fiscalSaleContext.sourceSha256)throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');}
          return {checkout:durable,transaction:source as Transaction};
        }
      }
      return null;
   };
   const resolveCommittedDispatchReceipt=async(retained?:{receipt?:Transaction}|null)=>{
      const pending=retained===undefined?await dbAdapter.readDispatchPendingCheckout?.(processedCart.map(line=>line.cartId)):retained;
      if(!pending?.receipt)return null;
      const source=pending.receipt;
      if(source.total!==cartTotal||source.customerId!==(effectiveSelectedCustomer?.id)||source.items.length!==processedCart.length||processedCart.some(line=>!source.items.some(original=>original.cartId===line.cartId&&original.id===line.id&&original.quantity===line.quantity&&original.price===line.price)))throw Error('El recibo anterior requiere reconciliación; no se registró otro pago.');
      return source;
   };
   const resolveCommittedTrackingReceipt=async(paymentIds:string[]=[])=>{
      if(!processedCart.some(line=>line.trackingData?.some(selection=>!selection.dispatchQuotaAuthority)))return null;
      if(!dbAdapter.readTrackingCheckout||!dbAdapter.readCommittedTrackingReceipt)throw Error('TRACKING_NATIVE_AUTHORITY_REQUIRED');
      const scope=trackingLocalScope(),identity=currentTrackingCartIdentity(),operation=await dbAdapter.readTrackingCheckout(identity,scope);
      if(!operation)return null;
      trackingCheckoutRef.current={checkoutId:operation.checkoutId,transactionId:operation.transactionId,operationId:operation.checkoutId,paymentIds:operation.paymentIds};
      if(operation.phase!=='CONSUMED')return null;
      const source=await dbAdapter.readCommittedTrackingReceipt(operation);if(!source)throw Error('TRACKING_COMMITTED_RECEIPT_REQUIRED');
      assertTrackingOperationReceipt(operation,source,identity,scope,paymentIds);trackingCheckoutRef.current.effectAt=source.trackingEffectAt;return source;
   };
   const bindCommittedFiscalReceipt = (receipt:{checkout:FiscalWorkflowCheckoutV2;transaction:Transaction}) => {
      offlineTableFiscalContextRef.current=receipt.checkout.fiscalSaleContext;fiscalCheckoutRef.current=receipt.checkout;
   };
   const authorizeFiscalReceiptRecovery = async () => {
      if(cart.some(item=>!isValidCartQuantity(item.quantity)))throw Error('La cantidad del ticket no es válida.');
      if(cart.some(item=>Number(item.quantity)<0&&item.isReturnLine!==true)&&!refundAuthorizedBy)throw Error('La línea negativa no fue creada desde el modo Devolución.');
      if(activePaymentFraction&&!isCurrentPaymentFraction)throw Error('El total de la cuenta cambió después de fraccionarla.');
      if(!ensureSalesWithOpenZPermission())throw Error('La recuperación requiere permiso para la jornada operativa actual.');
      if(!canCheckout&&!await requestApproval({permission:'POS_CHECKOUT',actionDescription:'Autorizar Cobro / Finalizar Venta',context:{originalValue:amountDueNow}}))throw Error('Tu rol no permite cobrar. Solicita intervención de supervisor.');
      checkoutAdmissionRef.current?.assertCurrent();
   };
   const completeCommittedFiscalReceipt = async (paymentIds:string[]=[],beforeRecovery?:()=>void) => {
      const dispatch=await resolveCommittedDispatchReceipt();if(dispatch){beforeRecovery?.();const result=await handlePaymentConfirm(dispatch.payments,dispatch.voluntaryTipAmount);if(!result)throw Error('DISPATCH_COMMITTED_RECEIPT_COMPLETION_REQUIRED');return result;}
      const receipt=await resolveCommittedFiscalReceipt(paymentIds);
      if(!receipt){const source=await resolveCommittedTrackingReceipt(paymentIds);if(!source)return null;beforeRecovery?.();const result=await handlePaymentConfirm(source.payments||[],source.voluntaryTipAmount);if(!result)throw Error('TRACKING_COMMITTED_RECEIPT_COMPLETION_REQUIRED');return result;}
      beforeRecovery?.();bindCommittedFiscalReceipt(receipt);
      const completed=await handlePaymentConfirm(receipt.transaction.payments||[],receipt.transaction.voluntaryTipAmount);
      if(!completed)throw Error('FISCAL_WORKFLOW_RECEIPT_COMPLETION_REQUIRED');return completed;
   };
   const validatePaymentModalAuthority = async (additionalAmount=0) => {
      if(additionalAmount!==0&&(dispatchProjection?.mode==='WAREHOUSE_DISPATCH'||await dbAdapter.readDispatchActivePoolState?.()==='WAREHOUSE_DISPATCH'))throw Error('DISPATCH_SERVICE_CHARGE_NOT_READY');
      await assertCheckoutFiscalAuthority();
   };
   const beforeV3PaymentEffects = async (paymentIds:string[]=[],paymentMethods:string[]=[],voluntaryTip=0,validateTenders?:ValidateCheckoutTenders): Promise<PaymentEffectsFence | null> => {
      recordCheckoutDiagnostic('PREP_ENTRY');
      const completed = await completedReservationForReceipt();
      if (completed) return Object.assign(() => {},{completedTransaction:completed});
      const receipt=await resolveCommittedFiscalReceipt(paymentIds);
      if(receipt){bindCommittedFiscalReceipt(receipt);return Object.assign(()=>{},{completedTransaction:receipt.transaction});}
      const trackedReceipt=await resolveCommittedTrackingReceipt(paymentIds);if(trackedReceipt)return Object.assign(()=>{},{completedTransaction:trackedReceipt});
      const retainedDispatch=await dbAdapter.readDispatchPendingCheckout?.(processedCart.map(line=>line.cartId));
      const dispatchReceipt=await resolveCommittedDispatchReceipt(retainedDispatch);if(dispatchReceipt)return Object.assign(()=>{},{completedTransaction:dispatchReceipt});
      if(fiscalCheckoutRef.current&&['COMMITTED','ACKNOWLEDGED'].includes(fiscalCheckoutRef.current.phase)){
         const completed=await db.getDocument('transactions',fiscalCheckoutRef.current.transactionId)||await db.getDocument('transactionHistory',fiscalCheckoutRef.current.transactionId);
         if(!completed)throw Error('FISCAL_WORKFLOW_COMMITTED_RECEIPT_REQUIRED');
         assertFiscalWorkflowCheckoutReplay(fiscalCheckoutRef.current,completed as Transaction,currentFiscalCheckoutCartIdentity(),readFiscalWorkflowLocalScope(activeTerminalConfig,terminalId),paymentIds);
         return Object.assign(()=>{},{completedTransaction:completed as Transaction});
      }
      const possibleDispatch=retainedDispatch;
      if(possibleDispatch?.phase==='EFFECT_POSSIBLE'){
        const source=possibleDispatch.source as Record<string,any>;
        if(source.total!==cartTotal||source.customerId!==effectiveSelectedCustomer?.id||source.items?.length!==processedCart.length||processedCart.some(line=>!source.items.some((original:CartItem)=>original.cartId===line.cartId&&original.id===line.id&&original.quantity===line.quantity&&original.price===line.price)))throw Error('El cobro anterior requiere reconciliación; no se registró otro pago.');
        if(!possibleDispatch.payments.length||possibleDispatch.payments.some(payment=>payment.method!=='CASH'))throw Error('El pago anterior tiene resultado pendiente. Recupéralo antes de iniciar otro cobro.');
        if(validateTenders&&!await validateTenders(possibleDispatch.payments))return null;
        if(possibleDispatch.fiscalCheckout){
          const checkout=possibleDispatch.fiscalCheckout,scope=readFiscalWorkflowLocalScope(activeTerminalConfig,terminalId);
          const ids=possibleDispatch.payments.map(payment=>payment.id);
          if(checkout.scopeKey!==fiscalWorkflowScopeKey(scope)||checkout.cartIdentity!==currentFiscalCheckoutCartIdentity(checkout.fiscalSaleContext)||checkout.fiscalSaleContext&&(checkout.fiscalSaleContext.accountId!==String(activeTable?.currentOrderId)||checkout.fiscalSaleContext.tableId!==String(activeTable?.id))||new Set(ids).size!==ids.length||JSON.stringify([...ids].sort())!==JSON.stringify([...checkout.paymentIds].sort())||JSON.stringify([...paymentIds].sort())!==JSON.stringify([...checkout.paymentIds].sort()))throw Error('DISPATCH_JOINT_CHECKOUT_RECONCILIATION_REQUIRED');
          fiscalCheckoutRef.current=checkout;fiscalCheckoutOperationRef.current=checkout.operationId;
        }
        dispatchCheckoutRef.current={checkoutId:possibleDispatch.checkoutId,transactionId:possibleDispatch.transactionId,source:{...source,id:possibleDispatch.transactionId,inventoryEffectsContract:'WAREHOUSE_RESERVATION_V1'},effectPossible:true,recoveryPayments:possibleDispatch.payments};
        return Object.assign(()=>{},{recoveryPayments:possibleDispatch.payments,futureCheckout:{checkoutId:possibleDispatch.checkoutId,transactionId:possibleDispatch.transactionId},preparePaymentEffects:async(payments:PaymentEntry[])=>{if(dispatchPaymentIntents(payments)!==dispatchPaymentIntents(possibleDispatch.payments))throw Error('DISPATCH_PRECHARGE_EFFECT_CONFLICT');}});
      }
      const localCandidate = v3Operational && !activeTable && fiscalCompliance.mode === 'ECF'
         ? await fiscalWorkflowV2Client.localCheckout?.().catch(() => null) : null;
      const matchesLocalCart = localCandidate && (localCandidate.phase === 'EFFECT_POSSIBLE'
         || localCandidate.phase === 'PREPARED' && localCandidate.localTenderDraft)
         && localCandidate.allocation && !localCandidate.fiscalSaleContext
         && localCandidate.scopeKey === fiscalWorkflowScopeKey(readFiscalWorkflowLocalScope(activeTerminalConfig, terminalId))
         && localCandidate.cartIdentity === currentFiscalCheckoutCartIdentity();
      const recoveredLocalPayments = matchesLocalCart
         ? recoverableLocalTenders(localCandidate, localCandidate.scopeKey, localCandidate.cartIdentity) : null;
      const storedLocalConfirmation = Boolean(recoveredLocalPayments && localCandidate?.localConfirmedPayments);
      const stagedLocalPayment = Boolean(recoveredLocalPayments && localCandidate?.localTenderDraft && !storedLocalConfirmation);
      if ((storedLocalConfirmation || stagedLocalPayment) && voluntaryTip !== 0) {
         throw Error('PAYMENT_CONFIRM_CONTEXT_CHANGED');
      }
      let recoverCardOutcome = false;
      if (validateTenders) {
         const validated = await validateTenders(recoveredLocalPayments || undefined, Boolean(recoveredLocalPayments && !storedLocalConfirmation && !stagedLocalPayment));
         if (!validated) return null;
         paymentIds = validated.map(payment => payment.id);
         paymentMethods = validated.map(payment => payment.method);
         recoverCardOutcome = Boolean(matchesLocalCart && localCandidate.phase === 'EFFECT_POSSIBLE' && !localCandidate.manualCashPayment && !localCandidate.localConfirmedPayments && localCandidate.paymentIds.length === 1
            && validated.length === 1 && validated[0].id === localCandidate.paymentIds[0]
            && validated[0].method === 'CARD' && validated[0].gatewayTransactionType === 'SALE' && validated[0].gatewayProvider);
      }
      const nativeDispatchState=await dbAdapter.readDispatchActivePoolState?.();
      if(dispatchProjection?.phase==='PREPARING'||nativeDispatchState==='FROZEN')throw Error('La caja está cerrando la transición de despacho. Sincroniza los efectos pendientes y espera la activación de la política.');
      const dispatchCheckout=dispatchProjection?.mode==='WAREHOUSE_DISPATCH'||nativeDispatchState==='WAREHOUSE_DISPATCH';
      if ((dispatchCheckout || voluntaryTip !== 0) && processedCart.some(line => line.tariffConversion)) {
         throw Error('SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED');
      }
      if(dispatchCheckout&&voluntaryTip!==0)throw Error('DISPATCH_SERVICE_CHARGE_NOT_READY');
      if(dispatchCheckout&&(!dbAdapter.readDispatchCheckoutAuthority||!dbAdapter.prepareDispatchPrecharge||!dbAdapter.markDispatchEffectPossible||!v3Operational))throw Error('El despacho requiere la base local nativa y sus cupos instalados antes de cobrar.');
      recordCheckoutDiagnostic('PREP_AUTHORITY_START');
      // Only a new checkout needs these reads. Start them together after receipt recovery.
      const authorityCheckPromise = assertCheckoutFiscalAuthority();
      const offlineReadyPromise = fiscalWorkflowV2Client.offlineReady?.() || Promise.resolve(false);
      void offlineReadyPromise.catch(() => undefined);
      await authorityCheckPromise;
      recordCheckoutDiagnostic('PREP_AUTHORITY_DONE');
      // A native attempt bound to another cart can never be resumed; release it here so the
      // cashier is not blocked by a previous click (the release asserts there are no effects).
      const pendingAttempt = await fiscalWorkflowV2Client.pendingCheckoutInfo().catch(() => null);
      if (pendingAttempt && ['PREPARED', 'EFFECT_POSSIBLE'].includes(pendingAttempt.phase)
        && pendingAttempt.cartIdentity !== currentFiscalCheckoutCartIdentity(offlineTableFiscalContextRef.current)) {
         const released = await fiscalWorkflowV2Client.cancelUnreconcilableAttempt({ cartIdentity: currentFiscalCheckoutCartIdentity(offlineTableFiscalContextRef.current) }).catch(() => null);
         if (!released?.cancelled) throw Error(`FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED:${released?.note || 'revisa el intento pendiente'}`);
         fiscalCheckoutRef.current = null;
         fiscalCheckoutOperationRef.current = null;
      }
      if (hasV3ReservationCart && !activeV3Reservation) throw new Error('La referencia de la reserva aún no está validada.');
      if (activeV3Reservation && selectedCustomer?.id !== activeV3Reservation.reservation.customerId) throw new Error('El cliente de la reserva no puede cambiarse.');
      if (!v3Operational) return () => {};
      const delegatedFiscalCheckout=fiscalCompliance.mode==='ECF'&&getDefaultFiscalProvider(config,activeTerminalConfig)==='MSELLER';
      recordCheckoutDiagnostic('PREP_OFFLINE_START');
      const offlineAvailable=Boolean(recoveredLocalPayments||recoverCardOutcome||await offlineReadyPromise);
      recordCheckoutDiagnostic('PREP_OFFLINE_DONE');
      const offlineFiscalCheckout=offlineAvailable&&paymentMethods.length>0
        &&!hasV3ReservationCart&&!activeV3Reservation&&!activeRecoveredReservation&&!activeDirectV3TicketId
        &&processedCart.every(line=>line.quantity>0&&(!line.articleFormat||dispatchCheckout))
        &&(!activeTable?(cartTip===0||appliedServiceTaxPolicy.legalTip?.enabled===true&&appliedServiceTaxPolicy.legalTip.percentage===10):isMaster&&!isIntermediateFractionPayment&&Boolean(activeTable.currentOrderId)
          &&(cartTip===0||appliedServiceTaxPolicy.legalTip?.enabled===true&&appliedServiceTaxPolicy.legalTip.percentage===10));
      const newFiscalCheckout=delegatedFiscalCheckout&&(fiscalWorkflowV2Client.enabled()||offlineFiscalCheckout)
        &&!hasV3ReservationCart&&!activeV3Reservation&&!activeRecoveredReservation&&!activeDirectV3TicketId&&(!activeTable||offlineFiscalCheckout)
        &&processedCart.every(line=>line.quantity>0);
      if(offlineFiscalCheckout&&activeTable){
        if(ticketAutoSyncFlushRef.current)await ticketAutoSyncFlushRef.current();
        if(ticketAutoSyncTimeoutRef.current)window.clearTimeout(ticketAutoSyncTimeoutRef.current);
        ticketAutoSyncTimeoutRef.current=null;ticketAutoSyncFlushRef.current=null;
        offlineTableFiscalContextRef.current=await readTableFiscalSaleContext(String(activeTable.currentOrderId),String(activeTable.id));
        offlineTablePaymentFenceRef.current=true;
      }else if(offlineFiscalCheckout)offlineTableFiscalContextRef.current=undefined;
      const requiresFiscalPermit=delegatedFiscalCheckout||!dispatchCheckout&&processedCart.some(line=>line.articleFormat);
      let dispatchPreparation:Awaited<ReturnType<typeof compileDispatchCheckoutSource>>|undefined;
      if(dispatchCheckout){
        if(activeTable||hasV3ReservationCart||activeRecoveredReservation||activeDirectV3TicketId||processedCart.some(line=>line.quantity<=0)||baseCurrency.code!=='DOP'||redeemedCoupon)throw Error('Esta operación requiere su contrato de despacho integrado antes de cobrar.');
        const pending=!fiscalCheckoutRef.current&&!dispatchCheckoutRef.current?await dbAdapter.readDispatchPendingCheckout?.():null;
        const authority=await dbAdapter.readDispatchCheckoutAuthority!(fiscalCheckoutRef.current?.checkoutId||dispatchCheckoutRef.current?.checkoutId||pending?.checkoutId,processedCart);
        const frozen=freezeAuthoritativeLineFiscalAmounts(processedCart,config,{discountAmount,isTaxIncluded,terminalConfig:activeTerminalConfig,transactionNetAmount:Math.round((cartTotal-cartTax-cartTip)*100)/100,transactionTaxAmount:cartTax,transactionTotal:cartTotal-cartTip,taxExempt:isSelectedCustomerTaxExempt,allowedTaxIds:appliedServiceTaxPolicy.taxIds});
        dispatchPreparation=await compileDispatchCheckoutSource(authority,frozen,{total:cartTotal,netAmount:Math.round((cartTotal-cartTax-cartTip)*100)/100,taxAmount:cartTax,taxBreakdown,discountAmount,discountType:globalDiscount.type,discountValue:globalDiscount.value,isTaxIncluded,serviceChargeAmount:cartTip,userId:currentUser.id,customerId:effectiveSelectedCustomer?.id,customerSnapshot:effectiveSelectedCustomer?buildTransactionCustomerSnapshot(effectiveSelectedCustomer):undefined,currency:'DOP',settlementCurrencyCode:'DOP',v3WarehouseId:defaultSalesWarehouseId});
        if(pending){
          const candidate={...dispatchPreparation.source,id:pending.transactionId,companyDispatchSource:{...dispatchPreparation.source.companyDispatchSource,checkoutId:pending.checkoutId}};
          if(dispatchCommercialSource(candidate)!==dispatchCommercialSource(pending.source))throw Error('El cobro anterior requiere reconciliación: cambió su intención. No se registró otro pago.');
          if(pending.phase==='EFFECT_POSSIBLE'&&(!pending.payments.length||pending.payments.some(payment=>payment.method!=='CASH')))throw Error('El pago anterior tiene resultado pendiente. Recupéralo antes de iniciar otro cobro.');
          dispatchCheckoutRef.current={checkoutId:pending.checkoutId,transactionId:pending.transactionId,source:candidate,effectPossible:pending.phase==='EFFECT_POSSIBLE',...(pending.phase==='EFFECT_POSSIBLE'?{recoveryPayments:pending.payments}:{})};
        }
      }
      const retainedFiscalOperation=fiscalCheckoutRef.current||fiscalCheckoutOperationRef.current||processedCart.some(line=>(line as any).fiscalCheckoutOperationId);
      // A retained attempt that can no longer reach the ERP is not a reason to keep the box blocked:
      // release it (only when it has no possible effects) and continue with a fresh operation.
      const fiscalCartTags=()=>[...new Set(processedCart.map(line=>(line as any).fiscalCheckoutOperationId).filter(Boolean))] as string[];
      const releaseUnreconcilableAttempt=async()=>fiscalWorkflowV2Client.cancelUnreconcilableAttempt({tags:fiscalCartTags(),cartIdentity:currentFiscalCheckoutCartIdentity()}).catch(error=>({cancelled:false,note:error instanceof Error?error.message:String(error)}));
      let fiscalAttemptReleased=false;
      if(!fiscalWorkflowV2Client.enabled()&&!offlineFiscalCheckout&&retainedFiscalOperation){
        const outcome=await releaseUnreconcilableAttempt();
        if(!outcome.cancelled)throw Error(`FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED:${outcome.note}`);
        fiscalAttemptReleased=true;fiscalCheckoutRef.current=null;fiscalCheckoutOperationRef.current=null;
        setSuccessToast(outcome.note);
      }
      if(requiresFiscalPermit&&!newFiscalCheckout){
        if(activeTable){
          if(!isMaster)throw Error('El cobro de mesas sin ERP debe realizarse en la caja Master que conserva la cuenta.');
          if(activePaymentFraction)throw Error('La reserva fiscal offline admite el cobro completo de la mesa; esta cuenta tiene pagos fraccionados pendientes.');
          if(offlineAvailable)throw Error('La cuenta no reúne las condiciones del cobro fiscal offline. Conserva la cuenta y revisa su configuración.');
        }
        if (delegatedFiscalCheckout && !offlineAvailable) {
          const readiness = await fiscalWorkflowV2Client.offlineReadiness();
          const reason = readiness.code || readiness.reason;
          const issue = ['FISCAL_TERMINAL_AUTH_REQUIRED', 'MISSING_AUTHORIZATION'].includes(reason)
             ? getFiscalCheckoutReserveIssue(requiredSaleFiscalType, reason)
             : undefined;
          throw Error(`${issue || `No se pudo verificar la reserva ${requiredSaleFiscalType} de esta caja. Sincroniza la caja o consulta al supervisor.`} No se registró ningún pago.`);
        }
        throw Error('No se pudo validar la autorización fiscal para esta operación. Sincroniza la caja o consulta al supervisor. No se registró ningún pago.');
      }
      if (recoveredLocalPayments && (!newFiscalCheckout || !offlineFiscalCheckout || dispatchCheckout)) {
         throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
      }
      if(!newFiscalCheckout)fiscalCheckoutRef.current=null;
      if(newFiscalCheckout){
        const tagged=processedCart.map(line=>(line as any).fiscalCheckoutOperationId).filter(Boolean);
        const reusableTag=!fiscalAttemptReleased&&tagged.length===processedCart.length&&new Set(tagged).size===1;
        const retainedLocalOperation = recoveredLocalPayments || recoverCardOutcome && offlineFiscalCheckout && !dispatchCheckout;
        const operationId=retainedLocalOperation?localCandidate!.operationId:fiscalCheckoutOperationRef.current||(reusableTag?tagged[0]:createUuid());fiscalCheckoutOperationRef.current=operationId;
        const reserveOnce=(attemptOperationId:string)=>offlineFiscalCheckout?fiscalWorkflowV2Client.reserveOfflineCheckout(currentFiscalCheckoutCartIdentity(),attemptOperationId,offlineTableFiscalContextRef.current,dispatchPreparation):fiscalWorkflowV2Client.reserveCheckout(currentFiscalCheckoutCartIdentity(),attemptOperationId,{requirePermit:requiresFiscalPermit,...(dispatchPreparation?{dispatch:dispatchPreparation}:{})});
        recordCheckoutDiagnostic('PREP_RESERVE_START');
        const checkout=await reserveOnce(operationId).catch(async error=>{
          if(offlineFiscalCheckout&&fiscalCheckoutRef.current?.phase!=='EFFECT_POSSIBLE')offlineTablePaymentFenceRef.current=false;
          if(error instanceof Error&&/^FISCAL_WORKFLOW_(CHECKOUT_)?RECONCILIATION_REQUIRED/.test(error.message)){
            if(retainedLocalOperation)throw error;
            const outcome=await releaseUnreconcilableAttempt();
            if(!outcome.cancelled)throw error;
            fiscalCheckoutOperationRef.current=createUuid();
            if(outcome.note)setSuccessToast(outcome.note);
            return reserveOnce(fiscalCheckoutOperationRef.current);
          }
          if(error instanceof Error&&error.message==='FISCAL_WORKFLOW_PERMIT_REQUIRED')throw Error(offlineFiscalCheckout?'No hay permisos fiscales offline disponibles. Se requiere una nueva reserva autorizada; reconectar no garantiza reposición antes del vencimiento. No se realizó ningún pago.':'No hay autorización fiscal disponible para esta venta. Espera la sincronización y vuelve a cobrar; no se realizó ningún pago.');
          throw error;
        });
        recordCheckoutDiagnostic('PREP_RESERVE_DONE');
        if (retainedLocalOperation && (checkout.checkoutId !== localCandidate!.checkoutId || checkout.transactionId !== localCandidate!.transactionId
           || checkout.allocation?.ncf !== localCandidate!.allocation?.ncf
           || recoveredLocalPayments && (storedLocalConfirmation || stagedLocalPayment
             ? !sameLocalTenderSnapshot((storedLocalConfirmation ? checkout.localConfirmedPayments : checkout.localTenderDraft) ?? [], recoveredLocalPayments)
             : JSON.stringify(checkout.manualCashPayment) !== JSON.stringify(recoveredLocalPayments[0])))) {
           throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
        }
        if(!checkout.permit&&!checkout.allocation)throw Error('FISCAL_WORKFLOW_PERMIT_REQUIRED');
        if(['COMMITTED','ACKNOWLEDGED'].includes(checkout.phase)){
          const completed=await db.getDocument('transactions',checkout.transactionId)||await db.getDocument('transactionHistory',checkout.transactionId);
          if(!completed)throw Error('FISCAL_WORKFLOW_COMMITTED_RECEIPT_REQUIRED');
          assertFiscalWorkflowCheckoutReplay(checkout,completed as Transaction,currentFiscalCheckoutCartIdentity(),readFiscalWorkflowLocalScope(activeTerminalConfig,terminalId));
          fiscalCheckoutRef.current=checkout;
          if(offlineFiscalCheckout&&fiscalCheckoutRef.current?.phase!=='EFFECT_POSSIBLE')offlineTablePaymentFenceRef.current=false;
          return Object.assign(()=>{},{completedTransaction:completed as Transaction});
        }
        if(checkout.phase==='EFFECT_POSSIBLE'&&checkout.paymentIds.some(id=>!paymentIds.includes(id))){throw Error('PAYMENT_INTENT_RECONCILIATION_REQUIRED');}
        fiscalCheckoutOperationRef.current=checkout.operationId;
        if(!offlineFiscalCheckout)onUpdateCart(processedCart.map(line=>({...line,fiscalCheckoutOperationId:checkout.operationId})));
        fiscalCheckoutRef.current=checkout;
      }

      if(dispatchPreparation){
        const checkout=fiscalCheckoutRef.current,previous=dispatchCheckoutRef.current;
        const checkoutId=checkout?.checkoutId||previous?.checkoutId||createUuid(),transactionId=checkout?.transactionId||previous?.transactionId||createUuid();
        const source={...dispatchPreparation.source,id:transactionId,companyDispatchSource:{...dispatchPreparation.source.companyDispatchSource,checkoutId}};
        if(!checkout)await dbAdapter.prepareDispatchPrecharge!({...dispatchPreparation,checkoutId,transactionId,source});
        dispatchCheckoutRef.current={checkoutId,transactionId,source,effectPossible:previous?.checkoutId===checkoutId&&previous.effectPossible||checkout?.phase==='EFFECT_POSSIBLE',...(previous?.recoveryPayments?{recoveryPayments:previous.recoveryPayments}:{})};
      }
      const preparedOrdinaryCheckout = offlineFiscalCheckout && !dispatchCheckout && canReconcileOrdinaryOfflineFiscalSale()
         && fiscalCheckoutRef.current?.allocation && fiscalCheckoutRef.current.phase === 'PREPARED' ? fiscalCheckoutRef.current : null;
      setLargeMasterSyncV3CriticalOperation('PAYMENT', true);
      try { if(processedCart.some(line=>line.articleFormat)&&!dispatchPreparation){if(!formatRuntime)throw Error('FISCAL_WORKFLOW_FORMAT_NOT_READY');await formatRuntime.prepareIssuance(requiredSaleFiscalType);}else if(!dispatchPreparation)await (v3Operational.validateCheckout ?? v3Operational.validate)(cart, { ticketId: activeTable?.currentOrderId || activeDirectV3TicketId, claimId: activeDirectV3TicketId, reservationId:activeV3Reservation?.reservation.id,reservationClaimId:activeV3Reservation?.claimId, tableId: activeTable?.id === undefined ? undefined : String(activeTable.id) }); }
      catch (error) {
         try {
            if (preparedOrdinaryCheckout && !preparedOrdinaryCheckout.localTenderDraft) await retireInterruptedOrdinaryFiscalSale(preparedOrdinaryCheckout);
         } finally {
            if (offlineFiscalCheckout && fiscalCheckoutRef.current?.phase !== 'EFFECT_POSSIBLE') offlineTablePaymentFenceRef.current = false;
            setLargeMasterSyncV3CriticalOperation('PAYMENT', false);
         }
         throw error;
      }
      if(offlineFiscalCheckout&&activeTable&&JSON.stringify(await readTableFiscalSaleContext(String(activeTable.currentOrderId),String(activeTable.id)).catch(error=>{offlineTablePaymentFenceRef.current=false;setLargeMasterSyncV3CriticalOperation('PAYMENT',false);throw error;}))!==JSON.stringify(offlineTableFiscalContextRef.current)){offlineTablePaymentFenceRef.current=false;setLargeMasterSyncV3CriticalOperation('PAYMENT',false);throw Error('OFFLINE_FISCAL_TABLE_SOURCE_CHANGED');}
      const trackingSelections=dispatchPreparation?[]:processedCart.flatMap(line=>line.trackingData||[]);
      let trackingEffectPossible=false;
      if(trackingSelections.length){
        if(!durableOutboxRepository.isSupported()||!dbAdapter.prepareTrackingCheckout||!dbAdapter.fenceTrackingCheckout)throw Error('TRACKING_NATIVE_AUTHORITY_REQUIRED');
        const previous=trackingCheckoutRef.current;
        const checkoutId=fiscalCheckoutRef.current?.checkoutId||previous?.checkoutId||createUuid();
        const transactionId=fiscalCheckoutRef.current?.transactionId||previous?.transactionId||createUuid();
        trackingCheckoutRef.current={checkoutId,transactionId,operationId:checkoutId,...(previous?.effectAt?{effectAt:previous.effectAt}:{})};
        if(previous?.paymentIds?.some(id=>!paymentIds.includes(id)))throw Error('TRACKING_PAYMENT_RECONCILIATION_REQUIRED');
        await dbAdapter.prepareTrackingCheckout(checkoutId,trackingSelections,trackingLocalScope(),{transactionId,cartIdentity:currentTrackingCartIdentity()});
      }
      let offlineEffectPossible=fiscalCheckoutRef.current?.phase==='EFFECT_POSSIBLE';
      // Intermediate table installment (no fiscal checkout): prepare a native part proof
      // before the gateway so the provider intent is fenced against the parked ticket.
      let tablePart: {ticketId:string;receiptId:string;operationId:string;planFingerprint:string}|undefined;
      if(isIntermediateFractionPayment&&nextPaymentFractionPart&&activePaymentFraction&&activeTable?.currentOrderId){
         const proof=createPaymentFractionPartProof();
         paymentFractionPartProofRef.current=proof;
         const fingerprint=paymentFractionPlanFingerprint(activePaymentFraction);
         const ticketId=String(activeTable.currentOrderId);
         const preparedTickets=parkedTicketsRef.current.map(ticket=>String(ticket.id)===ticketId?{...ticket,paymentFraction:{...activePaymentFraction,parts:activePaymentFraction.parts.map(part=>part.index===nextPaymentFractionPart.index?{...part,...proof,effectPhase:'PREPARED' as const,planFingerprint:fingerprint}:part)}}:ticket);
         parkedTicketsRef.current=preparedTickets;
         await Promise.resolve(onUpdateParkedTicketsRef.current(preparedTickets));
         tablePart={ticketId,receiptId:proof.receiptId,operationId:proof.operationId,planFingerprint:fingerprint};
      }
      return Object.assign(async () => {
        try {
          if (preparedOrdinaryCheckout && !preparedOrdinaryCheckout.localTenderDraft && !offlineEffectPossible) {
             await retireInterruptedOrdinaryFiscalSale(preparedOrdinaryCheckout);
          }
          if (dispatchCheckoutRef.current && !dispatchCheckoutRef.current.effectPossible) {
            const pending = dispatchCheckoutRef.current;
            if (fiscalCheckoutRef.current) {
              const released = await fiscalWorkflowV2Client.cancelUnreconcilableAttempt({ cartIdentity: currentFiscalCheckoutCartIdentity() });
              if (!released.cancelled) throw Error('DISPATCH_CHECKOUT_RECONCILIATION_REQUIRED');
              fiscalCheckoutRef.current = null;
              fiscalCheckoutOperationRef.current = null;
            }
            await dbAdapter.abandonDispatchPrecharge?.(pending.checkoutId);
            if (dispatchCheckoutRef.current?.checkoutId === pending.checkoutId) dispatchCheckoutRef.current = null;
          }
          if (trackingSelections.length && !trackingEffectPossible && trackingCheckoutRef.current) {
            const abandoned = trackingCheckoutRef.current.checkoutId;
            await dbAdapter.abandonTrackingCheckout?.(abandoned);
            if (trackingCheckoutRef.current?.checkoutId === abandoned) trackingCheckoutRef.current = null;
          }
        } finally {
          if (offlineFiscalCheckout && !offlineEffectPossible) offlineTablePaymentFenceRef.current = false;
          setLargeMasterSyncV3CriticalOperation('PAYMENT', false);
        }
      },{
        ...(recoveredLocalPayments ? { recoveryPayments: recoveredLocalPayments, reusesLocalPaymentSnapshot: storedLocalConfirmation } : {}),
        ...(preparedOrdinaryCheckout && ['E31', 'E32'].includes(preparedOrdinaryCheckout.allocation!.ncfType)
           && cartTip === 0 && voluntaryTip === 0
           && !processedCart.some(line => line.isReturnLine || line.recipeDetails?.length || line.inventoryPresentation !== undefined) ? {
          confirmLocalPayment: async (draft: Transaction, confirm: LocalPaymentConfirmation) => {
             const checkout = preparedOrdinaryCheckout;
             if (!matchesLiveOrdinaryFiscalAttempt(checkout) || checkout.phase !== 'PREPARED'
                || draft.id !== checkout.transactionId || draft.fiscalWorkflowCheckoutId !== checkout.checkoutId
                || draft.ncf !== checkout.allocation!.ncf) throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
             const confirmedPayments = localTenderSnapshot(draft.payments);
             if (!confirmedPayments) throw Error('PAYMENT_CONFIRM_CONTEXT_CHANGED');
             await fiscalWorkflowV2Client.prepareLocalPaymentConfirmation(checkout, confirmedPayments);
             if (!matchesLiveOrdinaryFiscalAttempt(checkout)) throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
             if (!await confirm(() => { offlineEffectPossible = true; })) {
                setRetainedOfflineCash(confirmedPayments);
                return false;
             }
             if (!matchesLiveOrdinaryFiscalAttempt(checkout)) throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
             await fiscalWorkflowV2Client.recordLocalPayments(checkout, confirmedPayments);
             if (!matchesLiveOrdinaryFiscalAttempt(checkout)) throw Error('FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED');
             setRetainedOfflineCash(confirmedPayments);
             return true;
          },
        } : {}),...(dispatchCheckoutRef.current?{recoveryPayments:dispatchCheckoutRef.current.recoveryPayments,preparePaymentEffects:async(payments:PaymentEntry[])=>{const retained=dispatchCheckoutRef.current!;const bytes=dispatchPaymentIntents(payments);const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(bytes))),n=>n.toString(16).padStart(2,'0')).join('');await dbAdapter.markDispatchEffectPossible!(retained.checkoutId,digest,payments);retained.effectPossible=true;if(fiscalCheckoutRef.current)for(const payment of payments)await fiscalWorkflowV2Client.recordPayment(fiscalCheckoutRef.current,payment.id);}}:{}),...(fiscalCheckoutRef.current?{futureCheckout:{checkoutId:fiscalCheckoutRef.current.checkoutId,transactionId:fiscalCheckoutRef.current.transactionId,operationId:fiscalCheckoutRef.current.operationId}}:trackingCheckoutRef.current?{futureCheckout:trackingCheckoutRef.current}:dispatchCheckoutRef.current?{futureCheckout:{checkoutId:dispatchCheckoutRef.current.checkoutId,transactionId:dispatchCheckoutRef.current.transactionId}}:{}),...(tablePart?{tablePart}:{}),recordPaymentEffect:async(paymentId:string,evidence?:OfflineFiscalPaymentEvidence)=>{if(trackingSelections.length&&trackingCheckoutRef.current){const effectAt=await dbAdapter.fenceTrackingCheckout!(trackingCheckoutRef.current.checkoutId,paymentId);trackingCheckoutRef.current.effectAt=new Date(effectAt).toISOString();trackingEffectPossible=true;}if(fiscalCheckoutRef.current){const mark=fiscalCheckoutRef.current;const plainAllocation=mark.allocation&&!mark.fiscalSaleContext&&!dispatchCheckout&&!trackingSelections.length;await fiscalWorkflowV2Client.recordPayment(mark,paymentId,plainAllocation?evidence:undefined);offlineEffectPossible=true;}if(tablePart){const fencedTickets=parkedTicketsRef.current.map(ticket=>String(ticket.id)===tablePart!.ticketId?{...ticket,paymentFraction:{...(ticket.paymentFraction||activePaymentFraction!),parts:(ticket.paymentFraction||activePaymentFraction!).parts.map(part=>part.receiptId===tablePart!.receiptId?{...part,effectPhase:'EFFECT_POSSIBLE' as const,paymentIDs:[...(part.paymentIDs||[]).filter(id=>id!==paymentId),paymentId]}:part)}}:ticket);parkedTicketsRef.current=fencedTickets;await Promise.resolve(onUpdateParkedTicketsRef.current(fencedTickets));}}});
   };

   const startCheckoutInteraction = (inputTimeStamp?: number) => {
      const trace = beginDestinationInteraction('CHECKOUT_OPEN', inputTimeStamp, checkoutTraceRef.current);
      checkoutTraceRef.current = trace;
      return trace;
   };

   // Each caller keeps its own trace across the existing session warning and
   // supervisor awaits. A render of either warning is not the payment modal.
   const requestCheckout = (inputTimeStamp: number, validateFiscal: boolean) => {
      const trace = startCheckoutInteraction(inputTimeStamp);
      return proceedToCheckout(trace,validateFiscal);
   };

   const persistProductionRoutingAssignments = async (
      assignments: Record<string, string>,
      sourceProducts: Product[],
   ): Promise<Product[]> => {
      const { products: nextProducts, updatedProducts } = applyProductionAreaAssignments(sourceProducts, assignments);
      if (updatedProducts.length === 0) return nextProducts;

      await db.save('products' as any, nextProducts);
      onUpdateProducts(nextProducts);
      window.dispatchEvent(new CustomEvent('productsUpdated'));

      updatedProducts.forEach((product) => {
         void syncManager.broadcastProductRoutingChange(product).catch((error) => {
            console.warn('[PRODUCTION_ROUTING] La ruta quedó guardada localmente; no se pudo publicarla todavía', {
               productId: product.id,
               error: error instanceof Error ? error.message : String(error),
            });
         });
      });

      console.info('[PRODUCTION_ROUTING] Rutas guardadas', {
         productCount: updatedProducts.length,
         source: isClientTerminalMode() ? 'POS_CLIENT' : 'POS_LOCAL_OR_MASTER',
      });
      return nextProducts;
   };

   const handleDispatchCommand = async (
      origin: 'manual' | 'table_exit' = 'manual',
      options: { backgroundTableExit?: boolean } = {},
   ): Promise<ProductionDispatchOutcome> => {
      if (cart.length === 0) return 'CONTINUE_WITHOUT_DISPATCH';

      const newItems = cart.filter(item => !item.dispatched);
      if (newItems.length === 0) {
         if (origin === 'manual') alert("Todos los ítems ya han sido enviados.");
         return 'CONTINUE_WITHOUT_DISPATCH';
      }

      const orderId = activeTable?.currentOrderId || `P-${Date.now()}`;
      const orderNumber = readCartOrderNumber(cart) || reserveNextOrderNumber();
      const displayOrderRef = orderNumber || activeTableContext.compactLabel || orderId;

      try {
         const readProductionRoutingCatalogs = async () => {
            const [configuredAreas, configuredProducts] = await Promise.all([
               db.get('productionAreas' as any).catch(() => []),
               db.get('products' as any).catch(() => []),
            ]);
            const productionAreas: ProductionAreaConfig[] = Array.isArray(configuredAreas) ? configuredAreas : [];
            const productionProducts: Product[] = Array.isArray(configuredProducts) ? configuredProducts : [];
            return {
               productionAreas,
               productionProductCount: productionProducts.length,
               areaById: new Map(productionAreas.map(area => [String(area.id), area])),
               resolveAreaForDispatch: buildProductionAreaResolver(productionAreas, productionProducts),
            };
         };

         let routingCatalogs = await readProductionRoutingCatalogs();

         const groupItemsByProductionArea = () => {
            const grouped: Record<string, { area: ProductionAreaConfig, title: string, items: CartItem[] }> = {};
            newItems.forEach(item => {
               const areaId = routingCatalogs.resolveAreaForDispatch(item);
               if (!areaId) return;

               const configuredArea = routingCatalogs.areaById.get(areaId);
               if (!configuredArea) {
                  console.warn('[KDS] Producto con centro de producción no configurado en POS:', {
                     itemId: item.id,
                     itemName: item.name,
                     areaId,
                  });
                  return;
               }

               if (!grouped[areaId]) {
                  grouped[areaId] = {
                     area: configuredArea,
                     title: configuredArea.nombre || areaId,
                     items: []
                  };
               }
               grouped[areaId].items.push(item);
            });
            return grouped;
         };

         // 1. Group only routed items by production area for separate tickets/KDS screens.
         const dispatchMetaByCartId = new Map<string, KdsDispatchMeta>();
         let areas = groupItemsByProductionArea();
         let areaEntries = Object.entries(areas);

         const countUnresolvedProductionRoutes = () => newItems.reduce((count, item) => {
            const areaId = routingCatalogs.resolveAreaForDispatch(item);
            return count + (areaId && routingCatalogs.areaById.has(areaId) ? 0 : 1);
         }, 0);

         // The LAN Master owns production centers and product routing. A client may
         // already have a non-empty sales catalog while those routing fields are
         // stale, so product-count checks cannot be used to decide whether to heal.
         // Refresh only on an unresolved dispatch; the normal table flow remains
         // local and does not add periodic network work.
         const unresolvedRouteCount = countUnresolvedProductionRoutes();
         if (shouldRefreshClientProductionRouting({
            isClientTerminal: isClientTerminalMode(),
            pendingItemCount: newItems.length,
            unresolvedRouteCount,
         })) {
            try {
               console.info('[PRODUCTION_ROUTING] Recuperando rutas autoritativas desde la Master', {
                  origin,
                  pendingItemCount: newItems.length,
                  unresolvedRouteCount,
                  localProductionAreaCount: routingCatalogs.productionAreas.length,
                  localProductCount: routingCatalogs.productionProductCount,
               });
               await syncManager.pullProductionRoutingFromLinkedMaster();
               routingCatalogs = await readProductionRoutingCatalogs();
               areas = groupItemsByProductionArea();
               areaEntries = Object.entries(areas);
               console.info('[PRODUCTION_ROUTING] Rutas autoritativas recuperadas', {
                  productionAreaCount: routingCatalogs.productionAreas.length,
                  productCount: routingCatalogs.productionProductCount,
                  unresolvedRouteCount: countUnresolvedProductionRoutes(),
               });
            } catch (routingRefreshError) {
               console.warn('[KDS] No se pudo recuperar el enrutamiento de producción desde la Master:', routingRefreshError);
            }
         }

         const productByKey = new Map<string, Product>();
         const refreshedProducts = await db.get('products' as any).catch(() => []) as Product[];
         (Array.isArray(refreshedProducts) ? refreshedProducts : []).forEach((product) => {
            collectKdsProductKeys(product).forEach(key => {
               if (!productByKey.has(key)) productByKey.set(key, product);
            });
         });

         const unassignedByProductId = new Map<string, ProductionRoutingPromptItem>();
         newItems.forEach((item) => {
            const resolvedAreaId = routingCatalogs.resolveAreaForDispatch(item);
            if (resolvedAreaId && routingCatalogs.areaById.has(resolvedAreaId)) return;

            const catalogProduct = collectKdsProductKeys(item)
               .map(key => productByKey.get(key))
               .find(Boolean);
            const productId = String(catalogProduct?.id || item.id || '').trim();
            if (!productId) return;
            const current = unassignedByProductId.get(productId);
            unassignedByProductId.set(productId, {
               id: productId,
               name: String(catalogProduct?.name || item.name || 'Artículo'),
               quantity: Number(current?.quantity || 0) + Number(item.quantity || 0),
            });
         });

         const routingStrategy = selectProductionRoutingStrategy({
            productionAreaCount: routingCatalogs.productionAreas.length,
            pendingItemCount: newItems.length,
            unassignedItemCount: unassignedByProductId.size,
         });

         if (routingStrategy === 'NO_PRODUCTION_AREAS') {
            console.info('[PRODUCTION_ROUTING] Salida sin envío: POS sin centros de producción', { origin });
            return 'CONTINUE_WITHOUT_DISPATCH';
         }

         if (routingStrategy === 'PROMPT_ASSIGNMENT') {
            const decision = await requestProductionRoutingDecision({
               items: Array.from(unassignedByProductId.values()),
               areas: routingCatalogs.productionAreas.map(area => ({
                  id: String(area.id),
                  name: String(area.nombre || area.name || area.id),
               })),
            });

            if (decision.kind === 'CANCEL') return 'CANCELLED';
            if (decision.kind === 'ASSIGN') {
               const nextProducts = await persistProductionRoutingAssignments(
                  decision.assignments,
                  Array.isArray(refreshedProducts) ? refreshedProducts : [],
               );
               const assignedResolver = buildProductionAreaResolver(
                  routingCatalogs.productionAreas,
                  nextProducts,
               );
               routingCatalogs = {
                  ...routingCatalogs,
                  resolveAreaForDispatch: (item: any) => {
                     const productId = collectKdsProductKeys(item)
                        .map(key => productByKey.get(key)?.id)
                        .find(Boolean);
                     const assignedAreaId = productId ? decision.assignments[String(productId)] : undefined;
                     return assignedAreaId || assignedResolver(item);
                  },
               };
            }

            areas = groupItemsByProductionArea();
            areaEntries = Object.entries(areas);
         }

         if (areaEntries.length === 0) {
            return 'CONTINUE_WITHOUT_DISPATCH';
         }

         let printedCount = 0;
         let sentKdsCount = 0;
         let queuedKdsCount = 0;
         const dispatchedCartIds = new Set<string>();
         const queuedCartIds = new Set<string>();
         const sentCartIds = new Set<string>();
         const activeTableRoom = activeTable?.roomId ? rooms?.find(room => room.id === activeTable.roomId) : undefined;
         const kdsTablePayload = activeTable ? {
            id: activeTable.id,
            name: activeTable.name || activeTable.nombre,
            displayLabel: activeTableContext.compactLabel || null,
            roomId: activeTable.roomId || null,
            roomName: activeTableRoom?.name || activeTableRoom?.nombre || null,
            guests: activeTable.guests || activeTable.capacity || null,
         } : null;

         // 2. Print and/or send to KDS per configured area.
         for (const [areaId, areaData] of Object.entries(areas)) {
            const { mode, shouldPrint, shouldSendKds } = resolveProductionOutputTargets(areaData.area.modo_salida);

            if (shouldPrint) {
               try {
                  const printed = await printComanda(config, {
                     items: areaData.items,
                     table: activeTable
                        ? ({ ...activeTable, tableDisplayLabel: activeTableContext.compactLabel } as any)
                        : undefined,
                     orderNumber,
                     customerName: selectedCustomer?.name,
                     areaTitle: areaData.title,
                     productionAreaId: areaId,
                     printerId: areaData.area.printer_id || areaData.area.printerId
                  });
                  if (printed) {
                     printedCount += 1;
                  } else {
                     console.warn('[PRODUCTION] La impresora no confirmó la comanda; se continuará con las demás salidas.', {
                        areaId,
                        mode,
                     });
                  }
               } catch (printError) {
                  console.error('[PRODUCTION] Falló la impresión de comanda; se continuará con KDS.', {
                     areaId,
                     mode,
                     error: printError,
                  });
               }
            }

            if (shouldSendKds) {
               const kdsBaseUrl = resolveKdsBaseUrl(areaData.area, config);
               const kdsItems = buildProductionDispatchItems(areaData.items, areaId);
               const areaTotal = areaData.items.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 0)), 0);
               const warningMinutes = normalizeKdsMinutes(areaData.area.kds_warning_minutes, 10);
               const criticalMinutes = Math.max(
                  warningMinutes + 1,
                  normalizeKdsMinutes(areaData.area.kds_critical_minutes, 20)
               );
               const kdsPayload = {
                  orderId,
                  displayId: displayOrderRef,
                  orderNumber,
                  date: new Date().toISOString(),
                  terminalId: activeTerminalId,
                  sourceTerminal: {
                     id: activeTerminalId,
                     code: activeTerminalConfig?.stationNumber || activeTerminalConfig?.erpBinding?.stationNumber || terminalDisplayLabel,
                     name: activeTerminalConfig?.terminalName || activeTerminalConfig?.erpBinding?.terminalName || terminalDisplayLabel,
                  },
                  userName: currentUser.name,
                  customerName: selectedCustomer?.name || 'Cliente General',
                  table: kdsTablePayload,
                  area: {
                     id: areaId,
                     name: areaData.title,
                     targetTerminalId: areaData.area.target_terminal_id || null,
                     targetTerminalName: areaData.area.target_terminal_name || areaData.title,
                     warningMinutes,
                     criticalMinutes,
                  },
                  kdsTiming: {
                     warningMinutes,
                     criticalMinutes,
                  },
                  items: kdsItems,
                  total: areaTotal,
               };

               const intent = createProductionDispatchIntent({
                  kdsBaseUrl,
                  cartIds: areaData.items.map(getCartDispatchKey),
                  payload: kdsPayload,
               });
               const dispatchResult = await dispatchProductionOrder(intent, {
                  update: 'KDS_ORDER_UPDATE',
                  dispatch: 'KDS_ORDER_DISPATCH',
               });
               if (dispatchResult.status === 'SENT') {
                  sentKdsCount += 1;
                  areaData.items.forEach(item => sentCartIds.add(getCartDispatchKey(item)));
               } else {
                  queuedKdsCount += 1;
                  areaData.items.forEach(item => queuedCartIds.add(getCartDispatchKey(item)));
                  console.warn('[KDS] Comanda conservada para reintento:', dispatchResult.error);
               }
            }

            areaData.items.forEach((item, index) => {
               const key = getCartDispatchKey(item);
               dispatchedCartIds.add(key);
               dispatchMetaByCartId.set(key, {
                  areaId,
                  orderId,
                  itemIds: buildKdsItemIds(orderId, areaId, item, index),
               });
            });
         }

         // 3. Mark items as dispatched in state
         const updatedCart = cart.map(item => {
            const key = getCartDispatchKey(item);
            const dispatchMeta = dispatchMetaByCartId.get(key);
            return dispatchedCartIds.has(key) ? {
               ...item,
               ...(dispatchMeta?.orderId ? { orderNumber: orderNumber || item.orderNumber } : {}),
               ...(activeTableContext.compactLabel ? { tableDisplayLabel: activeTableContext.compactLabel } : {}),
               ...(activeTableContext.roomLabel ? { tableRoomLabel: activeTableContext.roomLabel } : {}),
               dispatched: true,
               kdsStatus: queuedCartIds.has(key) && !sentCartIds.has(key) ? 'PENDIENTE' : 'ENVIADO',
               ...(queuedCartIds.has(key) && !sentCartIds.has(key) ? { kdsQueuedAt: new Date().toISOString() } : {}),
               kdsOrderId: dispatchMeta?.orderId,
               kdsAreaId: dispatchMeta?.areaId,
               kdsItemIds: dispatchMeta?.itemIds,
               production_area_id: dispatchMeta?.areaId || resolveProductionAreaId(item) || undefined,
               ...(item.restaurantConfig ? {
                  restaurantConfig: {
                     ...item.restaurantConfig,
                     production_area_id: dispatchMeta?.areaId || item.restaurantConfig.production_area_id || undefined,
                  },
               } : {}),
            } : item;
         });
         if (!options.backgroundTableExit) onUpdateCart(updatedCart);

         // 4. Save state to DB (Parking)
         if (activeTable) {
            if (options.backgroundTableExit) {
               // The map may already be visible and another table may be opened
               // while production I/O completes. Update only the captured order;
               // never write this result back into the live cart.
               const liveTickets = parkedTicketsRef.current;
               const activeOrderId = String(activeTable.currentOrderId || orderId);
               const currentTicket = liveTickets.find(ticket => String(ticket.id) === activeOrderId);
               if (currentTicket) {
                  const dispatchedTicket = {
                     ...currentTicket,
                     items: updatedCart,
                     total: updatedCart.reduce(
                        (sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0),
                        0,
                     ),
                  };
                  const nextTickets = liveTickets.map(ticket =>
                     String(ticket.id) === activeOrderId ? dispatchedTicket : ticket
                  );
                  parkedTicketsRef.current = nextTickets;
                  await Promise.resolve(onUpdateParkedTickets(nextTickets, { reason: 'explicit' }));
               }
            } else {
               await handleParkCurrentTicket(undefined, updatedCart);
            }
         }

         const parts = [
            printedCount > 0 ? `${printedCount} ticket(s)` : '',
            sentKdsCount > 0 ? `${sentKdsCount} KDS` : '',
            queuedKdsCount > 0 ? `${queuedKdsCount} KDS pendiente(s)` : '',
         ].filter(Boolean);
         setSuccessToast(parts.length > 0 ? `Comanda procesada: ${parts.join(' · ')}` : 'Comanda procesada');
         return 'DISPATCHED';

      } catch (e) {
         console.error("Dispatch error:", e);
         alert("Error al procesar el envío a cocina");
         return 'CANCELLED';
      }
   };

   const handleReturnDispatchedCartItem = async (item: CartItem) => {
      if (blockRecoveredUberOrderMutation('devolver el artículo enviado a cocina')) return;
      if (!item.dispatched) {
         await updateCartItem(null, item.cartId);
         return;
      }
      if (isKdsReturnedCartItem(item)) {
         alert('Este artículo ya fue marcado como devuelto en cocina.');
         return;
      }

      const authorized = await requestApproval({
         permission: 'POS_VOID_ITEM',
         actionDescription: 'Devolver artículo enviado al KDS',
         context: {
            itemId: item.cartId,
            ticketId: item.kdsOrderId || activeTable?.currentOrderId,
            reason: 'Devolución de artículo enviado al KDS'
         }
      });
      if (!authorized) return;

      const confirmed = await clicConfirm(`¿Marcar "${item.name}" como devuelto en cocina? El plato no debe prepararse y la línea quedará en el ticket como auditoría.`);
      if (!confirmed) return;

      try {
         const configuredAreas = await db.get('productionAreas' as any).catch(() => []) as any;
         const productionAreas: ProductionAreaConfig[] = Array.isArray(configuredAreas) ? configuredAreas : [];
         const configuredProducts = await db.get('products' as any).catch(() => []) as any;
         const productionProducts: Product[] = Array.isArray(configuredProducts) ? configuredProducts : [];
         const areaById = new Map(productionAreas.map(area => [String(area.id), area]));
         const resolveAreaForDispatch = buildProductionAreaResolver(productionAreas, productionProducts);
         const areaId = String(item.kdsAreaId || resolveAreaForDispatch(item) || '').trim();
         const area = areaById.get(areaId);
         const orderId = String(item.kdsOrderId || activeTable?.currentOrderId || '').trim();

         if (!orderId || !area) {
            alert('No se pudo ubicar la orden o el centro de producción para devolver este artículo en cocina.');
            return;
         }

         const kdsBaseUrl = resolveKdsBaseUrl(area, config);
         if (!kdsBaseUrl) {
            alert('El centro de producción no tiene ruta KDS disponible. Configura la IP/terminal antes de devolver en cocina.');
            return;
         }

         const kdsReturnReceipt = await postJournaledKdsJson(`${kdsBaseUrl}/api/cocina/cambiar-estado`, {
            orden_id: orderId,
            item_id: item.kdsItemIds?.[0],
            item_ids: item.kdsItemIds || [],
            cart_id: item.cartId,
            producto_id: item.id,
            nuevo_estado: 'DEVUELTO',
         }, 'KDS_ITEM_RETURN');

         const returnedAt = new Date().toISOString();
         const newCart = cart.map((cartItem) => {
            if (cartItem.cartId !== item.cartId) return cartItem;
            return {
               ...cartItem,
               price: 0,
               kdsOriginalPrice: cartItem.kdsOriginalPrice ?? cartItem.price,
               kdsStatus: 'DEVUELTO',
               kdsReturnedAt: returnedAt,
               voidedByKdsReturn: true,
               returnReason: 'Devuelto en cocina',
            };
         });
         onUpdateCart(newCart);

         if (activeTable && onUpdateParkedTickets) {
            const ticketId = activeTable.currentOrderId;
            const total = newCart.reduce((sum, cartItem) => sum + (Number(cartItem.price || 0) * Number(cartItem.quantity || 0)), 0);
            await Promise.resolve(onUpdateParkedTickets(parkedTickets.map(ticket => ticket.id === ticketId ? { ...ticket, items: newCart, total } : ticket)));
         }

         const returnReference = `KDS:return:${orderId}:${item.cartId}`;
         await kdsReturnReceipt.completeAfterDurableCommit(returnReference, () =>
            persistLegacyLanMutationCompletion(kdsReturnReceipt.correlationId, returnReference, kdsReturnReceipt.response.status)
         );

         setSuccessToast(`Artículo devuelto en cocina: ${item.name}`);
      } catch (error: any) {
         console.error('[KDS] No se pudo marcar artículo como devuelto:', error);
         alert(`No se pudo marcar el artículo como devuelto en cocina: ${error?.message || 'error desconocido'}`);
      }
   };

   const handlePrintPrecuenta = async () => {
      if (cart.length === 0) return;
      setSuccessToast('Generando subtotal...');
      try {
         const printed = await printPrecuenta(config, {
            items: processedCart.filter(item => Number(item.quantity || 0) > 0),
            subtotal: cartSubtotal,
            discountTotal: discountAmount,
            discountType: globalDiscount.type,
            discountValue: globalDiscount.value,
            taxTotal: cartTax,
            finalTotal: cartTotal,
            table: activeTable,
            customerName: effectiveSelectedCustomer?.name,
            terminalId,
            orderNumber: readCartOrderNumber(cart),
            tableDisplayLabel: activeTableContext.compactLabel || activeTableContext.tableLabel,
         });

         if (printed) {
            const subtotalizedAt = new Date().toISOString();
            const nextCart = cart.map(item => ({
               ...item,
               subtotalizedAt: item.subtotalizedAt || subtotalizedAt,
               subtotalizedBy: item.subtotalizedBy || currentUser?.name || currentUser?.id || 'POS'
            }));
            onUpdateCart(nextCart);
            const activeOrderId = String(activeTable?.currentOrderId || '').trim();
            if (activeOrderId) {
               const nextTickets = parkedTickets.map(ticket => String(ticket.id) === activeOrderId
                  ? { ...ticket, items: nextCart }
                  : ticket
               );
               parkedTicketsRef.current = nextTickets;
               await Promise.resolve(onUpdateParkedTickets(nextTickets));
            }
            setSuccessToast('Subtotal enviado a impresora. Esta cuenta requiere autorización para modificarse.');
            return;
         }

         setSuccessToast(null);
         setErrorToast('No se pudo imprimir la precuenta. Verifica la impresora de ticket.');
         window.setTimeout(() => setErrorToast(null), 3000);
      } catch (error) {
         console.error('Error imprimiendo precuenta:', error);
         setSuccessToast(null);
         setErrorToast('No se pudo imprimir la precuenta.');
         window.setTimeout(() => setErrorToast(null), 3000);
      }
   };

   const openReservationModal = () => {
      if (blockRecoveredUberOrderMutation('convertirlo en reserva')) return;

      const formatDateForInput = (value?: string) => {
         if (!value) return '';
         const d = new Date(value);
         if (Number.isNaN(d.getTime())) return '';
         const yyyy = d.getFullYear();
         const mm = String(d.getMonth() + 1).padStart(2, '0');
         const dd = String(d.getDate()).padStart(2, '0');
         return `${yyyy}-${mm}-${dd}`;
      };
      const today = new Date().toISOString().slice(0, 10);
      if (editableRecoveredReservation) {
         setReservationCustomerId(editableRecoveredReservation.customerId || selectedCustomer?.id || '');
         setReservationAdvanceInput(String(editableRecoveredReservation.balancePaid || 0));
         setReservationDeliveryDate(formatDateForInput(editableRecoveredReservation.deliveryDate) || today);
      } else {
         setReservationCustomerId(selectedCustomer?.id || '');
         setReservationAdvanceInput('0');
         setReservationDeliveryDate(today);
      }
      setShowReservationModal(true);
   };

   const releaseActiveEmptyTable = async (options: { silent?: boolean; force?: boolean } = {}): Promise<boolean> => {
      if (!activeTable || (!options.force && cart.length > 0)) return false;

      const tableToRelease = activeTable;
      cancelTicketAutoSync();
      let ticketSync: Promise<void> = Promise.resolve();

      if (tableToRelease.currentOrderId) {
         const releasedOrderId = String(tableToRelease.currentOrderId);
         const releasedTableId = String(tableToRelease.id ?? '');
         closedTableOrderIdsRef.current.add(releasedOrderId);
         const remaining = parkedTicketsRef.current.filter(p => {
            const isReleasedOrder = String(p.id) === releasedOrderId;
            return !isReleasedOrder;
         });
         parkedTicketsRef.current = remaining;
         // El journal local se escribe de forma síncrona dentro del callback;
         // SQLite/Outbox continúan en su cola sin bloquear el regreso al mapa.
         try {
            ticketSync = Promise.resolve(onUpdateParkedTicketsRef.current(remaining));
         } catch (error) {
            ticketSync = Promise.reject(error);
         }
         void Promise.resolve(onTableOrderClosedRef.current?.(tableToRelease, tableToRelease.currentOrderId, remaining));
         if (remaining.some(ticket => parkedTicketBelongsToTable(ticket, releasedTableId))) {
            void ticketSync.catch(() => {
               setErrorToast('No se pudo confirmar con la Master. La liberación quedó pendiente localmente.');
               window.setTimeout(() => setErrorToast(null), 3500);
            });
            recordCheckoutDiagnostic('CART_CLEAR_REQUEST', { items: cart, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, reason: 'POS_CLEAR_08' });
            onUpdateCart([]);
            onSelectCustomer(null);
            setActiveRecoveredReservation(null);
      setActiveV3Reservation(null);
            if (onClearActiveTable) onClearActiveTable();
            if (!options.silent) {
               setSuccessToast(tableToRelease.shape === 'BAR'
                  ? 'Minuta liberada. La barra sigue abierta.'
                  : 'Cuenta liberada. La mesa conserva cuentas pendientes.');
            }
            return true;
         }
      } else {
         void Promise.resolve(onTableOrderClosedRef.current?.(tableToRelease, undefined, parkedTicketsRef.current));
      }

      recordCheckoutDiagnostic('CART_CLEAR_REQUEST', { items: cart, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, reason: 'POS_CLEAR_09' });
      onUpdateCart([]);
      onSelectCustomer(null);
      setActiveRecoveredReservation(null);
      setActiveV3Reservation(null);
      if (onClearActiveTable) onClearActiveTable();
      if (!options.silent) {
         setSuccessToast('Mesa liberada (sin productos)');
      }

      void (async () => {
         if (!tableToRelease.currentOrderId) return;
         // The native parked-ticket write and the explicit table release both
         // mutate the same restaurant revision. Complete the queued write
         // before releasing; a failed write can still be resolved by the
         // conditional release of this exact order.
         try {
            await ticketSync;
         } catch (error) {
            console.warn('No se pudo confirmar el ticket antes de liberar la mesa:', error);
         }
         let releaseEndpoint: string;
         try { releaseEndpoint = await resolveValidatedOperationalApiUrl('/api/mesas/liberar'); }
         catch (error) {
            console.warn('No se pudo validar la master para liberar mesa:', error);
            setErrorToast('No se pudo confirmar con la Master. La liberación quedó pendiente localmente.');
            window.setTimeout(() => setErrorToast(null), 3500);
            return;
         }
         try {
            const releaseRes = await dispatchLegacyLanMutation<any>({
               url: releaseEndpoint,
               method: 'POST',
               headers: { 'Content-Type': 'application/json' },
               body: JSON.stringify({ tableId: tableToRelease.id, expectedOrderId: String(tableToRelease.currentOrderId || '') }),
               timeoutMs: 2500,
               operation: 'POS_TABLE_RELEASE_EMPTY',
               validateResponse: validateLegacySuccessResponse,
            });
            const releaseData = releaseRes.data;

            if (!releaseRes.response.ok || (releaseData && releaseData.success === false)) {
               throw new Error(releaseData?.message || `HTTP ${releaseRes.response.status}`);
            }
            await releaseRes.completeAfterDurableCommit(`POSInterface:release-empty:${tableToRelease.id}`, () =>
               persistLegacyLanMutationCompletion(releaseRes.correlationId, `POSInterface:release-empty:${tableToRelease.id}`, releaseRes.response.status)
            );
         } catch (error) {
            console.warn('No se pudo confirmar la liberacion de mesa en servidor:', error);
            setErrorToast('No se pudo confirmar con la Master. La liberación quedó pendiente localmente.');
            window.setTimeout(() => setErrorToast(null), 3500);
         }
      })();

      return true;
   };

   const handleParkCurrentTicket = async (aliasInput?: string, cartOverride?: CartItem[]) => {
      if (blockRecoveredUberOrderMutation('guardarlo como ticket en espera')) return;
      const ticketItems = cartOverride || cart;
      if (ticketItems.length === 0) return;
      const parkedTicketId = activeTable?.currentOrderId || activeDirectV3TicketId
         || (!activeTable && getDirectSaleDraftId?.()) || `P-${Date.now()}`;
      const existingParked = (Array.isArray(parkedTickets) ? parkedTickets : []).find((ticket) => ticket.id === parkedTicketId);
      const normalizedAlias = aliasInput === undefined
         ? existingParked?.alias
         : (aliasInput.trim() || undefined);
      const ticketTotal = ticketItems.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 0)), 0);
      const resolvedTicketTotal = cartOverride ? Math.max(0, ticketTotal - discountAmount) : cartTotal;
      const newParked: ParkedTicket = {
         id: parkedTicketId,
         name: buildParkedTicketName(),
         alias: normalizedAlias,
         tableSellerId: existingParked?.tableSellerId || (activeTable ? getTableSellerId(parkedTicketsRef.current, String(activeTable.id)) : undefined),
         items: [...ticketItems],
         total: resolvedTicketTotal,
         discountAmount,
         discountType: globalDiscount.type,
         discountValue: globalDiscount.value,
         guests: activeTable?.guests ?? existingParked?.guests,
         customerId: selectedCustomer?.id,
         customerName: selectedCustomer?.name,
         customerSnapshot: selectedCustomer ? {
            name: selectedCustomer.name,
            taxId: selectedCustomer.taxId,
            address: selectedCustomer.address,
            phone: selectedCustomer.phone,
            email: selectedCustomer.email,
            isTaxExempt: selectedCustomer.isTaxExempt
         } : undefined,
         timestamp: existingParked?.timestamp || new Date().toISOString(),
         tableId: existingParked?.primaryTableId || activeTable?.id || existingParked?.tableId,
         primaryTableId: existingParked?.primaryTableId,
         joinedTableIds: existingParked?.joinedTableIds,
         orderNumber: readCartOrderNumber(ticketItems) || existingParked?.orderNumber,
         tableDisplayLabel: activeTableContext.compactLabel || existingParked?.tableDisplayLabel,
         tableRoomLabel: activeTableContext.roomLabel || existingParked?.tableRoomLabel,
         barTabId: existingParked?.barTabId || activeBarTabId || undefined,
         barTabName: existingParked?.barTabName || activeBarTabName || undefined,
         serviceType: effectiveOrderServiceType,
         paymentFraction: retainCurrentPaymentFractionPlan(existingParked?.paymentFraction, resolvedTicketTotal),
      };

      if (isDirectSaleParkedTicket(newParked) && !activeTable) {
         const directSaleOwnerId = getDirectSaleOwnerId?.();
         newParked.directSaleOwnerId = directSaleOwnerId !== undefined
            ? directSaleOwnerId
            : existingParked ? existingParked.directSaleOwnerId ?? null : currentUser.id;
      }

      // Remove existing if updating same ID
      const updatedTickets = [...(Array.isArray(parkedTickets) ? parkedTickets : []).filter(p => p.id !== newParked.id), newParked];
      cancelTicketAutoSync();
      try {
         if (activeDirectV3TicketId) await v3Operational?.updateRetainedTicket?.(activeDirectV3TicketId,newParked);
         await Promise.resolve(onUpdateParkedTickets(updatedTickets, { reason: 'explicit' }));
      } catch (error) {
         const syncErrorCode = error instanceof Error ? error.message.slice(0, 80) : 'ERROR_DESCONOCIDO';
         setErrorToast(`No se pudo confirmar con la Master (${syncErrorCode}). Los cambios siguen guardados localmente.`);
         window.setTimeout(() => setErrorToast(null), 3500);
         throw error;
      }
      closeParkAliasModal();

      if (activeTable) {
         await Promise.resolve(onTableOrderSaved?.(activeTable, newParked));

         if (onOpenTableMap) {
            await Promise.resolve(onOpenTableMap());
         } else if (onClearActiveTable) {
            onClearActiveTable();
         }
      }

      onUpdateCart([]); onSelectCustomer(null);
      setActiveRecoveredReservation(null);
      setActiveV3Reservation(null);
      setErrorToast(activeTable ? "Mesa Guardada" : "Ticket Guardado");
      setTimeout(() => setErrorToast(null), 2000);
      if (!activeTable) returnToTicketView();
   };

   const saveActiveTableOrderForMap = async () => {
      if (!activeTable || cart.length === 0) return;

      const parkedTicketId = activeTable.currentOrderId || `ORD-${Date.now()}`;
      const existingParked = (Array.isArray(parkedTickets) ? parkedTickets : []).find((ticket) => ticket.id === parkedTicketId);
      const tableName = activeTable.nombre || activeTable.name || 'Mesa';
      const tableOrder: ParkedTicket = {
         id: parkedTicketId,
         name: existingParked?.name || activeBarTabName || `Mesa: ${activeTableContext.compactLabel || tableName}`,
         alias: existingParked?.alias,
         tableSellerId: existingParked?.tableSellerId || getTableSellerId(parkedTicketsRef.current, String(activeTable.id)),
         items: [...cart],
         total: cartTotal,
         discountAmount,
         discountType: globalDiscount.type,
         discountValue: globalDiscount.value,
         guests: activeTable.guests,
         customerId: selectedCustomer?.id,
         customerName: selectedCustomer?.name,
         customerSnapshot: selectedCustomer ? {
            name: selectedCustomer.name,
            taxId: selectedCustomer.taxId,
            address: selectedCustomer.address,
            phone: selectedCustomer.phone,
            email: selectedCustomer.email,
            isTaxExempt: selectedCustomer.isTaxExempt
         } : undefined,
         timestamp: existingParked?.timestamp || new Date().toISOString(),
         tableId: existingParked?.primaryTableId || activeTable.id,
         primaryTableId: existingParked?.primaryTableId,
         joinedTableIds: existingParked?.joinedTableIds,
         orderNumber: readCartOrderNumber(cart) || existingParked?.orderNumber,
         tableDisplayLabel: activeTableContext.compactLabel || existingParked?.tableDisplayLabel,
         tableRoomLabel: activeTableContext.roomLabel || existingParked?.tableRoomLabel,
         barTabId: existingParked?.barTabId || activeBarTabId || undefined,
         barTabName: existingParked?.barTabName || activeBarTabName || undefined,
         serviceType: effectiveOrderServiceType,
         paymentFraction: retainCurrentPaymentFractionPlan(existingParked?.paymentFraction, cartTotal),
      };

      const updatedTickets = [
         ...(Array.isArray(parkedTickets) ? parkedTickets : []).filter(ticket => ticket.id !== tableOrder.id),
         tableOrder
      ];
      parkedTicketsRef.current = updatedTickets;
      cancelTicketAutoSync();
      try {
         await Promise.resolve(onUpdateParkedTickets(updatedTickets, { reason: 'explicit' }));
      } catch (error) {
         const syncErrorCode = error instanceof Error ? error.message.slice(0, 80) : 'ERROR_DESCONOCIDO';
         setErrorToast(`No se pudo confirmar con la Master (${syncErrorCode}). La mesa permanece abierta y pendiente.`);
         window.setTimeout(() => setErrorToast(null), 3500);
         throw error;
      }
      await Promise.resolve(onTableOrderSaved?.(activeTable, tableOrder));

      recordCheckoutDiagnostic('CART_CLEAR_REQUEST', { items: cart, tableId: activeTable?.id, orderId: activeTable?.currentOrderId, reason: 'POS_CLEAR_10' });
      onUpdateCart([]);
      onSelectCustomer(null);
      setActiveRecoveredReservation(null);
      setActiveV3Reservation(null);
      if (onClearActiveTable) onClearActiveTable();
   };

   const handleSendAndExit = async () => {
      if (blockRecoveredUberOrderMutation('enviarlo a espera')) return;

      // 1. If table is empty, auto-release to avoid ghost occupied tables.
      const releasedEmptyTable = await releaseActiveEmptyTable();

      // 2. Every table exit is also the production safety net. ORDER_TAKER uses
      // this path for "Guardar pedido", so parking first would synchronize the
      // ticket with Master without ever dispatching its fresh lines to kitchen.
      if (!releasedEmptyTable) {
         if (cart.some(item => !item.dispatched)) {
            const dispatchOutcome = await handleDispatchCommand('table_exit');
            // A successful dispatch already parks the updated ticket and exits.
            // Cancellation keeps the operator in the order so nothing is lost.
            if (dispatchOutcome === 'DISPATCHED' || dispatchOutcome === 'CANCELLED') return;
         }
         try {
            await handleParkCurrentTicket();
         } catch (error) {
            console.error('[TABLE_SYNC] No se pudo salir de la mesa sin confirmación:', error);
         }
      } else if (onOpenTableMap) {
         await Promise.resolve(onOpenTableMap());
      }
   };

   const handleBackToMap = async () => {
      markWebviewProfileNavigation('SALES_TO_TABLES_INPUT');
      const trace = beginPosInteraction('CHANGE_TABLE', { tableId: activeTable?.id || null, cartItems: cart.length });
      expectInteractionRender(trace, 'APP_VIEW');
      if (blockRecoveredUberOrderMutation('volver al mapa de mesas')) return;

      if (shouldBlockTableMapForDirectSale(cart.length, Boolean(activeTable))) {
         setErrorToast('Debes cobrar o cancelar la venta directa antes de ir a Mesas.');
         window.setTimeout(() => setErrorToast(null), 3500);
         markInteractionStage(trace, 'HANDLER_END');
         return;
      }

      setShowParkedList(false);
      closeParkAliasModal();

      if (activeTable) {
         if (cart.length === 0) {
            await releaseActiveEmptyTable({ silent: true });
         } else {
            // Returning to the table map is the waiter safety net: dispatch only
            // fresh lines. The regular Cocina action already marks them dispatched,
            // so this path cannot send the same line twice.
            const requiresBackgroundDispatch = cart.some(item => !item.dispatched);
            try {
               await saveActiveTableOrderForMap();
            } catch (error) {
               console.error('[TABLE_SYNC] La mesa sigue abierta porque el guardado no fue confirmado:', error);
               markInteractionStage(trace, 'HANDLER_END');
               return;
            }
            if (onOpenTableMap) await Promise.resolve(onOpenTableMap());
            markInteractionStage(trace, 'HANDLER_END');
            if (requiresBackgroundDispatch) {
               window.setTimeout(() => {
                  window.requestAnimationFrame(() => {
                     void measureInteractionStage(trace, 'SYNC_START', 'SYNC_END', () =>
                        handleDispatchCommand('table_exit', { backgroundTableExit: true })
                     );
                  });
               }, 0);
            }
            return;
         }
      }

      if (onOpenTableMap) await Promise.resolve(onOpenTableMap());
      markInteractionStage(trace, 'HANDLER_END');
   };

   const handleRestoreTicket = async (parked: ParkedTicket) => {
      if (!canParkDirectSale || restoringDirectSale.current) return;
      const directTicket = recoverableDirectSaleTickets.find(ticket => ticket.id === parked.id);
      if (!directTicket) return;
      const assertAuthorized = (ticket: ParkedTicket) => {
         const access = directSaleRecoveryAccess.current;
         if (!directSaleRecoveryMounted.current || access.user.id !== currentUser.id
            || (getDirectSaleOperatorId && getDirectSaleOperatorId() !== currentUser.id) || access.activeTable
            || !isDirectSaleParkedTicket(ticket)
            || !canRecoverDirectSale(ticket.directSaleOwnerId, access.user, access.roles)) {
            throw new Error('Tu rol no permite recuperar esta venta en espera.');
         }
      };

      restoringDirectSale.current = true;
      try {
         assertAuthorized(directTicket);
         const restoration = await v3Operational?.restoreRetainedTicket?.(directTicket.id, assertAuthorized);
         const restored = restoration?.ticket ?? parkedTicketsRef.current.find(ticket => ticket.id === directTicket.id);
         if (!restored) return;
         assertAuthorized(restored);
         if (restoration?.retainedCheckpointId) setActiveDirectV3TicketId(restored.id);
         onDirectSaleRestored?.(restored, restoration?.retainedCheckpointId);
         onUpdateCart(markRestaurantLinesCommitted(restored.items, restored.timestamp));
         setOrderServiceType(restored.serviceType || 'DINE_IN');
         if (restored.customerId) {
            const found = (customers || []).find(c => c.id === restored.customerId);
            if (found) onSelectCustomer(found);
         }
         onUpdateParkedTickets(parkedTicketsRef.current.filter(ticket => ticket.id !== restored.id));
         setActiveRecoveredReservation(null);
         setActiveV3Reservation(null);
         setShowParkedList(false);
         returnToTicketView();
      } catch (error) {
         setErrorToast(error instanceof Error ? error.message : String(error));
      } finally {
         restoringDirectSale.current = false;
      }
   };

   const handleOpenDrawer = async () => {
      const authorized = await requestApproval({
         permission: 'POS_OPEN_DRAWER',
         actionDescription: 'Abrir Cajón de Dinero',
         context: {
            reason: 'Apertura Manual'
         }
      });
      if (authorized) {
         alert("Cajón Abierto Exitosamente");
         // In a real app, this would trigger the hardware command
      }
   };

   // --- ACTION GRID HANDLER ---
   const handleGridAction = async (action: string) => {
      switch (action) {
         case 'DISCOUNT':
            if (blockRecoveredUberOrderMutation('aplicar descuentos')) return;
            setShowGlobalDiscount(true);
            break;
         case 'COUPON':
            if (blockRecoveredUberOrderMutation('aplicar cupones')) return;
            setShowCouponModal(true);
            break;
         case 'PARK_LIST':
            if (!canParkDirectSale) {
               setShowParkedList(false);
               break;
            }
            setShowParkedList((prev: any) => !prev);
            break;
         case 'RESERVATION': openReservationModal(); break;
         case 'RECOVER_RESERVATION': openRecoverReservationModal(); break;
         case 'RETURN':
            if (blockRecoveredUberOrderMutation('mezclar devoluciones con este pedido')) return;
            if (!isReturnMode) {
               const authorized = await requestApproval({
                  permission: 'POS_RETURNS',
                  actionDescription: 'Iniciar devolución',
                  onAuthorized: approver => setRefundAuthorizedBy({ id: approver.id, name: approver.name }),
               });
               if (!authorized) return;
            }
            if (isReturnMode) setRefundAuthorizedBy(null);
            setIsReturnMode(!isReturnMode);
            break;
         case 'Z_REPORT':
            if (isOrderTakerMode) return;
            if (!canCloseZReport) {
               alert('No tienes permiso para realizar Cierre Z.');
               return;
            }
            triggerSafetyGate('Cierre Z', onOpenZReport || onOpenFinance);
            break;
         case 'LOGOUT':
            triggerSafetyGate('Cerrar Sesión', onLogout);
            break;
         case 'EXIT_APP':
            if (onExitApplication) {
               onExitApplication();
            } else {
               triggerSafetyGate('Cerrar Sesión', onLogout);
            }
            break;
         case 'SETTINGS': if (onOpenSettings) onOpenSettings(); break;
         case 'HISTORY': onOpenHistory(); break;
         case 'ATTENDANCE': onOpenAttendance(); break;
         case 'TRACKING':
            setShowParkedList(false);
            setRightSidebarTab('CART');
            onOpenInventoryTracking();
            break;
         case 'DRAWER': handleOpenDrawer(); break;
         case 'CASH_IN':
            if (!canRegisterCashMovement) {
               alert('No tienes permiso para registrar entradas de efectivo.');
               break;
            }
            setCashMovementModalType('IN');
            setCashMovementAmount('');
            setCashMovementReason('');
            break;
         case 'CASH_OUT':
            if (!canRegisterCashMovement) {
               alert('No tienes permiso para registrar salidas de efectivo.');
               break;
            }
            setCashMovementModalType('OUT');
            setCashMovementAmount('');
            setCashMovementReason('');
            break;
         case 'SAVE': if (canParkDirectSale) openParkAliasModal(); break;
         case 'TAKEOUT':
            setShowServiceTypeDialog(true);
            break;
         case 'TABLES':
            if (!showTableMapButton) break;
            void handleBackToMap();
            break;
         case 'loyalty_card': setShowLoyaltyModal(true); break;
         case 'AGENDA': if (onOpenAgenda) onOpenAgenda(); break;
      }
   };

   const closeCashMovementModal = () => {
      setCashMovementModalType(null);
      setCashMovementAmount('');
      setCashMovementReason('');
      setIsSavingCashMovement(false);
   };

   const confirmCashMovement = async () => {
      if (!cashMovementModalType || !onRegisterCashMovement) return;
      const amount = Number(cashMovementAmount);
      if (!Number.isFinite(amount) || amount <= 0) {
         alert('Ingresa un monto válido.');
         return;
      }
      setIsSavingCashMovement(true);
      try {
         const movement = await onRegisterCashMovement(cashMovementModalType, amount, cashMovementReason.trim() || 'Movimiento General');
         const movementLabel = cashMovementModalType === 'IN' ? 'Entrada' : 'Salida';
         setSuccessToast(`${movementLabel} de efectivo registrada`);
         closeCashMovementModal();
         if (movement && activeTerminalConfig?.workflow?.session?.autoPrintCashMovementReceipt) {
            void printCashMovementReceipt(movement, config);
         }
      } catch (error: any) {
         alert(`No se pudo registrar el movimiento: ${error?.message || 'Error desconocido'}`);
         setIsSavingCashMovement(false);
      }
   };

   const renderQuickActionsPanel = () => (
      <div className={`${isCompactHandheld ? 'handheld-quick-actions' : ''} animate-in fade-in zoom-in-95 duration-200 mt-2`}>
         {!isCompactHandheld && (
         <div className="sticky top-0 z-10 mb-3 flex justify-end bg-gray-100 py-2">
            <button
               type="button"
               aria-label="Ocultar acciones y volver al ticket"
               aria-pressed={rightSidebarTab === 'ACTIONS'}
               onClick={() => setRightSidebarTab(tab => tab === 'ACTIONS' ? 'CART' : 'ACTIONS')}
               className="flex min-h-12 items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 text-sm font-bold text-slate-700 hover:bg-slate-50"
            >
               <Layers size={22} />
               <span>Ocultar acciones</span>
            </button>
         </div>
         )}
         {canViewHistory && !isCompactHandheld && <button
            onClick={onOpenHistory}
            className="mb-3 flex w-full items-center justify-between rounded-2xl border border-blue-100 bg-blue-50 px-4 py-3 text-left text-sm font-black text-blue-700 shadow-sm transition-all hover:bg-blue-100"
         >
            <div className="flex items-center gap-3">
               <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/90 text-blue-600 shadow-sm">
                  <History size={18} />
               </div>
               <div className="flex flex-col">
                  <span className="text-[10px] uppercase tracking-[0.22em] text-blue-400">Acciones</span>
                  <span>Historial de Facturas</span>
               </div>
            </div>
            <ChevronRight size={18} />
         </button>}
         <div className="pos-landscape-settings mb-3 hidden space-y-2">
            <p className="text-xs text-gray-500">{currentUser.name} · {terminalDisplayLabel}</p>
            <label className="block text-xs font-bold text-purple-700">
               Tarifa
               <select aria-label="Tarifa activa" value={activeTariffId} disabled={!canChangeTariff} onChange={(event) => changeActiveTariff(event.target.value)} className="mt-1 w-full rounded-xl border border-purple-100 bg-purple-50 px-3 text-sm text-purple-900 disabled:opacity-75">
                  {allowedTariffs.map(tariff => <option key={tariff.id} value={tariff.id}>{tariff.name}</option>)}
               </select>
            </label>
         </div>
         {isRestaurantMode && (
            <div className="pos-landscape-extra-actions mb-3 hidden grid-cols-2 gap-2">
               <button type="button" onClick={handlePrintPrecuenta} disabled={cart.length === 0} className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-orange-500 px-2 text-xs font-black text-white disabled:opacity-40">
                  <Printer size={16} /><span>Sub-total</span>
               </button>
               {canCloseXReport && (
                  <button type="button" onClick={() => onOpenFinance('X_REPORT')} className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-2 text-xs font-black text-white">
                     <ClipboardCheck size={16} /><span>Cierre X</span>
                  </button>
               )}
            </div>
         )}
         {isCompactHandheld && <div className="handheld-extra-actions">
            {cart.length > 0 && <button type="button" disabled={!hasClearableFreshItems} onClick={handleClearFreshCartItems}><Trash2 size={16} />Borrar artículos nuevos</button>}
            {isRetailMode && cart.length > 0 && <button type="button" onClick={() => { void handleClearAllCartItems(); }}><Trash2 size={16} />Vaciar ticket</button>}
            {isRestaurantMode && <button type="button" disabled={!activeTable || activeTableAccounts.length === 0} onClick={() => setShowTableSellerModal(true)}><UserCheck size={16} />Vendedor</button>}
            {canReceiveConsignments && <button type="button" onClick={() => { setShowConsignmentModal(true); setConsignmentError(null); }}><Package size={16} />Consignaciones</button>}
            {(activeTerminalConfig?.operational?.usa_modulos_cocina || mobileOrderTakerActions.showKitchen) && <button type="button" disabled={cart.length === 0} onClick={() => { void handleDispatchCommand(); }}><ChefHat size={16} />Cocina</button>}
            {isRestaurantMode && <button type="button" disabled={cart.length === 0} onClick={handlePrintPrecuenta}><Printer size={16} />Sub-total</button>}
            {canCloseXReport && <button type="button" onClick={() => onOpenFinance('X_REPORT')}><ClipboardCheck size={16} />Cierre X</button>}
            <button type="button" onClick={onLogout}><LogOut size={16} />Salir de sesión</button>
         </div>}
         <ActionGrid
            compact={isCompactHandheld}
            allowHistory={canViewHistory}
            orientation="vertical"
            onAction={(action) => {
               handleGridAction(action);
            }}
            config={config}
            parkedTicketsCount={recoverableDirectSaleTickets.length}
            isReturnMode={isReturnMode}
            hasCartItems={cart.length > 0}
            globalDiscountValue={globalDiscount.value}
            showLogout={false}
            allowWaitList={!activeTable}
            allowSave={canParkDirectSale}
            hideFinancialClosings={isOrderTakerMode}
         />
      </div>
   );

   const renderDesktopTicketFooterActions = () => !isMobile && (!isRetailMode || cart.length > 0) && (
      <div data-testid="desktop-ticket-footer-actions" className="flex min-w-0 flex-1 items-center gap-2">
         
         {!isRetailMode && (
            <button
               type="button"
               aria-pressed={rightSidebarTab === 'ACTIONS'}
               aria-label={rightSidebarTab === 'ACTIONS' ? 'Ver ticket' : 'Opciones'}
               title={rightSidebarTab === 'ACTIONS' ? 'Ver ticket' : 'Opciones'}
               onClick={() => setRightSidebarTab(tab => tab === 'ACTIONS' ? 'CART' : 'ACTIONS')}
               className="flex h-14 min-w-0 flex-[0.85] items-center justify-center rounded-2xl border border-slate-200 bg-white px-2 text-slate-700 hover:bg-slate-50"
            >
               {rightSidebarTab === 'ACTIONS' ? <ShoppingBag size={22} /> : <Layers size={22} />}
               <span className="sr-only">{rightSidebarTab === 'ACTIONS' ? 'Ver ticket' : 'Opciones'}</span>
            </button>
         )}
      </div>
   );

   const retailTariffName = activeTariff?.name || 'General';
   const retailTicketTariff = isRetailMode && !isCompactHandheld && (
      <label className="relative flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-purple-100 bg-purple-50 text-purple-700 focus-within:ring-2 focus-within:ring-purple-500" title={`Tarifa: ${retailTariffName}`}>
         <select
            aria-label="Tarifa activa"
            value={activeTariffId}
            disabled={!canChangeTariff || allowedTariffs.length === 0}
            onChange={event => changeActiveTariff(event.target.value)}
            className="peer absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
         >
            {!allowedTariffs.some(tariff => tariff.id === activeTariffId) && (
               <option value={activeTariffId} disabled>{retailTariffName}</option>
            )}
            {allowedTariffs.map(tariff => <option key={tariff.id} value={tariff.id}>{tariff.name}</option>)}
         </select>
         <Tag size={18} className="pointer-events-none peer-disabled:opacity-40" aria-hidden="true" />
      </label>
   );

   const hasFormattedPresentationLine = cart.some(line => line.inventoryPresentation !== undefined);
   const renderPresentationWarning = (active: boolean) => presentationError && active && (
      <div role="status" className="fixed top-16 right-4 z-50 bg-amber-50 border rounded-xl p-3 max-w-sm">
         <p>Presentaciones no disponibles. {describePresentationError(presentationError)}</p>
         <button type="button" onClick={() => setPresentationRetry(value => value + 1)}>Reintentar</button>
         <details><summary>Detalle</summary><code>{presentationError}</code></details>
      </div>
   );

   return (
      <div
         ref={posRootRef}
         data-pos-scanner-enabled={!isAnyModalOpen ? 'true' : 'false'}
         className={`clic-pos-device-shell fixed inset-0 w-full overflow-hidden bg-gray-50 flex font-sans select-none text-gray-900 ${isTabletProfile ? 'clic-pos-tablet-shell' : ''}`}
         data-handheld-compact={isCompactHandheld ? 'true' : undefined}
         data-pos-layout={isRetailMode ? 'retail' : isRestaurantMode ? 'restaurant' : 'catalog'}
         data-device-form-factor={activeDeviceProfile.formFactor}
         data-device-orientation={activeDeviceProfile.orientation}
         data-touch-optimized={activeDeviceProfile.touchOptimized ? 'true' : 'false'}
         style={{
            ...posShellStyle,
            '--clic-touch-target-size': `${Math.max(
               Number(activeTerminalConfig?.deviceRole?.uiSettings?.touchTargetSize || 0),
               activeDeviceProfile.touchOptimized ? (isTabletProfile ? 52 : 48) : 44,
            )}px`,
         } as React.CSSProperties}
      >
         <input
            ref={salesScannerReceiverRef}
            data-pos-scanner-receiver="true"
            data-barcode-scanner-target="true"
            type="text"
            inputMode="none"
            tabIndex={-1}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-label="Lector de códigos"
            style={{ position: 'absolute', width: 1, height: 1, padding: 0, border: 0, opacity: 0, pointerEvents: 'none', outline: 'none' }}
         />
         {productionRoutingPrompt && (
            <ProductionRoutingAssignmentModal
               items={productionRoutingPrompt.items}
               areas={productionRoutingPrompt.areas}
               onAssign={(assignments) => resolveProductionRoutingPrompt({ kind: 'ASSIGN', assignments })}
               onSkip={() => resolveProductionRoutingPrompt({ kind: 'SKIP' })}
               onCancel={() => resolveProductionRoutingPrompt({ kind: 'CANCEL' })}
            />
         )}

         {dispatchAuthorityError&&<div role="status" className="fixed top-16 right-4 z-50 bg-amber-50 border rounded-xl p-3 max-w-sm"><p>La autoridad de despacho está pendiente. Los cobros nuevos permanecen cerrados hasta completar la preparación.</p><button type="button" onClick={()=>setDispatchAuthorityRetry(value=>value+1)}>Reintentar sincronización</button><details><summary>Detalle</summary><code>{dispatchAuthorityError}</code></details></div>}
         {renderPresentationWarning(hasFormattedPresentationLine)}
         {clockAlert && v3Operational && fiscalCompliance.mode === 'ECF' && (
            <div role="alert" className="fixed left-1/2 top-4 z-[10000] w-[92%] max-w-xl -translate-x-1/2 rounded-xl border border-amber-400 bg-amber-50 p-4 text-sm text-amber-950 shadow-lg">
               <strong>No se pudo confirmar la fecha fiscal</strong>
               <p>{clockNotice.text}</p>
               {clockFeedback && <p role="status">{clockFeedback}</p>}
               <button type="button" className="mt-2 rounded-lg bg-amber-900 px-3 py-2 text-white"
                  disabled={clockBusy} onClick={() => void handleClockAction(false)}>
                  {clockBusy && !clockAction.current ? 'Sincronizando…' : 'Reintentar sincronización'}
               </button>
               {clockNotice.reauthorize && (
                  !hasPermission('SETTINGS_ACCESS') ? <p>Solicita la reautorización a un usuario con acceso a Ajustes.</p>
                  : cart.length || showPaymentModal ? <p>Deja el ticket en espera y sal del cobro para reautorizar.</p>
                  : <button type="button" className="ml-2 mt-2 rounded-lg border border-amber-900 px-3 py-2"
                       disabled={clockBusy} onClick={() => void handleClockAction(true)}>Reautorizar terminal</button>
               )}
            </div>
         )}
         {errorToast && (
            <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[100] animate-in slide-in-from-bottom-5 fade-in duration-300">
               <div className="bg-red-600 text-white px-6 py-4 rounded-2xl shadow-2xl flex items-center gap-3 font-bold border-2 border-red-400">
                  <AlertTriangle size={24} className="animate-pulse" />
                  <span role="alert">{errorToast}</span>
                  <button
                     type="button"
                     aria-label="Cerrar aviso"
                     onClick={() => setErrorToast(null)}
                     className="shrink-0 rounded-lg p-2 hover:bg-white/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
                  >
                     <X size={20} />
                  </button>
               </div>
            </div>
         )}

         {cashMovementModalType && (
            <div className="fixed inset-0 z-[130] flex items-start justify-center overflow-y-auto bg-black/50 px-4 pb-8 pt-[7vh] backdrop-blur-sm sm:items-center sm:pt-4">
               <div className="w-full max-w-lg rounded-[2rem] bg-white p-6 shadow-2xl animate-in zoom-in-95 slide-in-from-bottom-6 duration-300">
                  <div className="mb-5 flex items-center justify-between">
                     <div>
                        <p className={`text-[10px] font-black uppercase tracking-[0.22em] ${cashMovementModalType === 'IN' ? 'text-emerald-500' : 'text-red-500'}`}>
                           Caja y efectivo
                        </p>
                        <h2 className="text-2xl font-black text-slate-900">
                           {cashMovementModalType === 'IN' ? 'Entrada de efectivo' : 'Salida de efectivo'}
                        </h2>
                     </div>
                     <button type="button" onClick={closeCashMovementModal} className="rounded-full bg-slate-100 p-2 text-slate-500 hover:bg-slate-200">
                        <X size={20} />
                     </button>
                  </div>

                  <label className="mb-4 block">
                     <span className="mb-2 block text-[10px] font-black uppercase tracking-[0.18em] text-slate-400">Monto</span>
                     <div className="flex items-center rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3">
                        <span className="mr-2 text-xl font-black text-slate-400">{config.currencySymbol}</span>
                        <input
                           type="text"
                           readOnly
                           inputMode="none"
                           data-disable-native-soft-keyboard="true"
                           tabIndex={-1}
                           value={cashMovementAmount}
                           className="w-full bg-transparent text-4xl font-black text-slate-900 outline-none"
                           placeholder="0.00"
                           aria-label="Monto del movimiento"
                        />
                     </div>
                  </label>

                  <div className="mb-4 rounded-2xl bg-slate-50 p-3">
                     <NumericKeypad
                        value={cashMovementAmount}
                        onChange={setCashMovementAmount}
                        allowDecimal
                        maxDecimalPlaces={2}
                        disabled={isSavingCashMovement}
                     />
                     <button
                        type="button"
                        onClick={() => setCashMovementAmount('')}
                        disabled={isSavingCashMovement || cashMovementAmount.length === 0}
                        className="mt-2 h-10 w-full rounded-xl border border-slate-200 bg-white text-xs font-black uppercase tracking-wider text-slate-500 active:bg-red-50 disabled:opacity-30"
                     >
                        Limpiar monto
                     </button>
                  </div>

                  <div className="mb-5 flex flex-wrap gap-2">
                     {(cashMovementModalType === 'IN'
                        ? ['Fondo inicial', 'Cambio', 'Aporte caja', 'Otro ingreso']
                        : ['Gasto', 'Pago proveedor', 'Retiro', 'Otro egreso']
                     ).map((reason) => (
                        <button
                           key={reason}
                           type="button"
                           onClick={() => setCashMovementReason(reason)}
                           className={`rounded-full border px-3 py-2 text-xs font-black transition-all ${cashMovementReason === reason
                              ? cashMovementModalType === 'IN'
                                 ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                                 : 'border-red-500 bg-red-50 text-red-700'
                              : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300'
                              }`}
                        >
                           {reason}
                        </button>
                     ))}
                  </div>

                  <label className="mb-6 block">
                     <span className="mb-2 block text-[10px] font-black uppercase tracking-[0.18em] text-slate-400">Razón / nota</span>
                     <input
                        type="text"
                        value={cashMovementReason}
                        onChange={(event) => setCashMovementReason(event.target.value)}
                        className="w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm font-bold text-slate-700 outline-none focus:border-slate-400"
                        placeholder="Ej: compra de hielo, cambio inicial..."
                     />
                  </label>

                  <button
                     type="button"
                     disabled={isSavingCashMovement}
                     onClick={confirmCashMovement}
                     className={`flex w-full items-center justify-center gap-2 rounded-2xl py-4 text-lg font-black text-white shadow-lg transition-all active:scale-95 disabled:cursor-not-allowed disabled:opacity-60 ${cashMovementModalType === 'IN' ? 'bg-emerald-600 shadow-emerald-100 hover:bg-emerald-700' : 'bg-red-600 shadow-red-100 hover:bg-red-700'}`}
                  >
                     {cashMovementModalType === 'IN' ? <Plus size={22} /> : <Minus size={22} />}
                     {isSavingCashMovement ? 'Guardando...' : `Confirmar ${cashMovementModalType === 'IN' ? 'entrada' : 'salida'}`}
                  </button>
               </div>
            </div>
         )}

         {showServiceTypeDialog && <OrderServiceTypeDialog
            value={effectiveOrderServiceType}
            locked={isRecoveredUberOrder}
            onClose={() => setShowServiceTypeDialog(false)}
            onSelect={serviceType => {
               if (isRecoveredUberOrder) return;
               setOrderServiceType(serviceType);
               setShowServiceTypeDialog(false);
               setRightSidebarTab('CART');
               setSuccessToast(`Ticket: ${serviceType === 'DINE_IN' ? 'En local' : serviceType === 'TAKEOUT' ? 'Para llevar' : 'Delivery'} · Política fiscal aplicada`);
            }}
         />}
         <MobileConfigModal
            isOpen={showMobileConfigModal}
            onClose={() => {
               setShowMobileConfigModal(false);
               setPendingProductToAdd(null);
            }}
            onSave={(mobileConfig) => {
               // Update global config with selected warehouse/tariff
               const newConfig = { ...config };
               const terminalIndex = newConfig.terminals.findIndex(t => t.id === activeTerminalId);

               if (terminalIndex >= 0) {
                  // Update Warehouse
                  if (!newConfig.terminals[terminalIndex].config.inventoryScope) {
                     newConfig.terminals[terminalIndex].config.inventoryScope = {
                        defaultSalesWarehouseId: mobileConfig.warehouseId,
                        visibleWarehouseIds: [mobileConfig.warehouseId]
                     };
                  } else {
                     newConfig.terminals[terminalIndex].config.inventoryScope!.defaultSalesWarehouseId = mobileConfig.warehouseId;
                  }

                  // Update Tariff
                  if (!newConfig.terminals[terminalIndex].config.pricing) {
                     newConfig.terminals[terminalIndex].config.pricing = {
                        allowedTariffIds: [mobileConfig.tariffId],
                        defaultTariffId: mobileConfig.tariffId
                     };
                  } else {
                     newConfig.terminals[terminalIndex].config.pricing.defaultTariffId = mobileConfig.tariffId;
                  }

                  // Update Document Series
                  if (!newConfig.terminals[terminalIndex].config.documentAssignments) {
                     newConfig.terminals[terminalIndex].config.documentAssignments = {};
                  }
                  newConfig.terminals[terminalIndex].config.documentAssignments!['TICKET'] = mobileConfig.seriesId;
                  newConfig.terminals[terminalIndex].config.documentAssignments!['REFUND'] =
                     newConfig.terminals[terminalIndex].config.documentAssignments!['REFUND'] || 'REFUND';
                  newConfig.terminals[terminalIndex].config.documentAssignments!['TRANSFER'] =
                     newConfig.terminals[terminalIndex].config.documentAssignments!['TRANSFER'] || 'TRANSFER';

                  onUpdateConfig(newConfig);
                  changeActiveTariff(mobileConfig.tariffId);
                  setCategoryFilter(mobileConfig.categoryId === 'ALL' ? 'ALL' : canonicalizeCategory(mobileConfig.categoryId));
               }

               // Proceed to add product
               if (pendingProductToAdd && !v3Operational) {
                  // Small delay to allow config update to propagate
                  setTimeout(() => {
                     // Re-check add to cart logic with new config
                     const isWeighted = isWeightedProduct(pendingProductToAdd);
                     const hasVariants = pendingProductToAdd.attributes && pendingProductToAdd.attributes.length > 0;

                     if (isWeighted) handleProductClick(pendingProductToAdd);
                     else if (hasVariants) setSelectedProductForVariants(pendingProductToAdd);
                     else addToCart(pendingProductToAdd);

                     setPendingProductToAdd(null);
                  }, 100);
               }
               setShowMobileConfigModal(false);
            }}
            config={config}
            warehouses={warehouses}
            terminalId={activeTerminalId}
            currentWarehouseId={defaultSalesWarehouseId}
            currentTariffId={activeTariffId}
            currentCategory={categoryFilter}
         />

         {isMobile && !isCompactHandheld && mobileView === 'PRODUCTS' && (
            <MobileCartButton
               buttonRef={mobileCartButtonRef}
               itemCount={cart.length}
               onClick={() => {
                  setRightSidebarTab('CART');
                  setMobileView('TICKET');
               }}
               style={mobileCartButtonStyle}
            />
         )}

         {isCompactHandheld && <HandheldPOSHeader
            restaurant={isRestaurantMode}
            operator={currentUser.name}
            terminal={terminalDisplayLabel}
            table={activeTable ? (activeBarTabName || activeTableHeaderLabel || activeTable.name || activeTable.nombre) : undefined}
            view={mobileView}
            quantity={formatQuantity(cartQuantity, quantityPresentation.salesDecimals)}
            actionsOpen={mobileView === 'TICKET' && rightSidebarTab === 'ACTIONS'}
            tariff={<label className="handheld-tariff"><Tag size={13} aria-hidden="true" /><select
               aria-label="Tarifa activa"
               value={activeTariffId}
               disabled={!canChangeTariff}
               onChange={event => changeActiveTariff(event.target.value)}
            >{allowedTariffs.map(tariff => <option key={tariff.id} value={tariff.id}>{tariff.name}</option>)}</select></label>}
            status={<><SyncStatusBadge online={navigator.onLine} state={syncState} /><FiscalStatusBadge inline visible={!isOrderTakerMode && !isFiscalModeDisabled} allowed={canCheckoutWithFiscalPolicy} status={fiscalDisplayStatus} /></>}
            onView={(view) => { setMobileView(view); setRightSidebarTab('CART'); }}
            onActions={() => { setMobileView('TICKET'); setRightSidebarTab('ACTIONS'); }}
            onSettings={onOpenSettings}
            onTables={showTableMapButton && onOpenTableMap ? () => { void handleBackToMap(); } : undefined}
         />}
         {/* LEFT AREA: PRODUCTS */}
         <div className={`flex-1 min-h-0 flex flex-col min-w-0 bg-gray-50 transition-all duration-300 ${isMobile && mobileView === 'TICKET' ? 'hidden' : 'flex'} ${isRetailMode && !isCompactHandheld ? '!hidden' : ''}`}>
            <header data-search-open={compactSearchOpen || Boolean(searchTerm) ? 'true' : 'false'} className="pos-catalog-header bg-white px-3 md:px-8 py-2 md:py-4 border-b border-gray-200 flex flex-wrap items-center gap-1.5 md:gap-6 shadow-sm z-10 shrink-0">
               <div className="pos-catalog-identity flex items-center gap-3 pr-0 md:pr-4 border-r-0 md:border-r border-gray-100 shrink-0">
                  <div className="w-9 h-9 md:w-10 md:h-10 rounded-full bg-gray-50 overflow-hidden border border-gray-200 shadow-inner shrink-0">
                     {currentUser.photo ? <img src={currentUser.photo} className="w-full h-full object-cover" /> : <div className="w-full h-full flex items-center justify-center bg-blue-50 text-blue-600 font-bold">{currentUser.name.charAt(0)}</div>}
                  </div>
                  <div className={`flex flex-col leading-tight min-w-0 ${isMobile ? '' : 'md:hidden'}`}>
                     <p className="text-[11px] font-black text-slate-800 truncate max-w-[96px]">{currentUser.name.split(' ')[0]}</p>
                     <p className="text-[9px] font-black text-slate-400 uppercase tracking-[0.24em] mt-1">{isOrderTakerMode ? 'Toma de pedido' : 'Cajero'}</p>
                     <p className="text-[0.66rem] font-extrabold text-red-500 uppercase tracking-[0.16em] mt-1 truncate max-w-[96px]">{terminalDisplayLabel}</p>
                  </div>
                  <div className={`${isMobile ? 'hidden' : 'hidden lg:block'} leading-tight`}>
                     <p className="text-sm font-black text-gray-800 truncate max-w-[120px]">{currentUser.name}</p>
                     <p className="text-[10px] font-bold text-blue-500 uppercase tracking-widest">{isOrderTakerMode ? 'Toma de pedido' : 'Cajero'}</p>
                     <p className="text-[0.84rem] font-extrabold text-red-500 uppercase tracking-[0.16em] mt-1 truncate max-w-[140px]">{terminalDisplayLabel}</p>
                  </div>
               </div>

               <SyncStatusBadge online={navigator.onLine} state={syncState} className="pos-catalog-sync h-9 md:h-auto shrink-0" />


               <div className="w-full md:flex-1 flex flex-nowrap items-center gap-2 md:gap-3 md:min-w-0">
                  {!isCompactHandheld && <div className="pos-catalog-tariff relative shrink-0 ml-auto order-2 md:order-3" ref={tariffSelectorRef}>
                     <button
                        type="button"
                        onClick={() => {
                           if (!canChangeTariff) return;
                           setShowTariffSelector(!showTariffSelector);
                        }}
                        className={`flex h-11 md:h-12 items-center justify-between gap-2 md:gap-3 min-w-[138px] md:min-w-[180px] px-3 md:px-4 rounded-xl md:rounded-2xl border-2 transition-all ${showTariffSelector ? 'border-purple-500 bg-purple-50' : 'bg-purple-50/80 border-purple-100'} ${canChangeTariff ? 'hover:border-purple-300' : 'opacity-75 cursor-not-allowed'}`}
                        disabled={!canChangeTariff}
                        title={canChangeTariff ? 'Cambiar tarifa activa' : 'Tu rol no tiene permiso para cambiar la tarifa'}
                     >
                        <Tag size={18} className="text-purple-600 shrink-0" />
                        <div className="text-left min-w-0">
                           <p className="text-[8px] md:text-[9px] font-black text-purple-400 uppercase tracking-[0.22em] leading-none mb-1">Tarifa</p>
                           <p className="text-[11px] md:text-xs font-bold text-purple-900 leading-none truncate max-w-[86px] sm:max-w-[110px] md:max-w-[120px]">{activeTariff?.name || 'General'}</p>
                        </div>
                        {canChangeTariff ? (
                           <ChevronDown size={14} className={`text-purple-400 transition-transform shrink-0 ${showTariffSelector ? 'rotate-180' : ''}`} />
                        ) : (
                           <Lock size={14} className="text-purple-300 shrink-0" />
                        )}
                     </button>
                     {canChangeTariff && showTariffSelector && (
                        <div className="absolute right-0 top-[calc(100%+0.5rem)] z-30 min-w-[220px] max-w-[min(88vw,280px)] rounded-2xl border border-purple-100 bg-white p-2 shadow-xl">
                           <div className="px-3 py-2">
                              <p className="text-[10px] font-black text-purple-400 uppercase tracking-widest">Seleccionar tarifa</p>
                           </div>
                           <div className="space-y-1">
                              {allowedTariffs.map((tariff) => {
                                 const isSelected = tariff.id === activeTariffId;
                                 return (
                                    <button
                                       key={tariff.id}
                                       type="button"
                                       onClick={() => {
                                          changeActiveTariff(tariff.id);
                                          setShowTariffSelector(false);
                                       }}
                                       className={`w-full flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-all ${isSelected ? 'bg-purple-50 text-purple-900 border border-purple-200' : 'bg-white text-gray-700 hover:bg-gray-50 border border-transparent'}`}
                                    >
                                       <div className="min-w-0">
                                          <p className="text-sm font-bold truncate">{tariff.name}</p>
                                          <p className="text-[10px] font-medium text-gray-400 uppercase tracking-widest">
                                             {tariff.taxIncluded ? 'Impuestos incluidos' : 'Impuestos separados'}
                                          </p>
                                       </div>
                                       {isSelected && <Check size={16} className="text-purple-600 shrink-0" />}
                                    </button>
                                 );
                              })}
                           </div>
                        </div>
                     )}
                  </div>}

                  <div className="relative order-1 md:order-2 flex-1 group min-w-[140px] md:min-w-[220px] max-w-[620px]">
                     <Search className="absolute left-3 md:left-4 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
                     <input
                        ref={searchInputRef}
                        data-barcode-scanner-target="true"
                        type="text"
                        inputMode="search"
                        enterKeyHint="search"
                        autoComplete="off"
                        placeholder="Buscar..."
                        value={searchTerm}
                        onChange={(e) => handleCatalogSearchInput(e.target.value)}
                        onKeyDown={handleSearchKeyDown}
                        className="w-full h-11 md:h-12 pl-10 md:pl-12 pr-10 md:pr-12 py-0 bg-gray-100 rounded-xl md:rounded-2xl border-none outline-none focus:bg-white focus:ring-2 focus:ring-blue-500 text-sm font-medium"
                     />
                     <button
                        type="button"
                        onClick={useDesktopSearchClearAction ? clearCatalogSearch : () => setIsScannerOpen(true)}
                        disabled={useDesktopSearchClearAction && searchTerm.length === 0}
                        aria-label={useDesktopSearchClearAction ? 'Limpiar búsqueda' : 'Escanear con cámara'}
                        title={useDesktopSearchClearAction ? 'Limpiar búsqueda' : 'Escanear con cámara'}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 text-gray-500 bg-white shadow-sm rounded-lg md:rounded-xl hover:text-blue-600 hover:bg-blue-50 border border-gray-100 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-white disabled:hover:text-gray-500"
                     >
                        {useDesktopSearchClearAction ? <BrushCleaning size={18} /> : <ScanBarcode size={18} />}
                     </button>
                  </div>

                  {canReceiveConsignments && (
                     <button
                        type="button"
                        onClick={() => {
                           setShowConsignmentModal(true);
                           setConsignmentError(null);
                        }}
                        className="order-3 md:order-4 inline-flex h-11 w-11 md:h-12 md:w-12 shrink-0 items-center justify-center rounded-xl md:rounded-2xl border border-cyan-100 bg-cyan-50 text-cyan-700 shadow-sm transition-all hover:border-cyan-200 hover:bg-cyan-100"
                        title="Buscar consignaciones ERP"
                     >
                        <Package size={19} />
                     </button>
                  )}




                  <button type="button" aria-label="Cerrar búsqueda" onClick={() => { setSearchTerm(''); setCompactSearchOpen(false); }} className="pos-landscape-search-close hidden h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-gray-100 text-gray-600 order-last">
                     <X size={20} />
                  </button>

                  {/* MOBILE SETTINGS BUTTON */}
                  {!isCompactHandheld && <button onClick={() => onOpenSettings()} className="md:hidden order-4 h-11 w-11 bg-gray-100 rounded-xl text-gray-600 hover:bg-gray-200 shrink-0 flex items-center justify-center">
                     <Settings size={20} />
                  </button>}
               </div>
            </header>
            <V3CatalogArticleWarning diagnostics={catalogArticleDiagnostics || []} />

            {isMobile && !isCompactHandheld && !isKioskMode && (
               <MobilePosNavigation
                  onOpenTables={mobileOrderTakerActions.showTables ? () => { void handleBackToMap(); } : undefined}
                  onOpenActions={() => {
                     setRightSidebarTab('ACTIONS');
                     setMobileView('TICKET');
                  }}
                  onDispatchOrder={mobileOrderTakerActions.showKitchen ? () => { void handleDispatchCommand(); } : undefined}
                  onSaveOrder={isOrderTakerMode ? (inputTimeStamp) => { void requestCheckout(inputTimeStamp, false); } : undefined}
                  hasOrderItems={cart.length > 0}
               />
            )}

            {/* --- CATEGORY SELECTOR BAR --- */}
            <div className={categoryContainerClass}>
               {categoryOptions.map((categoryOption, idx) => {
                  const selectedCategoryKey = categoryFilter === 'ALL' ? 'ALL' : canonicalizeCategory(categoryFilter);
                  const isActiveCategory = selectedCategoryKey === categoryOption.id;
                  const configuredColor = categoryOption.color;
                  const categoryTone = [
                     { idle: 'bg-indigo-100 border-indigo-200 text-indigo-800 hover:bg-indigo-200', active: 'bg-indigo-600 border-indigo-600 text-white shadow-indigo-200' },
                     { idle: 'bg-emerald-100 border-emerald-200 text-emerald-800 hover:bg-emerald-200', active: 'bg-emerald-600 border-emerald-600 text-white shadow-emerald-200' },
                     { idle: 'bg-rose-100 border-rose-200 text-rose-800 hover:bg-rose-200', active: 'bg-rose-600 border-rose-600 text-white shadow-rose-200' },
                     { idle: 'bg-orange-100 border-orange-200 text-orange-800 hover:bg-orange-200', active: 'bg-orange-600 border-orange-600 text-white shadow-orange-200' },
                     { idle: 'bg-sky-100 border-sky-200 text-sky-800 hover:bg-sky-200', active: 'bg-sky-600 border-sky-600 text-white shadow-sky-200' },
                     { idle: 'bg-amber-100 border-amber-200 text-amber-900 hover:bg-amber-200', active: 'bg-amber-500 border-amber-500 text-slate-950 shadow-amber-200' },
                  ][idx % 6];
                  const configuredStyle = !isCompactHandheld && configuredColor ? {
                     backgroundColor: isActiveCategory ? configuredColor : `${configuredColor}1F`,
                     borderColor: configuredColor,
                     color: isActiveCategory ? readableTextColor(configuredColor) : configuredColor,
                  } : undefined;
                  const categoryGridPosition = isCompactHandheld ? {} : resolvePosCategoryGridPosition(idx);
                  return (
                  <button
                     key={categoryOption.id || `cat-${idx}`}
                     onClick={() => setCategoryFilter(categoryOption.id)}
                     style={{ ...configuredStyle, ...categoryGridPosition }}
                     aria-pressed={isActiveCategory}
                     className={`h-[42px] md:h-[48px] w-full min-w-0 px-2 md:px-3 rounded-xl text-[11px] md:text-[12px] leading-tight font-black uppercase tracking-[0.08em] transition-all whitespace-normal text-center border shadow-sm active:scale-95 ${isActiveCategory
                        ? `${configuredColor ? '' : categoryTone.active} shadow-lg -translate-y-0.5`
                        : `${configuredColor ? '' : categoryTone.idle} hover:-translate-y-0.5 hover:shadow-md`
                        }`}
                  >
                     <span className="line-clamp-2">{categoryOption.label}</span>
                  </button>
                  );
               })}
            </div>

            <div
               ref={catalogViewportRef}
               onScroll={handleCatalogScroll}
               className={`flex-1 min-h-0 overflow-y-auto bg-[#eef2f6] ${usesExpandedCatalog ? 'p-0' : isMobile ? 'p-3' : 'p-8'} custom-scrollbar scrollbar-thin dark:bg-slate-900`}
               style={bottomAwareScrollStyle}
            >
               <div
                  className="relative w-full"
                  style={{ height: virtualCatalogWindow.totalHeight }}
                  data-catalog-product-count={catalogProductsForGrid.length}
                  data-catalog-card-count={visibleCatalogProducts.length}
               >
                  <div
                     ref={catalogGridRef}
                     className={`${gridClass} absolute inset-x-0 top-0`}
                     style={{
                        transform: `translateY(${virtualCatalogWindow.offsetTop}px)`,
                        gridAutoRows: usesExpandedCatalog || catalogMeasurements.key === catalogMeasurementKey
                           ? `${effectiveCatalogRowHeight}px`
                           : undefined,
                     }}
                  >
                  {(!isRetailMode || isCompactHandheld) && visibleCatalogProducts.map((product, idx) => (
                     <ProductGridCard
                        key={product.id || `prod-${virtualCatalogWindow.startIndex + idx}`}
                        product={product}
                        usesSupermarketLayout={usesSupermarketLayout}
                        usesExpandedCatalog={usesExpandedCatalog}
                        isMobile={isMobile}
                        compactHandheld={isCompactHandheld}
                        showProductImages={uxConfig.showProductImages}
                        baseCurrencySymbol={baseCurrency.symbol}
                        isProductWarehouseBlockedForSale={isProductWarehouseBlockedForSale}
                        getTerminalWarehouseName={getTerminalWarehouseName}
                        getProductPrice={getProductPrice}
                        isProductOutOfStock={isProductOutOfStock}
                        hasPromotionForProduct={hasPromotionForProduct}
                        onProductClick={handleProductCardClick}
                        onOpenPromotion={openProductPromotionSheet}
                        onProductTouchStart={handleProductCardTouchStart}
                        onProductTouchMove={handleProductCardTouchMove}
                        onProductTouchEnd={clearQuickActionTouchTimer}
                        onProductContextMenu={handleProductCardContextMenu}
                     />
                  ))}
                  </div>
               </div>
            </div>
            {/* VIRTUAL KEYBOARD SLOT */}
            {showVirtualKeyboard && (
               <div className="flex-none z-50">
                  <VirtualKeyboard
                     onKeyPress={(key) => handleCatalogSearchInput(searchTerm + key)}
                     onDelete={() => handleCatalogSearchInput(searchTerm.slice(0, -1))}
                     onClear={() => handleCatalogSearchInput('')}
                     onClose={() => {
                        setShowVirtualKeyboard(false);
                        // Optional: trigger search enter logic if needed
                     }}
                  />
               </div>
            )}

            {!isMobile && isRestaurantMode && (
               <div
                  ref={desktopActionGridRef}
                  className="pos-restaurant-actions flex-none border-t border-slate-200 bg-white px-3 py-3 shadow-[0_-8px_24px_rgba(15,23,42,0.06)]"
               >
                  <nav aria-label="Acciones de tablet horizontal" className="pos-landscape-actions hidden gap-2">
                     <button type="button" aria-label="Buscar artículos" aria-expanded={compactSearchOpen || Boolean(searchTerm)} onClick={() => { setCompactSearchOpen(true); requestAnimationFrame(() => searchInputRef.current?.focus()); }} className="flex min-h-11 items-center justify-center rounded-xl bg-blue-50 text-blue-700">
                        <Search size={20} />
                     </button>
                     <button type="button" onClick={() => { void handleBackToMap(); }} className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-orange-500 px-2 text-xs font-black text-white">
                        <Layout size={18} /><span>Mesas</span>
                     </button>
                     {canParkDirectSale && (
                        <button type="button" onClick={() => handleGridAction('SAVE')} className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-blue-600 px-2 text-xs font-black text-white">
                           <Save size={18} /><span>Guardar</span>
                        </button>
                     )}
                     <button type="button" onClick={() => { void handleDispatchCommand(); }} disabled={cart.length === 0} className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-orange-500 px-2 text-xs font-black text-white disabled:opacity-40">
                        <ChefHat size={18} /><span>Cocina</span>
                     </button>
                     <button type="button" aria-pressed={rightSidebarTab === 'ACTIONS'} onClick={() => setRightSidebarTab(tab => tab === 'ACTIONS' ? 'CART' : 'ACTIONS')} className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-slate-800 px-2 text-xs font-black text-white">
                        <span role="status" aria-label={!navigator.onLine ? 'Sin conexión' : syncState.hasError || syncState.pendingCount > 0 || syncState.blockedCount > 0 ? 'Sincronización pendiente' : 'Online'} className={`h-2 w-2 shrink-0 rounded-full ${!navigator.onLine ? 'bg-red-400' : syncState.hasError || syncState.pendingCount > 0 || syncState.blockedCount > 0 ? 'bg-amber-400' : 'bg-emerald-400'}`} />
                        <span>{rightSidebarTab === 'ACTIONS' ? 'Ver pedido' : 'Opciones'}</span>
                     </button>
                  </nav>
                  <div className="pos-full-action-grid mx-auto grid max-w-[1180px] grid-cols-3 gap-3">
                     <div role="group" aria-label="Venta" className="rounded-2xl border border-blue-200 bg-blue-50/50 p-2 shadow-sm">
                        <div className="grid grid-cols-2 gap-2">
                        <button
                           type="button"
                           onClick={() => handleGridAction('DISCOUNT')}
                           className={`flex h-16 items-center justify-center gap-2 rounded-xl border px-3 text-sm font-black uppercase tracking-wide shadow-sm transition-all active:scale-95 ${globalDiscount.value > 0 ? 'border-rose-500 bg-rose-600 text-white shadow-rose-600/25 hover:bg-rose-700' : 'border-blue-500 bg-blue-600 text-white shadow-blue-600/25 hover:bg-blue-700'}`}
                        >
                           <Percent size={20} />
                           <span>Desc %</span>
                        </button>
                        <button
                           type="button"
                           onClick={() => handleGridAction('COUPON')}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-blue-500 bg-blue-600 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-blue-600/25 transition-all hover:bg-blue-700 active:scale-95"
                        >
                           <Tag size={20} />
                           <span>Cupones</span>
                        </button>
                        <button
                           type="button"
                           onClick={() => handleGridAction('loyalty_card')}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-blue-500 bg-blue-600 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-blue-600/25 transition-all hover:bg-blue-700 active:scale-95"
                        >
                           <CreditCard size={20} />
                           <span>Tarjeta</span>
                        </button>
                        <button
                           type="button"
                           onClick={() => setShowTableSellerModal(true)}
                           disabled={!activeTable || activeTableAccounts.length === 0}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-blue-500 bg-blue-600 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-blue-600/25 transition-all hover:bg-blue-700 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
                           title={activeTableSellerId ? `Vendedor: ${resolveSalespersonLabel(activeTableSellerId)}` : 'Asignar vendedor a la mesa'}
                        >
                           <UserCheck size={20} />
                           <span>Vendedor</span>
                        </button>
                        </div>
                     </div>

                     <div role="group" aria-label="Comanda" className="rounded-2xl border border-orange-200 bg-orange-50/60 p-2 shadow-sm">
                        <div className="grid grid-cols-2 gap-2">
                        <button
                           type="button"
                           onClick={() => { void handleBackToMap(); }}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-orange-400 bg-orange-500 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-orange-500/25 transition-all hover:bg-orange-600 active:scale-95"
                        >
                           <Layout size={20} />
                           <span>Mesas</span>
                        </button>
                        <button
                           type="button"
                           onClick={handlePrintPrecuenta}
                           disabled={cart.length === 0}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-orange-400 bg-orange-500 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-orange-500/25 transition-all hover:bg-orange-600 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                           <Printer size={20} />
                           <span>Sub-total</span>
                        </button>
                        <button
                           type="button"
                           onClick={() => { void handleDispatchCommand(); }}
                           disabled={cart.length === 0}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-orange-400 bg-orange-500 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-orange-500/25 transition-all hover:bg-orange-600 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                           <ChefHat size={20} />
                           <span>Cocina</span>
                        </button>
                        {canViewHistory && <button
                           type="button"
                           onClick={onOpenHistory}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-orange-400 bg-orange-500 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-orange-500/25 transition-all hover:bg-orange-600 active:scale-95"
                        >
                           <History size={20} />
                           <span>Tickets</span>
                        </button>}
                        </div>
                     </div>

                     <div role="group" aria-label="Caja" className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-2 shadow-sm">
                        <div className="grid grid-cols-2 gap-2">
                        <button
                           type="button"
                           onClick={() => handleGridAction('DRAWER')}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-emerald-500 bg-emerald-600 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-emerald-600/25 transition-all hover:bg-emerald-700 active:scale-95"
                        >
                           <Box size={20} />
                           <span>Cajón</span>
                        </button>
                        {canCloseZReport && (
                           <button
                              type="button"
                              onClick={() => handleGridAction('Z_REPORT')}
                              className="flex h-16 items-center justify-center gap-2 rounded-xl border border-red-500 bg-red-600 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-red-600/25 transition-all hover:bg-red-700 active:scale-95"
                           >
                              <Lock size={20} />
                              <span>Cierre Z</span>
                           </button>
                        )}
                        <button
                           type="button"
                           onClick={() => onOpenSettings()}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-emerald-500 bg-emerald-600 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-emerald-600/25 transition-all hover:bg-emerald-700 active:scale-95"
                        >
                           <Settings size={20} />
                           <span>Ajustes</span>
                        </button>
                        {canCloseXReport && <button
                           type="button"
                           onClick={() => {
                              onOpenFinance('X_REPORT');
                           }}
                           className="flex h-16 items-center justify-center gap-2 rounded-xl border border-emerald-500 bg-emerald-600 px-3 text-sm font-black uppercase tracking-wide text-white shadow-sm shadow-emerald-600/25 transition-all hover:bg-emerald-700 active:scale-95"
                        >
                           <ClipboardCheck size={20} />
                           <span>Cierre X</span>
                        </button>}
                        </div>
                     </div>
                  </div>
               </div>
            )}
         </div >

         {isCompactHandheld && mobileView === 'PRODUCTS' && <HandheldCartSummary
            total={`${baseCurrency.symbol}${cartTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
            quantity={formatQuantity(cartQuantity, quantityPresentation.salesDecimals)}
            restaurant={isRestaurantMode}
            onOpen={() => { setRightSidebarTab('CART'); setMobileView('TICKET'); }}
         />}
         {/* RIGHT SIDEBAR: CURRENT TICKET */}
         <div className={`pos-ticket-sidebar ${!isMobile && !isRetailMode ? 'w-96 shrink-0' : 'w-full'} h-full min-h-0 bg-white border-l border-gray-200 shadow-2xl flex flex-col z-20 transition-all duration-300 ${isMobile && mobileView === 'PRODUCTS' && (!isRetailMode || isCompactHandheld) ? 'hidden' : 'flex'}`}>

            {/* MOBILE HEADER */}
            < div className={`pos-mobile-ticket-header ${isMobile ? 'flex' : 'hidden'} px-4 py-3 border-b border-gray-100 bg-white flex-col gap-3 shrink-0`} >
               {!isCompactHandheld && <>
               <div className="flex flex-wrap justify-between items-start gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-3">
                     {renderTicketBrand(true)}
                     <button onClick={() => setMobileView('PRODUCTS')} className="h-10 w-10 shrink-0 -ml-2 rounded-xl bg-blue-50 text-blue-600 hover:bg-blue-100 transition-colors flex items-center justify-center">
                        <ArrowLeft size={24} />
                     </button>
                     <h2 className="min-w-0 max-w-[180px] truncate font-black text-gray-800 text-base leading-tight">
                        {activeTable ? (
                           <span title={activeTableContext.compactLabel || activeTableHeaderLabel}>
                              {activeBarTabName || activeTableHeaderLabel || activeTable.nombre || activeTable.name}
                           </span>
                        ) : 'Ticket Actual'}
                     </h2>
                  </div>
                  <div className="flex shrink-0 gap-1">
                     {cart.length > 0 && (
                        <button
                           onClick={handleClearFreshCartItems}
                           disabled={!hasClearableFreshItems}
                           className="h-10 w-10 rounded-xl bg-red-50 text-red-600 hover:bg-red-100 disabled:opacity-40 disabled:hover:text-red-600 flex items-center justify-center"
                           title={hasClearableFreshItems ? 'Borrar artículos nuevos' : 'No hay artículos nuevos para borrar'}
                        >
                           <Trash2 size={20} />
                        </button>
                     )}
                     {canParkDirectSale && (
                        <button onClick={openParkAliasModal} className="h-10 w-10 rounded-xl bg-blue-600 text-white shadow-sm shadow-blue-600/25 hover:bg-blue-700 flex items-center justify-center" title="Guardar Ticket">
                           <Save size={20} />
                        </button>
                     )}
                     {canParkDirectSale && (
                        <button onClick={() => setShowParkedList(!showParkedList)} className="h-10 w-10 rounded-xl bg-orange-500 text-white shadow-sm shadow-orange-500/25 hover:bg-orange-600 relative flex items-center justify-center" title="Recuperar Ticket">
                           <Inbox size={20} />
                           {recoverableDirectSaleTickets.length > 0 && (
                              <span className="absolute top-1 right-1 w-2.5 h-2.5 bg-orange-500 rounded-full border-2 border-white"></span>
                           )}
                        </button>
                     )}
                     <div className="relative group">
                        <button className="h-10 w-10 rounded-xl bg-emerald-600 text-white shadow-sm shadow-emerald-600/25 hover:bg-emerald-700 flex items-center justify-center"><MoreVertical size={20} /></button>
                        <div className="absolute right-0 top-full mt-2 w-48 bg-white rounded-xl shadow-xl border border-gray-100 hidden group-hover:block z-50">
                           {canViewHistory && <button onClick={onOpenHistory} className="w-full px-4 py-3 text-left text-sm font-bold text-gray-600 hover:bg-gray-50 flex items-center gap-2"><History size={16} /> Historial</button>}
                           {canCloseXReport && <button onClick={() => onOpenFinance('X_REPORT')} className="w-full px-4 py-3 text-left text-sm font-bold text-gray-600 hover:bg-gray-50 flex items-center gap-2"><ClipboardCheck size={16} /> Cierre X</button>}
                           {canCloseZReport && <button onClick={onOpenZReport || (() => onOpenFinance())} className="w-full px-4 py-3 text-left text-sm font-bold text-gray-600 hover:bg-gray-50 flex items-center gap-2"><Lock size={16} /> Cierre Z</button>}
                           <button onClick={() => onOpenSettings()} className="w-full px-4 py-3 text-left text-sm font-bold text-gray-600 hover:bg-gray-50 flex items-center gap-2"><Settings size={16} /> Ajustes</button>
                           <button onClick={onLogout} className="w-full px-4 py-3 text-left text-sm font-bold text-red-600 hover:bg-red-50 flex items-center gap-2 border-t border-gray-50"><LogOut size={16} /> Salir</button>
                        </div>
                     </div>
                  </div>
               </div>

               <TicketStatusControls
                  status={isRetailMode && !isCompactHandheld ? <FiscalStatusBadge compact visible={!isOrderTakerMode && !isFiscalModeDisabled} allowed={canCheckoutWithFiscalPolicy} status={fiscalDisplayStatus} /> : undefined}
                  data-testid="mobile-sidebar-tabs"
                  className="flex items-center justify-end gap-2"
                  aria-label="Vista del ticket"
               >
                  {isMobile && retailTicketTariff}
                  {showTableMapButton && onOpenTableMap && (
                     <button type="button" onClick={() => { void handleBackToMap(); }}
                        className="mr-auto flex h-12 items-center gap-2 rounded-xl bg-orange-500 px-3 text-sm font-bold text-white">
                        <Layout size={18} /> Mesas
                     </button>
                  )}
                  <button
                     type="button"
                     data-testid="mobile-cart-tab-button"
                     onClick={() => setRightSidebarTab('CART')}
                     aria-label={`Abrir carrito${cartQuantity > 0 ? ` con ${formatQuantity(cartQuantity, quantityPresentation.salesDecimals)} artículos` : ''}`}
                     aria-pressed={rightSidebarTab === 'CART'}
                     className={`group relative flex h-12 w-12 shrink-0 items-center justify-center rounded-[1.05rem] border transition-all duration-200 ${
                        rightSidebarTab === 'CART'
                           ? 'border-red-200 bg-gradient-to-br from-red-50 via-rose-50 to-red-100 text-red-700 shadow-[0_14px_30px_rgba(248,113,113,0.18)]'
                           : 'border-slate-200 bg-white text-slate-500'
                     }`}
                  >
                     <span className="flex h-8 w-8 items-center justify-center rounded-xl border border-red-100 bg-white text-red-500 shadow-sm">
                        <ShoppingBag size={18} strokeWidth={2.3} />
                     </span>
                     {cartQuantity > 0 && (
                        <span className="absolute -right-1.5 -top-1.5 inline-flex min-w-7 items-center justify-center rounded-full border border-white bg-white px-2 py-1 text-[10px] font-black leading-none text-red-700 shadow-md">
                           {formatQuantity(cartQuantity, quantityPresentation.salesDecimals)}
                        </span>
                     )}
                  </button>
                  <button
                     type="button"
                     data-testid="mobile-actions-tab-button"
                     onClick={() => setRightSidebarTab(tab => tab === 'ACTIONS' ? 'CART' : 'ACTIONS')}
                     aria-label={rightSidebarTab === 'ACTIONS' ? 'Ocultar acciones y volver al ticket' : 'Abrir acciones rápidas'}
                     aria-pressed={rightSidebarTab === 'ACTIONS'}
                     className={`group flex h-12 w-12 shrink-0 items-center justify-center rounded-[1.05rem] border transition-all duration-200 ${
                        rightSidebarTab === 'ACTIONS'
                           ? 'border-blue-200 bg-gradient-to-br from-blue-50 via-sky-50 to-blue-100 text-blue-700 shadow-[0_14px_30px_rgba(59,130,246,0.18)]'
                           : 'border-slate-200 bg-white text-slate-500'
                     }`}
                  >
                     <span className="flex h-8 w-8 items-center justify-center rounded-xl border border-blue-100 bg-white text-blue-500 shadow-sm">
                        <Layers size={18} strokeWidth={2.3} />
                     </span>
                  </button>
                  {!isKioskMode && <OrderServiceTypeButton value={effectiveOrderServiceType} onClick={() => handleGridAction('TAKEOUT')} />}
                  {isRetailMode && cart.length > 0 && (
                     <button
                        type="button"
                        onClick={() => { void handleClearAllCartItems(); }}
                        title="Eliminar todos los artículos"
                        aria-label="Eliminar todos los artículos"
                        className="ml-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-rose-200 bg-rose-50 text-rose-600 transition-colors hover:bg-rose-100"
                     >
                        <Trash2 size={17} />
                     </button>
                  )}
               </TicketStatusControls>

               </>}
               {isCompactHandheld && !isKioskMode && <OrderServiceTypeButton compact value={effectiveOrderServiceType} onClick={() => handleGridAction('TAKEOUT')} />}

               {/* CUSTOMER PILL (MOBILE) */}
               {
                  selectedCustomer ? (
                     <div className="flex items-center justify-between bg-blue-50 px-4 py-2 rounded-full border border-blue-100" onClick={onOpenCustomers}>
                        <div className="flex items-center gap-2">
                           {resolveCustomerImageSrc(selectedCustomer) ? (
                              <img
                                 src={resolveCustomerImageSrc(selectedCustomer)}
                                 alt={selectedCustomer.name}
                                 className="w-6 h-6 rounded-full object-cover border border-blue-200 bg-white"
                              />
                           ) : (
                              <div className="w-6 h-6 bg-blue-200 text-blue-700 rounded-full flex items-center justify-center font-bold text-[10px]">{selectedCustomer.name.charAt(0)}</div>
                           )}
                           <span className="text-xs font-bold text-blue-900 truncate max-w-[150px]">{selectedCustomer.name}</span>
                        </div>
                        <div className="flex items-center gap-1">
                           <button
                              onClick={(e) => { e.stopPropagation(); openRecoverReservationForSelectedCustomer(); }}
                              className="px-2 py-1 rounded-full bg-teal-100 text-teal-700 text-[10px] font-black hover:bg-teal-200 transition-colors"
                              title="Reservas del cliente"
                           >
                              Res. {selectedCustomerActiveReservationsCount}
                           </button>
                           <button onClick={(e) => { e.stopPropagation(); onSelectCustomer(null); }} className="p-1 text-blue-400"><X size={14} /></button>
                        </div>
                     </div>
                  ) : (
                     <button onClick={onOpenCustomers} className="flex items-center gap-2 px-4 py-2 bg-gray-50 border border-dashed border-gray-300 rounded-full text-gray-400 text-xs font-bold uppercase tracking-wider">
                        <UserPlus size={14} /> Asignar Cliente
                     </button>
                  )
               }
            </div >

            {/* Desktop catalog already owns its operator identity; full retail keeps its sole identity here. */}
            <div className={`pos-ticket-heading ${isRetailMode ? 'supermarket-ticket-heading' : ''} ${isMobile ? 'hidden' : 'flex'} px-5 py-3 border-b border-gray-100 bg-gray-50/50 flex-col gap-3 shrink-0 flex-none ${activeTable ? 'border-l-4 border-l-blue-500' : ''}`} >
               <div data-testid="desktop-ticket-toolbar" className={`flex w-full flex-wrap items-center justify-between gap-1 ${isRetailMode ? 'supermarket-ticket-toolbar' : ''}`}>
                  {(isRetailMode || (isTabletProfile && isRestaurantMode)) && (
                     <div className={`flex min-w-0 max-w-full items-center justify-start ${isRetailMode ? 'supermarket-ticket-operator' : 'pos-ticket-catalog-hidden-operator hidden'}`}>
                        {renderTicketBrand(!isRetailMode)}
                     </div>
                  )}

                  {/* RETAIL MODE SEARCH BAR */}
                  {isRetailMode && (
                     <div className="supermarket-ticket-search relative min-w-0 flex-1 group">
                        <button
                           type="button"
                           onClick={() => handleRetailSearchSubmit()}
                           className="absolute left-2 top-1/2 -translate-y-1/2 flex h-9 w-9 items-center justify-center rounded-lg text-gray-400 transition-all hover:bg-purple-50 hover:text-purple-600"
                           title="Buscar"
                        >
                           <Search size={18} />
                        </button>
                        <input
                           ref={retailSearchInputRef}
                           data-barcode-scanner-target="true"
                           type="text"
                           inputMode="search"
                           enterKeyHint="search"
                           autoComplete="off"
                           placeholder="Escanear o buscar..."
                           value={searchTerm}
                           onChange={(e) => handleCatalogSearchInput(e.target.value)}
                           onKeyDown={(event) => void submitSearchOnEnter(event, handleRetailSearchSubmit)}
                           className="w-full pl-12 pr-12 py-2.5 bg-gray-100 rounded-xl border-none outline-none focus:bg-white focus:ring-2 focus:ring-purple-500 text-sm font-bold transition-all"
                        />
                        <button
                           type="button"
                           onClick={() => handleCatalogSearchInput('')}
                           className="absolute right-2 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 transition-all hover:bg-slate-200 hover:text-slate-600"
                           title={searchTerm ? 'Limpiar búsqueda' : 'Lector silencioso activo'}
                        >
                           {searchTerm ? <X size={16} /> : <ScanBarcode size={16} />}
                        </button>

                        {/* SEARCH RESULTS DROPDOWN */}
                        {searchTerm && !formatSelection && filteredProducts.length > 0 && (
                           <RetailSearchDropdown picker={presentationPicker}>
                           <div className="absolute top-full left-0 right-0 mt-2 bg-white rounded-xl shadow-2xl border border-gray-100 max-h-[60vh] overflow-y-auto z-50">
                              {filteredProducts.slice(0, 60).map((product, idx) => {
                                 const whBlocked = isProductWarehouseBlockedForSale(product);
                                 return (
                                    <button
                                       type="button"
                                       key={product.id || `search-prod-${idx}`}
                                       title={
                                          whBlocked
                                             ? `No vendible en ${getTerminalWarehouseName()}: ajuste almacenes en el ERP.`
                                             : undefined
                                       }
                                       onClick={() => {
                                          if (presentationPicker.getSnapshot() || missingScanLock.current) return;
                                          const selection = ++retailSelectionEpoch.current;
                                          const mounted = uiLifetime.current.capture();
                                          const isCurrent = () => mounted() && addContext.current === v3Operational
                                             && selection === retailSelectionEpoch.current;
                                          void handleProductClick(product, matchingRetailPreview, isCurrent).then(pickingPresentation => {
                                             if (!pickingPresentation) clearRetailFormatSearch(isCurrent);
                                          }).catch(error => {
                                             if (isCurrent()) setErrorToast(describeV3Error(error));
                                          });
                                       }}
                                       className={`w-full p-3 text-left border-b border-gray-50 last:border-0 flex justify-between items-center gap-2 group touch-manipulation ${
                                          whBlocked
                                             ? 'cursor-not-allowed bg-amber-50/80 opacity-90'
                                             : 'cursor-pointer hover:bg-purple-50'
                                       }`}
                                    >
                                       <span className="min-w-0 flex-1">
                                          <span
                                             className={`block font-bold text-sm truncate ${
                                                whBlocked ? 'text-gray-700' : 'text-gray-800 group-hover:text-purple-700'
                                             }`}
                                          >
                                             {product.name}
                                          </span>
                                          <span className="flex flex-wrap items-center gap-1.5 mt-0.5">
                                             <span className="text-[10px] text-gray-400 font-mono">SKU: {(product as any).sku || product.id || '---'}</span>
                                             <span className="text-[10px] text-gray-400 font-mono">Barra: {product.barcode || '---'}</span>
                                             {whBlocked && (
                                                <span className="inline-flex items-center gap-0.5 rounded bg-amber-600 px-1.5 py-0.5 text-[8px] font-black uppercase tracking-wide text-white">
                                                   <MapPin size={8} strokeWidth={3} />
                                                   Sin almacén
                                                </span>
                                             )}
                                          </span>
                                       </span>
                                       <span
                                          className={`shrink-0 font-black ${whBlocked ? 'text-gray-600' : 'text-gray-900'}`}
                                       >
                                          {product.tariffConversion ? 'US$' : baseCurrency.symbol}
                                          {(product.tariffConversion?.sourceUnitPrice ?? getProductPrice(product)).toLocaleString('en-US', {
                                             minimumFractionDigits: 2,
                                             maximumFractionDigits: 2
                                          })}
                                       </span>
                                    </button>
                                 );
                              })}
                           </div>
                           </RetailSearchDropdown>
                        )}
                     </div>
                  )}

               {!isMobile && (
                  <div className={`flex min-w-0 items-center ${isRetailMode ? 'shrink' : 'mr-2 flex-1'}`}>
                     {selectedCustomer ? (
                        <div className={`flex h-12 min-w-0 items-center gap-2 rounded-2xl border border-blue-100 bg-blue-50/60 px-2 ${isRetailMode ? 'max-w-[220px]' : 'max-w-[300px] flex-1'}`}>
                           {resolveCustomerImageSrc(selectedCustomer) ? (
                              <img src={resolveCustomerImageSrc(selectedCustomer)} alt="" className="h-7 w-7 shrink-0 rounded-full border border-blue-200 bg-white object-cover" />
                           ) : (
                              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-blue-100 text-[10px] font-black text-blue-600">
                                 {selectedCustomer.name.substring(0, 2).toUpperCase()}
                              </span>
                           )}
                           <div className="min-w-0 flex-1">
                              <p className="truncate text-[12px] font-bold leading-tight text-slate-800">{selectedCustomer.name}</p>
                              {(selectedCustomer.isTemporary || isDelinquent) && (
                                 <span className={`text-[9px] font-black uppercase leading-tight ${isDelinquent ? 'text-red-600' : 'text-amber-600'}`}>
                                    {isDelinquent ? 'Deuda vencida' : 'Temporal'}
                                 </span>
                              )}
                           </div>
                           {selectedCustomerActiveReservationsCount > 0 && (
                              <button
                                 onClick={openRecoverReservationForSelectedCustomer}
                                 title="Ver reservas activas del cliente"
                                 className="flex h-7 shrink-0 items-center gap-1 rounded-lg border border-teal-200 bg-teal-50 px-1.5 text-[9px] font-black uppercase text-teal-700 hover:bg-teal-100"
                              >
                                 <QrCode size={11} />{selectedCustomerActiveReservationsCount}
                              </button>
                           )}
                           <button
                              onClick={() => onSelectCustomer(null)}
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-500"
                              title="Quitar cliente"
                           >
                              <X size={14} />
                           </button>
                        </div>
                     ) : (
                        <button
                           type="button"
                           onClick={onOpenCustomers}
                           className={`flex h-12 min-w-0 items-center gap-2 rounded-2xl border border-dashed border-slate-300 bg-white text-slate-500 transition-colors hover:border-blue-200 hover:text-blue-600 focus-visible:ring-2 focus-visible:ring-blue-500 ${isRetailMode ? 'w-12 shrink-0 justify-center' : 'max-w-[260px] flex-1 justify-between px-3'}`}
                           title="Asignar cliente"
                           aria-label="Asignar cliente"
                        >
                           <span className="flex min-w-0 items-center gap-1.5">
                              <UserPlus size={18} className="shrink-0" aria-hidden="true" />
                              {!isRetailMode && <span className="truncate text-[10px] font-black uppercase tracking-[0.06em]">Asignar cliente</span>}
                           </span>
                           {!isRetailMode && <ChevronRight size={14} className="shrink-0" aria-hidden="true" />}
                        </button>
                     )}
                  </div>
               )}

                  <TicketStatusControls className={`ml-auto flex shrink-0 items-center justify-end gap-1 ${isRetailMode ? 'supermarket-ticket-actions' : ''}`} status={<>
                     {accountHold && <button type="button" onClick={() => setErrorToast(accountHold.note)} title={accountHold.note} className="flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-black text-amber-800"><span className="h-1.5 w-1.5 rounded-full bg-amber-500" /> Revisar antes de cobrar</button>}
                     <FiscalStatusBadge compact short square={isRetailMode} visible={!isOrderTakerMode && !isFiscalModeDisabled} allowed={canCheckoutWithFiscalPolicy} status={fiscalDisplayStatus} />
                  </>}>
                     {!isMobile && retailTicketTariff}
                     {!isKioskMode && <OrderServiceTypeButton iconOnly={isRetailMode} value={effectiveOrderServiceType} onClick={() => handleGridAction('TAKEOUT')} />}
                     {isRetailMode && (
                        <button
                           type="button"
                           onClick={() => { void handleClearFreshCartItems(); }}
                           disabled={cart.length === 0}
                           title="Eliminar todos los artículos"
                           aria-label="Eliminar todos los artículos"
                           className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-rose-200 bg-rose-50 text-rose-600 transition-colors hover:bg-rose-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-rose-500 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                           <Trash2 size={18} aria-hidden="true" />
                        </button>
                     )}
                  </TicketStatusControls>
               </div>

               {activeTable && (
                  <div className="flex w-full items-center justify-between gap-3 animate-in fade-in slide-in-from-top-1 duration-200">
                     <div className="flex min-w-0 items-center gap-2">
                        <Layout size={18} className="shrink-0 text-blue-600" />
                        <span
                           className="max-w-[220px] truncate text-base font-black tracking-tight text-slate-900"
                           title={activeTableContext.compactLabel || activeTableHeaderLabel}
                        >
                           {activeBarTabName || activeTableHeaderLabel || activeTable.nombre || activeTable.name}
                        </span>
                     </div>

                     <div className="flex shrink-0 items-center gap-2">
                        <div className="flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-1 shadow-sm transition-all hover:shadow-md">
                           <button
                              onClick={() => onUpdateActiveTableGuests?.(Math.max(1, (activeTable.guests || 1) - 1))}
                              className="flex h-5 w-5 items-center justify-center rounded-full bg-slate-50 text-slate-400 transition-colors hover:bg-red-50 hover:text-red-500"
                              title="Reducir comensales"
                           >
                              <Minus size={10} strokeWidth={3} />
                           </button>

                           <div className="flex items-center gap-1 px-1">
                              <Users size={12} className="text-blue-500" />
                              <span className="min-w-[1rem] text-center text-xs font-black text-slate-700">{activeTable.guests || 1}</span>
                           </div>

                           <button
                              onClick={() => onUpdateActiveTableGuests?.((activeTable.guests || 1) + 1)}
                              className="flex h-5 w-5 items-center justify-center rounded-full bg-slate-50 text-slate-400 transition-colors hover:bg-blue-50 hover:text-blue-500"
                              title="Aumentar comensales"
                           >
                              <Plus size={10} strokeWidth={3} />
                           </button>
                        </div>
                     </div>
                  </div>
               )}

               {shouldApplyServiceCharge && (
                  <div className="flex items-center gap-1 rounded-lg border border-blue-100/50 bg-blue-50 px-2 py-1 text-[9px] font-black uppercase tracking-tighter text-blue-600 animate-in fade-in slide-in-from-top-1">
                     <Percent size={10} className="text-blue-500" />
                     <span>Propina legal {appliedServiceTaxPolicy.legalTip?.percentage ?? serviceCharge?.percentage ?? 0}% activa</span>
                  </div>
               )}


               {shouldShowFiscalReserveAlert && fiscalReserveAlert && (
                  <div
                     className={`mt-3 mb-2 rounded-2xl border px-3 py-2.5 shadow-sm ${
                        fiscalReserveAlert.tone === 'critical'
                           ? 'border-red-200 bg-red-50 text-red-800'
                           : 'border-amber-200 bg-amber-50 text-amber-800'
                     }`}
                  >
                     <div className="flex items-start gap-2.5">
                        <AlertTriangle size={17} className="mt-0.5 shrink-0" />
                        <div className="min-w-0">
                           <p className="text-[10px] font-black uppercase tracking-[0.18em]">{fiscalReserveAlert.tone === 'critical' ? 'Comprobantes fiscales' : 'Reserva fiscal baja'}</p>
                           <p className="mt-1 text-xs font-black leading-snug">{fiscalReserveAlert.message}</p>
                        </div>
                     </div>
                  </div>
               )}

            </div >

            {/* --- CART ITEMS LIST & TAB VIEWS --- */}
            {rightSidebarTab === 'ACTIONS' && isMobile ? (
               <div
                  data-testid="mobile-quick-actions-panel"
                  className="flex-1 min-h-0 overflow-y-auto px-4 py-3 custom-scrollbar bg-gray-100/70"
               >
                  {renderQuickActionsPanel()}
               </div>
            ) : isRetailMode && !isCompactHandheld ? (
               // SUPERMARKET MODE (DENSE TABLE)
               <ProductTableSupermarket
                  cart={processedCart}
                  config={config}
                  taxIncluded={isTaxIncluded}
                  getLineTax={v3Operational ? item => calculateTaxBreakdownFromItems([item], config, {
                     isTaxIncluded,
                     terminalConfig: activeTerminalConfig,
                     taxExempt: isSelectedCustomerTaxExempt,
                     allowedTaxIds: appliedServiceTaxPolicy.taxIds,
                  }).reduce((sum, tax) => sum + tax.amount, 0) : undefined}
                  currencySymbol={baseCurrency.symbol}
                  lastAddedCartId={lastAddedCartId}
                  onRemoveItem={(cartId) => { void updateCartItem(null, cartId); }}
                  onEditItem={(cartId) => {
                     const selectedLine = cart.find(item => item.cartId === cartId);
                     if (selectedLine) setEditingItem(selectedLine);
                  }}
                  containerStyle={isMobile ? bottomAwareScrollStyle : undefined}
               />
            ) : (
               // STANDARD RESTAURANT/RETAIL LIST
               <>
                  <div
                     className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-3 custom-scrollbar bg-gray-100/70"
                     style={isMobile ? bottomAwareScrollStyle : undefined}
                  >
                     {rightSidebarTab === 'ACTIONS' ? (
                        renderQuickActionsPanel()
                     ) : processedCart.length === 0 ? (
                        <div className="pos-empty-cart flex h-full min-h-[320px] items-center justify-center">
                           <div className="flex flex-col items-center text-center select-none">
                              <div className="mb-4 flex h-28 w-28 items-center justify-center rounded-full bg-slate-50 text-slate-300 shadow-inner">
                                 <ShoppingBag size={46} strokeWidth={1.4} />
                              </div>
                              <p className="text-sm font-black text-slate-300">Carrito vacío</p>
                              <p className="mt-1 text-[11px] font-semibold text-slate-300">Selecciona productos para comenzar</p>
                           </div>
                        </div>
                     ) : (
                        processedCart.map((item, idx) => {
                        const hasDiscount = item.adjustmentSource !== 'MANUAL_PRICE_OVERRIDE' && item.originalPrice && item.price < item.originalPrice;
                        const discountPct = hasDiscount ? Math.round((1 - item.price / item.originalPrice!) * 100) : 0;
                        const lineNet = item.price * item.quantity;
                        const lineTaxSummary = getCartItemTaxSummary(item);
                        const isActiveCartItem = activeCartItemId === item.cartId;
                        const isReturnedToKds = isKdsReturnedCartItem(item);
                        const isSubtotalizedItem = Boolean(item.subtotalizedAt);
                        const isNewAfterSubtotal = isActiveTableAccountSubtotalized && !isSubtotalizedItem;
                        const isDispatchedToKds = Boolean(item.dispatched);
                        const lockedMutationMessage = 'Este artículo ya fue enviado al KDS. Usa Devolver para cancelar la preparación.';
                        const lockedReturnTitle = isReturnedToKds ? 'Artículo ya devuelto en KDS' : 'Devolver en KDS';

                        // MOBILE CARD DESIGN
                        if (isMobile) {
                           return (
                              <div
                                 key={item.cartId || `cart-m-${idx}`}
                                 onClick={() => toggleCartItemFocus(item.cartId)}
                                 className={`${isCompactHandheld ? 'handheld-ticket-item' : ''} rounded-2xl p-3 shadow-sm border flex gap-3 animate-in slide-in-from-right-2 transition-all cursor-pointer ${isActiveCartItem ? 'border-blue-200 ring-2 ring-blue-100 shadow-md' : isNewAfterSubtotal ? 'border-emerald-200 bg-emerald-50' : 'border-gray-100 bg-white hover:border-slate-200'}`}
                              >
                                 <div className="w-16 h-16 rounded-xl bg-gray-50 overflow-hidden shrink-0 border border-gray-100">
                                    {resolveProductImageSrc(item) ? <img src={resolveProductImageSrc(item)} className="w-full h-full object-cover" /> : <div className="w-full h-full flex items-center justify-center text-gray-300"><Grid size={24} /></div>}
                                 </div>
                                 <div className="flex-1 min-w-0 flex flex-col justify-between">
                                    <div>
                                       <div className="flex justify-between items-start">
                                          <h4 className="font-bold text-gray-800 text-sm leading-tight line-clamp-1">{item.name}</h4>
                                       </div>
                                       {item.articleFormat && <p className="text-xs text-blue-600">{item.articleFormat.name} · {item.articleFormat.factor} base · {item.baseQuantity} unidades</p>}{item.inventoryPresentation&&<p className="text-xs text-blue-600">{item.inventoryPresentation.format.name} · {item.inventoryPresentation.format.factor} base · {item.inventoryPresentation.baseQuantity} unidades</p>}
                                       <div className="flex flex-col mt-0.5">
                                          <div className="flex items-center gap-2">
                                             <span className="text-xs font-black text-blue-600">{baseCurrency.symbol}{displayWeightPrice(item).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: item.weightPresentation ? 8 : 2 })}{item.weightPresentation ? `/${item.weightPresentation.displayUnit}` : ''}</span>
                                             {hasDiscount && <span className="text-[10px] text-red-500 font-bold line-through">{baseCurrency.symbol}{displayWeightPrice(item, item.originalPrice!).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: item.weightPresentation ? 8 : 2 })}</span>}
                                          </div>
                                          <span className="text-[9px] font-bold text-gray-500 uppercase tracking-tighter">{lineTaxSummary}</span>
                                          {item.tariffConversion && <span className="text-[10px] font-semibold text-slate-500">Tarifa US${item.tariffConversion.sourceCommercialPrice.toFixed(2)}</span>}
                                          {item.consignmentDocumentNo && (
                                             <span className="mt-1 inline-flex w-fit rounded-full bg-cyan-50 px-2 py-0.5 text-[9px] font-black uppercase tracking-wide text-cyan-700">
                                                Cons. {item.consignmentDocumentNo}
                                             </span>
                                          )}
                                          {isDispatchedToKds && (
                                             <span className={`mt-1 inline-flex w-fit rounded-full px-2 py-0.5 text-[9px] font-black uppercase tracking-wide ${isReturnedToKds ? 'bg-red-50 text-red-600' : 'bg-blue-50 text-blue-600'}`}>
                                                {isReturnedToKds ? 'KDS devuelto' : 'KDS enviado'}
                                             </span>
                                          )}
                                          {isSubtotalizedItem && (
                                             <span className="mt-1 inline-flex w-fit rounded-full bg-violet-50 px-2 py-0.5 text-[9px] font-black uppercase tracking-wide text-violet-700">
                                                Subtotalizado
                                             </span>
                                          )}
                                       </div>
                                       {item.salespersonId && (
                                          <div className="mt-1 flex items-center gap-1 text-[9px] text-gray-400 bg-gray-50 px-1.5 py-0.5 rounded-md w-fit">
                                             <User size={10} />
                                             <span>{resolveSalespersonLabel(item.salespersonId)}</span>
                                          </div>
                                       )}
                                    </div>
                                    {!isActiveCartItem ? (
                                       <div className="mt-2 flex items-center justify-between">
                                          <div className="rounded-full bg-slate-50 px-2.5 py-1 text-[10px] font-black text-slate-600 shadow-sm">
                                             {formatQuantity(displayWeightQuantity(item), quantityPresentation.salesDecimals)} {item.weightPresentation?.displayUnit || 'ud'}
                                          </div>
                                          <span className="font-black text-gray-900 text-sm">{baseCurrency.symbol}{lineNet.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                       </div>
                                    ) : (
                                       <>
                                          <div className="flex items-center justify-between mt-2">
                                             <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-2 py-1">
                                                <button
                                                   type="button"
                                                   onClick={(e) => {
                                                      e.stopPropagation();
                                                      if (isDispatchedToKds) {
                                                         alert(lockedMutationMessage);
                                                         return;
                                                      }
                                                      updateCartItem({ ...item, cartId: item.cartId, quantity: item.quantity - canonicalWeightQuantity(item, 1) });
                                                   }}
                                                   disabled={isDispatchedToKds || !canStepCartQuantity(item.quantity, -canonicalWeightQuantity(item, 1))}
                                                   className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 shadow-sm transition-all hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-40"
                                                >
                                                   <Minus size={13} strokeWidth={3} />
                                                </button>
                                                <span className="min-w-[20px] text-center text-xs font-black text-slate-800">{formatQuantity(displayWeightQuantity(item), quantityPresentation.salesDecimals)} {item.weightPresentation?.displayUnit || ''}</span>
                                                <button
                                                   type="button"
                                                   onClick={(e) => {
                                                      e.stopPropagation();
                                                      if (isDispatchedToKds) {
                                                         alert('Para agregar más cantidad a un artículo ya enviado al KDS, agrega una línea nueva desde el catálogo.');
                                                         return;
                                                      }
                                                      updateCartItem({ ...item, cartId: item.cartId, quantity: item.quantity + canonicalWeightQuantity(item, 1) });
                                                   }}
                                                   disabled={isDispatchedToKds || !canStepCartQuantity(item.quantity, canonicalWeightQuantity(item, 1))}
                                                   className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-600 text-white shadow-sm transition-all hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
                                                >
                                                   <Plus size={13} strokeWidth={3} />
                                                </button>
                                             </div>
                                             <span className="font-black text-gray-900 text-sm">{baseCurrency.symbol}{lineNet.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                          </div>
                                          <div className="mt-3 grid grid-cols-2 gap-2 border-t border-gray-100 pt-3">
                                             <button
                                                  onClick={(e) => {
                                                     e.stopPropagation();
                                                     setEditingItem(item);
                                                  }}
                                                className="inline-flex items-center justify-center rounded-xl border border-blue-200 bg-blue-50 px-3 py-2.5 text-blue-700 shadow-sm transition-all hover:bg-blue-100"
                                                title="Editar artículo"
                                             >
                                                <Edit3 size={13} strokeWidth={2.4} />
                                             </button>
                                             {isDispatchedToKds ? (
                                                <button
                                                   onClick={(e) => {
                                                      e.stopPropagation();
                                                      handleReturnDispatchedCartItem(item);
                                                   }}
                                                   disabled={isReturnedToKds}
                                                   className="inline-flex items-center justify-center rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-amber-700 shadow-sm transition-all hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-50"
                                                   title={lockedReturnTitle}
                                                >
                                                   <Undo2 size={13} strokeWidth={2.4} />
                                                </button>
                                             ) : (
                                                <button
                                                   onClick={(e) => {
                                                      e.stopPropagation();
                                                      updateCartItem(null, item.cartId);
                                                   }}
                                                   className="inline-flex items-center justify-center rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-red-700 shadow-sm transition-all hover:bg-red-100"
                                                   title="Eliminar artículo"
                                                >
                                                   <Trash2 size={13} strokeWidth={2.4} />
                                                </button>
                                             )}
                                          </div>
                                       </>
                                    )}
                                 </div>
                              </div>
                           );
                        }

                        // DESKTOP CARD DESIGN (Restaurant/Retail) — compact ticket row
                        const lineNote = String((item as any).note || item.restaurantConfig?.note || '').trim();
                        const showUnitLine = Boolean(item.weightPresentation) || item.quantity !== 1;
                        const discountChip = hasDiscount ? `-${discountPct}%` : '';
                        const rowChips: JSX.Element[] = [];
                        if (item.salespersonId) {
                           rowChips.push(
                              <span key="seller" className="inline-flex shrink-0 items-center gap-0.5 rounded bg-slate-100 px-1 py-[1px] text-[9.5px] font-black leading-none text-slate-600">
                                 <User size={9} />{resolveSalespersonLabel(item.salespersonId) || '...'}
                              </span>
                           );
                        }
                        if (discountChip) {
                           rowChips.push(
                              <span key="disc" className="inline-flex shrink-0 items-center rounded bg-red-50 px-1 py-[1px] text-[9.5px] font-black leading-none text-red-600">
                                 {discountChip}
                              </span>
                           );
                        }
                        if (item.modifiers && item.modifiers.length > 0) {
                           rowChips.push(
                              <span key="mods" className="inline-flex shrink-0 items-center rounded bg-blue-50 px-1 py-[1px] text-[9.5px] font-black leading-none text-blue-600">
                                 +{item.modifiers.length} mod
                              </span>
                           );
                        }
                        if (item.consignmentDocumentNo) {
                           rowChips.push(
                              <span key="cons" className="inline-flex shrink-0 items-center rounded bg-cyan-50 px-1 py-[1px] text-[9.5px] font-black uppercase leading-none text-cyan-700">
                                 Cons. {item.consignmentDocumentNo}
                              </span>
                           );
                        }

                        if (isSubtotalizedItem) {
                           rowChips.push(
                              <span key="sub" className="inline-flex shrink-0 items-center rounded bg-violet-50 px-1 py-[1px] text-[9.5px] font-black uppercase leading-none text-violet-700">
                                 Subtotalizado
                              </span>
                           );
                        }
                        return (
                           <div
                              key={item.cartId || `cart-${idx}`}
                              onClick={() => toggleCartItemFocus(item.cartId)}
                              className={`rounded-xl border px-2.5 py-2 transition-all cursor-pointer ${editingItem?.cartId === item.cartId || isActiveCartItem ? 'ring-2 ring-blue-100 border-blue-200 bg-blue-50/40' : isNewAfterSubtotal ? 'border-emerald-200 bg-emerald-50' : 'border-slate-100 bg-white hover:border-slate-200'}`}
                           >
                              <div className="flex items-start gap-2.5">
                                 {uxConfig.showProductImages && (
                                    <div className="mt-0.5 h-7 w-7 shrink-0 overflow-hidden rounded-md border border-slate-100 bg-slate-50">
                                       {resolveProductImageSrc(item) ? <img src={resolveProductImageSrc(item)} alt="" className="h-full w-full object-cover" /> : <div className="flex h-full w-full items-center justify-center text-slate-300"><Grid size={13} /></div>}
                                    </div>
                                 )}

                                 <div className="min-w-0 flex-1">
                                    <div className="flex items-start justify-between gap-2">
                                       <h4 className="flex min-w-0 items-center gap-1 truncate text-[13.5px] font-bold leading-tight text-slate-800" title={item.name}>
                                          {isDispatchedToKds && (
                                             <ChefHat size={12} className={`shrink-0 ${isReturnedToKds ? 'text-red-500' : 'text-blue-500'}`} aria-label={isReturnedToKds ? 'Devuelto en KDS' : 'Enviado a KDS'} />
                                          )}
                                          <span className="truncate">{item.name}</span>
                                       </h4>
                                       <div className="shrink-0 text-right leading-tight">
                                          {hasDiscount && (
                                             <span className="block text-[10px] font-bold text-slate-400 line-through tabular-nums">
                                                {baseCurrency.symbol}{(item.originalPrice! * item.quantity).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                             </span>
                                          )}
                                          <span className={`block text-[15px] font-black tabular-nums ${hasDiscount ? 'text-red-600' : 'text-slate-900'}`}>
                                             {baseCurrency.symbol}{lineNet.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                          </span>
                                       </div>
                                    </div>

                                    <div className="mt-0.5 flex items-center gap-1 overflow-hidden whitespace-nowrap text-[11px] font-semibold leading-snug text-slate-500">
                                       <span className="shrink-0 font-black text-slate-700">
                                          {formatQuantity(displayWeightQuantity(item), quantityPresentation.salesDecimals)}{item.weightPresentation ? ` ${item.weightPresentation.displayUnit}` : '\u00d7'}
                                       </span>
                                       <span className="shrink-0 text-slate-300">&middot;</span>
                                       <span className="truncate">
                                          {item.tariffConversion ? `Tarifa US$${item.tariffConversion.sourceCommercialPrice.toFixed(2)}` : item.weightPresentation
                                             ? weightLineLabel(item, baseCurrency.symbol, item.price, quantityPresentation.salesDecimals)
                                             : `${baseCurrency.symbol}${item.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${item.quantity > 1 ? ' c/u' : ''}`}
                                       </span>
                                       {rowChips.slice(0, 3)}
                                       {rowChips.length > 3 && (
                                          <span className="inline-flex shrink-0 items-center rounded bg-slate-100 px-1 py-[1px] text-[9.5px] font-black leading-none text-slate-500">+{rowChips.length - 3}</span>
                                       )}
                                    </div>

                                    {lineNote && (
                                       <div className="mt-1 flex items-center gap-1 rounded bg-amber-50 px-1.5 py-[3px] text-[10.5px] font-bold leading-none text-amber-700">
                                          <StickyNote size={10} className="shrink-0" />
                                          <span className="truncate" title={lineNote}>{lineNote}</span>
                                       </div>
                                    )}
                                 </div>
                              </div>

                              {isActiveCartItem && (
                                 <div className="mt-1.5 flex items-center gap-1.5 border-t border-slate-100 pt-1.5">
                                    <button
                                       type="button"
                                       onClick={(e) => {
                                          e.stopPropagation();
                                          if (isDispatchedToKds) {
                                             alert(lockedMutationMessage);
                                             return;
                                          }
                                          updateCartItem({ ...item, quantity: item.quantity - canonicalWeightQuantity(item, 1) });
                                       }}
                                       disabled={isDispatchedToKds || !canStepCartQuantity(item.quantity, -canonicalWeightQuantity(item, 1))}
                                       className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 shadow-sm transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-40"
                                       title="Restar cantidad"
                                    >
                                       <Minus size={13} strokeWidth={3} />
                                    </button>
                                    <button
                                       type="button"
                                       onClick={(e) => {
                                          e.stopPropagation();
                                          if (isDispatchedToKds) {
                                             alert('Para agregar más cantidad a un artículo ya enviado al KDS, agrega una línea nueva desde el catálogo.');
                                             return;
                                          }
                                          updateCartItem({ ...item, quantity: item.quantity + canonicalWeightQuantity(item, 1) });
                                       }}
                                       disabled={isDispatchedToKds || !canStepCartQuantity(item.quantity, canonicalWeightQuantity(item, 1))}
                                       className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-600 text-white shadow-sm transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
                                       title="Sumar cantidad"
                                    >
                                       <Plus size={13} strokeWidth={3} />
                                    </button>
                                    <button
                                       onClick={(e) => {
                                          e.stopPropagation();
                                          setEditingItem(item);
                                       }}
                                       className="inline-flex h-7 items-center justify-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2 text-[10px] font-black uppercase tracking-wide text-blue-700 shadow-sm transition-colors hover:bg-blue-100"
                                       title="Editar artículo"
                                    >
                                       <Edit3 size={12} />
                                       <span>Editar</span>
                                    </button>
                                    <div className="ml-auto flex items-center gap-1.5">
                                       {isDispatchedToKds ? (
                                          <button
                                             onClick={(e) => {
                                                e.stopPropagation();
                                                handleReturnDispatchedCartItem(item);
                                             }}
                                             disabled={isReturnedToKds}
                                             className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-amber-200 bg-amber-50 text-amber-700 shadow-sm transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-50"
                                             title={lockedReturnTitle}
                                          >
                                             <Undo2 size={12} />
                                          </button>
                                       ) : (
                                          <button
                                             onClick={(e) => {
                                                e.stopPropagation();
                                                updateCartItem(null, item.cartId);
                                             }}
                                             className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-red-200 bg-red-50 text-red-700 shadow-sm transition-colors hover:bg-red-100"
                                             title="Eliminar artículo"
                                          >
                                             <Trash2 size={12} />
                                          </button>
                                       )}
                                    </div>
                                 </div>
                              )}
                           </div>
                        );
                     })
                  )}
                  </div >
               </>
            )}
            <div ref={cartEndRef} />

            {activeRecoveredReservation && (
               <div className="mx-4 mb-3 p-3 rounded-xl border border-amber-200 bg-amber-50 text-amber-800">
                  <div className="flex items-center gap-2">
                     <p className="text-[10px] font-black uppercase tracking-widest">
                        {isRecoveredUberOrder ? 'Pedido Recuperado' : 'Reserva Recuperada'}
                     </p>
                     {isRecoveredUberOrder && (
                        <span className="inline-flex items-center rounded-full bg-black px-2 py-0.5 text-[9px] font-black uppercase tracking-[0.2em] text-white">
                           Uber Eats
                        </span>
                     )}
                  </div>
                  <p className="text-xs font-bold mt-1">{activeRecoveredReservation.code} • {activeRecoveredReservation.customerName}</p>
                  <p className="text-[11px] mt-1">
                     Total: {baseCurrency.symbol}{cartTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | Anticipo: {baseCurrency.symbol}{reservationAdvanceApplied.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | Saldo: {baseCurrency.symbol}{reservationBalanceDue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </p>
                  {isRecoveredUberOrder && (
                     <p className="text-[11px] mt-1 font-semibold text-amber-700">
                        Pedido bloqueado para cambios manuales. Debe convertirse en venta POS para confirmar Uber Eats.
                     </p>
                  )}
               </div>
            )}

            {/* Sidebar Footer */}
            <div className={`pos-ticket-footer flex-none bg-white border-t border-gray-200 p-4 shadow-inner ${isRetailMode ? 'supermarket-footer' : 'space-y-3'} ${isMobile ? 'hidden' : ''}`}>
               {/* DESKTOP FOOTER CONTENT (UNCHANGED) */}
               {
                  isRetailMode ? (
                     // --- RETAIL MODE FOOTER (HORIZONTAL) ---
                     <>
                        <div className="supermarket-footer-secondary min-w-0">
                           <ActionGrid
            allowHistory={canViewHistory}
                              actionRegion="other"
                              orientation="horizontal"
                              onAction={handleGridAction}
                              config={config}
                              parkedTicketsCount={recoverableDirectSaleTickets.length}
                              isReturnMode={isReturnMode}
                              hasCartItems={cart.length > 0}
                              globalDiscountValue={globalDiscount.value}
                              showLogout={false}
                              allowWaitList={!activeTable}
                              allowSave={canParkDirectSale}
                              hideFinancialClosings={isOrderTakerMode}
                           />
                        </div>
                        <SupermarketTicketSummary
                           tariffName={retailTariffName}
                           quantityDecimals={quantityPresentation.salesDecimals}
                           symbol={baseCurrency.symbol}
                           subtotal={cartSubtotal}
                           discount={discountAmount}
                           tax={cartTax}
                           total={cartTotal}
                           units={cart.reduce((acc, item) => acc + item.quantity, 0)}
                           points={pointsEarned}
                           status={<SyncStatusBadge online={navigator.onLine} state={syncState} />}
                        />
                        <div className="supermarket-checkout">
                           {renderDesktopTicketFooterActions()}
                           <ActionGrid
            allowHistory={canViewHistory}
                              actionRegion="ticket"
                              orientation="horizontal"
                              onAction={handleGridAction}
                              config={config}
                              parkedTicketsCount={recoverableDirectSaleTickets.length}
                              isReturnMode={isReturnMode}
                              hasCartItems={cart.length > 0}
                              globalDiscountValue={globalDiscount.value}
                              showLogout={false}
                              allowWaitList={!activeTable}
                              allowSave={canParkDirectSale}
                              hideFinancialClosings={isOrderTakerMode}
                           />
                           <div className="supermarket-checkout-buttons">
                              <button
                                 onClick={() => triggerSafetyGate('Cerrar Sesión', onLogout)}
                                 className="h-14 min-w-0 px-3 rounded-2xl font-black text-base border-2 border-red-100 bg-red-50 text-red-700 hover:bg-red-100 hover:border-red-200 shadow-lg shadow-red-100/60 transition-all active:scale-95 flex items-center justify-center gap-2.5"
                              >
                                 <LogOut size={22} />
                                 <span>Salir</span>
                              </button>
                              <button
                                 onClick={async (event) => {
                                    if (cart.length > 0 && canCheckoutWithFiscalPolicy) {
                                       void requestCheckout(event.timeStamp, true);
                                    } else if (!canCheckoutWithFiscalPolicy) {
                                       alert("No hay secuencias fiscales disponibles.");
                                    }
                                 }}
                                 disabled={cart.length === 0 || !canCheckoutWithFiscalPolicy}
                                 className={`h-14 min-w-0 px-3 rounded-2xl font-black text-lg shadow-xl active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2.5 ${!canCheckoutWithFiscalPolicy ? 'bg-red-100 text-red-500 cursor-not-allowed border-2 border-red-200' : 'bg-slate-900 text-white hover:bg-black'}`}
                              >
                                 <span>{checkoutActionLabel}</span>
                                 <ArrowRight size={24} />
                              </button>
                           </div>
                        </div>

                     </>
                  ) : (
                     // --- VISUAL MODE FOOTER (VERTICAL) ---
                     <>




                        {/* --- CONDITIONAL FOOTER --- */}
                        {(rightSidebarTab === 'CART' || isMobile) && (isKioskMode ? (
                           <div className="mt-auto pt-6 space-y-6">
                              {/* Simple Kiosk Totals */}
                              <div className="flex justify-between items-end px-2">
                                 <span className="text-xl font-bold text-gray-400">Total a Pagar</span>
                                 <span className="text-6xl font-black text-slate-900 tracking-tighter">{baseCurrency.symbol}{cartTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                              </div>

                              <button
                                 onClick={() => {
                                    if (cart.length > 0) {
                                       if (onKioskPay) onKioskPay();
                                       else alert("Kiosk Pay Not Implemented");
                                    }
                                 }}
                                 disabled={cart.length === 0}
                                 className={`w-full py-8 rounded-3xl font-black text-4xl shadow-2xl hover:scale-[1.02] active:scale-95 transition-all flex items-center justify-center gap-6 ${cart.length === 0 ? 'bg-gray-200 text-gray-400' : 'bg-emerald-600 text-white hover:bg-emerald-500 shadow-emerald-200'}`}
                              >
                                 <span>PAGAR AHORA</span>
                                 <ArrowRight size={48} />
                              </button>

                              <div className="text-center text-gray-400 text-sm font-medium">
                                 Toca para seleccionar método de pago
                              </div>
                           </div>
                        ) : (
                           <>
                              {activeTable && activeTableAccounts.length > 1 && (
                                 <div className="flex w-full justify-center pb-2">
                                    {renderTableAccountNavigator()}
                                 </div>
                              )}

                              {/* --- BLOQUE DE TOTALES --- */}
                              <div className="space-y-2 pt-3 border-t border-dashed border-gray-200">
                                 <div className="flex justify-between items-center text-sm font-extrabold text-slate-700">
                                    <span>SUBTOTAL</span>
                                    <span>{formatCurrency(cartSubtotal, baseCurrency.symbol)}</span>
                                 </div>
                                 {discountAmount > 0 && (
                                    <div className="flex justify-between items-center text-xs font-black text-red-500">
                                       <span>DESCUENTO</span>
                                       <span>-{formatCurrency(discountAmount, baseCurrency.symbol)}</span>
                                    </div>
                                 )}
                                 <div className="text-sm font-extrabold text-slate-700">
                                    <div className="flex items-center justify-between gap-2">
                                       <span className="flex items-center gap-1.5">
                                          IMPUESTOS
                                          {combinedTaxBreakdown.length > 0 && (
                                             <button
                                                type="button"
                                                onClick={() => setShowTaxBreakdown(value => !value)}
                                                className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-slate-200 text-[9px] font-black leading-none text-slate-500 hover:bg-slate-50"
                                                title={showTaxBreakdown ? 'Ocultar desglose de impuestos' : 'Ver desglose de impuestos'}
                                                aria-expanded={showTaxBreakdown}
                                             >
                                                {showTaxBreakdown ? '\u2212' : 'i'}
                                             </button>
                                          )}
                                          {primaryTaxLabel && !showTaxBreakdown && (
                                             <span className="text-[10px] font-bold uppercase tracking-wide text-slate-400">
                                                {primaryTaxLabel}
                                             </span>
                                          )}
                                       </span>
                                       <span className="shrink-0 tabular-nums">{formatCurrency(cartTax, baseCurrency.symbol)}</span>
                                    </div>
                                    {showTaxBreakdown && combinedTaxBreakdown.length > 0 && (
                                       <div className="mt-1 space-y-0.5 pl-1">
                                          {combinedTaxBreakdown.map((tax) => (
                                             <div key={tax.id} className="flex items-center justify-between gap-4 text-[11px] font-semibold text-slate-600">
                                                <span>{tax.label}</span>
                                                <span className="font-bold tabular-nums text-slate-700">{formatCurrency(tax.amount, baseCurrency.symbol)}</span>
                                             </div>
                                          ))}
                                       </div>
                                    )}
                                 </div>

                                 <div className="flex items-end justify-between gap-4 pt-3">
                                    <div className="space-y-1">
                                       <p className="text-[10px] text-slate-400 font-black uppercase tracking-[0.28em]">Total</p>
                                       {pointsEarned > 0 && <p className="text-[10px] font-bold text-purple-500">+{pointsEarned} Puntos</p>}
                                       {!isMobile && cart.length > 0 && (
                                          <button
                                             onClick={handleClearFreshCartItems}
                                             disabled={!hasClearableFreshItems}
                                             aria-label="Borrar artículos nuevos del ticket"
                                             title={hasClearableFreshItems ? 'Borrar artículos nuevos' : 'No hay artículos nuevos para borrar'}
                                             className={`mt-1 flex h-8 w-8 items-center justify-center rounded-xl border transition-all ${hasClearableFreshItems
                                                ? 'border-rose-200 bg-rose-50 text-rose-500 hover:border-rose-300 hover:bg-rose-100 hover:text-rose-700'
                                                : 'cursor-not-allowed border-slate-100 bg-slate-50 text-slate-300'}`}
                                          >
                                             <Trash2 size={15} strokeWidth={2.3} />
                                          </button>
                                       )}
                                    </div>
                                    <div className="pos-ticket-total text-right text-[2.65rem] font-black text-slate-900 leading-none tracking-tighter">
                                       {formatCurrency(cartTotal, baseCurrency.symbol)}
                                    </div>
                                 </div>
                              </div>

                               <div className="pos-ticket-checkout flex items-center gap-2 pt-4 px-1">
                                 {renderDesktopTicketFooterActions()}
                                 {!isRestaurantMode ? (
                                    <>
                                       <button
                                          onClick={() => triggerSafetyGate('Cerrar Sesión', onLogout)}
                                          className="h-14 min-w-0 flex-1 px-1 rounded-2xl font-black text-[11px] uppercase tracking-[0.06em] border-2 border-red-100 bg-red-50 text-red-600 hover:bg-red-100 hover:border-red-200 shadow-lg shadow-red-100/60 transition-all active:scale-95 flex items-center justify-center gap-2"
                                       >
                                          <LogOut size={26} strokeWidth={2.4} />
                                          <span className="sr-only">Salir</span>
                                       </button>
                                       <button
                                          onClick={async (event) => {
                                             if (cart.length > 0 && canCheckoutWithFiscalPolicy) {
                                                void requestCheckout(event.timeStamp, true);
                                             } else if (!canCheckoutWithFiscalPolicy) {
                                                alert("No hay secuencias fiscales disponibles.");
                                             }
                                          }}
                                          disabled={cart.length === 0 || !canCheckoutWithFiscalPolicy}
                                          className={`h-14 min-w-0 flex-[1.15] px-1 rounded-2xl font-black text-[12px] uppercase tracking-[0.06em] shadow-xl hover:scale-[1.02] active:scale-95 transition-all disabled:opacity-70 disabled:cursor-not-allowed flex items-center justify-center gap-2.5 ${!canCheckoutWithFiscalPolicy ? 'bg-red-100 text-red-500 cursor-not-allowed border-2 border-red-200' : 'bg-emerald-600 text-white hover:bg-emerald-500 disabled:bg-slate-200 disabled:text-slate-400 disabled:shadow-slate-100'}`}
                                       >
                                          <span className="text-[26px] font-black leading-none" aria-hidden="true">$</span>
                                          <span className="sr-only">{checkoutActionLabel}</span>
                                       </button>
                                    </>
                                 ) : (
                                    <>
                                       <button
                                          onClick={() => triggerSafetyGate('Cerrar Sesión', onLogout)}
                                          className="h-14 min-w-0 flex-1 px-1 rounded-2xl font-black text-[11px] uppercase tracking-[0.06em] border-2 border-red-100 bg-red-50 text-red-600 hover:bg-red-100 hover:border-red-200 shadow-lg shadow-red-100/60 transition-all active:scale-95 flex items-center justify-center gap-2"
                                       >
                                          <LogOut size={26} strokeWidth={2.4} />
                                          <span className="sr-only">Salir</span>
                                       </button>
                                       <button
                                          onClick={async (event) => {
                                             if (cart.length > 0) {
                                                void requestCheckout(event.timeStamp, false);
                                             }
                                          }}
                                          disabled={cart.length === 0}
                                          className="h-14 min-w-0 flex-[1.15] flex items-center justify-center gap-2.5 rounded-2xl font-black text-[13px] uppercase tracking-[0.14em] bg-emerald-600 text-white hover:bg-emerald-500 shadow-xl hover:shadow-md transition-all active:scale-95 disabled:bg-slate-200 disabled:text-slate-400 disabled:opacity-100 disabled:cursor-not-allowed"
                                       >
                                          <span className="text-[26px] font-black leading-none" aria-hidden="true">$</span>
                                          <span className="sr-only">{isOrderTakerMode ? 'Guardar pedido' : 'Cobrar'}</span>
                                       </button>
                                    </>
                                 )}
                              </div>
                           </>
                        ))}
                     </>
                  )
               }
            </div >
         </div>

         {/* MOBILE STICKY FOOTER */}
         {
            isMobile && mobileView === 'TICKET' && rightSidebarTab === 'CART' && (
               <div
                  ref={mobileFooterRef}
                  data-testid="portrait-ticket-actions"
                  className="pos-portrait-ticket-actions fixed left-0 right-0 bg-white border-t border-gray-100 p-4 shadow-[0_-10px_30px_rgba(0,0,0,0.05)] z-50 animate-in slide-in-from-bottom-5"
                  style={mobileFooterStyle}
               >
                  {activeTable && activeTableAccounts.length > 1 && (
                     <div className="flex w-full justify-center pb-3">
                        {renderTableAccountNavigator()}
                     </div>
                  )}
                  {!isCompactHandheld && (
                  <div className="handheld-checkout-tools flex justify-between items-center mb-4 px-2 gap-3">
                     <div className="flex gap-2 overflow-x-auto overflow-y-hidden no-scrollbar pr-1">
                        <button onClick={() => {
                           if (blockRecoveredUberOrderMutation('aplicar descuentos')) return;
                           setShowGlobalDiscount(true);
                        }} className="flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-blue-600 px-2 text-white shadow-sm shadow-blue-600/25 active:scale-95">
                           <Percent size={18} />
                           <span className="text-[9px] font-bold uppercase">Desc.</span>
                        </button>
                        <button onClick={() => {
                           if (blockRecoveredUberOrderMutation('aplicar cupones')) return;
                           setShowCouponModal(true);
                        }} className="flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-blue-600 px-2 text-white shadow-sm shadow-blue-600/25 active:scale-95">
                           <QrCode size={18} />
                           <span className="text-[9px] font-bold uppercase">Cupón</span>
                        </button>
                        {isRestaurantMode && <button type="button" onClick={() => setShowTableSellerModal(true)} disabled={!activeTable || activeTableAccounts.length === 0} className="flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-blue-600 px-2 text-white shadow-sm shadow-blue-600/25 active:scale-95 disabled:opacity-40">
                           <UserCheck size={18} />
                           <span className="text-[9px] font-bold uppercase">Vendedor</span>
                        </button>}
                        {canReceiveConsignments && (
                           <button onClick={() => {
                              setShowConsignmentModal(true);
                              setConsignmentError(null);
                           }} className="flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-emerald-600 px-2 text-white shadow-sm shadow-emerald-600/25 active:scale-95">
                              <Package size={18} />
                              <span className="text-[9px] font-bold uppercase">Cons.</span>
                           </button>
                        )}
                        {!hideTableExtras && (
                           <>
                              {canParkDirectSale && (
                                 <button onClick={openParkAliasModal} className="flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-orange-500 px-2 text-white shadow-sm shadow-orange-500/25 active:scale-95">
                                    <Save size={18} />
                                    <span className="text-[9px] font-bold uppercase">Grd.</span>
                                 </button>
                              )}
                              {canParkDirectSale && (
                                 <button onClick={() => setShowParkedList(!showParkedList)} className="relative flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-orange-500 px-2 text-white shadow-sm shadow-orange-500/25 active:scale-95">
                                    <Inbox size={18} />
                                    <span className="text-[9px] font-bold uppercase">Esp.</span>
                                    {recoverableDirectSaleTickets.length > 0 && <span className="absolute -top-1 -right-1 w-2 h-2 bg-orange-500 rounded-full"></span>}
                                 </button>
                              )}
                              <button onClick={openReservationModal} className="flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-orange-500 px-2 text-white shadow-sm shadow-orange-500/25 active:scale-95">
                                 <StickyNote size={18} />
                                 <span className="text-[9px] font-bold uppercase">Res.</span>
                              </button>
                              <button onClick={openRecoverReservationModal} className="flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-blue-600 px-2 text-white shadow-sm shadow-blue-600/25 active:scale-95">
                                 <QrCode size={18} />
                                 <span className="text-[9px] font-bold uppercase">Rec.</span>
                              </button>
                           </>
                        )}
                        {activeTerminalConfig?.operational?.usa_modulos_cocina && (
                           <button onClick={() => { void handleDispatchCommand(); }} className="flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-orange-500 px-2 text-white shadow-sm shadow-orange-500/25 active:scale-95">
                              <ChefHat size={18} />
                              <span className="text-[9px] font-bold uppercase">March.</span>
                           </button>
                        )}
                        {!hideTableExtras && (
                           <button aria-label="Asistencia" title="Asistencia" onClick={() => onOpenAttendance()} className="flex h-12 min-w-[58px] flex-col items-center justify-center gap-0.5 rounded-xl bg-emerald-600 px-2 text-white shadow-sm shadow-emerald-600/25 active:scale-95">
                              <Clock size={18} />
                              <span className="text-[9px] font-bold uppercase">Asist.</span>
                           </button>
                        )}
                     </div>
                     <div className="text-right">
                        <span className="text-[10px] font-bold text-gray-400 uppercase block">Subtotal: {baseCurrency.symbol}{cartSubtotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        {discountAmount > 0 && <span className="text-[10px] font-bold text-red-500 uppercase block">Desc: -{baseCurrency.symbol}{discountAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>}
                     </div>
                  </div>
                  )}
                  {isRetailMode && !isCompactHandheld && <p className="mb-2 text-right text-xs font-bold text-purple-800" role="status">Tarifa: {retailTariffName}</p>}
                  <div className={`flex items-center gap-4 ${isRetailMode ? 'supermarket-mobile-checkout' : ''}`}>
                     <TicketTotalStatusRow className="flex-1 min-w-0" status={isRetailMode ? <SyncStatusBadge online={navigator.onLine} state={syncState} /> : undefined}>
                        <div className="min-w-0">
                        <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest block leading-none mb-1">Total</span>
                        <span className="text-3xl font-black text-gray-900 tracking-tighter leading-none">{baseCurrency.symbol}{cartTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        </div>
                     </TicketTotalStatusRow>
                     <button
                        onClick={async (event) => {
                           if (cart.length > 0 && canCheckoutWithFiscalPolicy) {
                              void requestCheckout(event.timeStamp, false);
                           }
                        }}
                        disabled={cart.length === 0 || !canCheckoutWithFiscalPolicy}
                        className="bg-blue-600 text-white px-8 py-4 rounded-2xl font-black text-lg shadow-lg shadow-blue-200 active:scale-95 transition-all flex items-center gap-2"
                     >
                        <span>{isOrderTakerMode ? 'GUARDAR PEDIDO' : isRecoveredUberOrder ? 'FACTURAR UBER' : activeRecoveredReservation ? 'COBRAR SALDO' : 'COBRAR'}</span>
                        <ArrowRight size={20} />
                     </button>
                  </div>
               </div>
            )
         }

         {/* Modals & Overlays */}
         {
            showSafetyGate && safetyAction && (
               <SafetyGateModal
                  isOpen={showSafetyGate}
                  onClose={() => setShowSafetyGate(false)}
                  onConfirm={safetyAction.callback}
                  actionName={safetyAction.name}
                  isCritical={safetyAction.isCritical}
               />
            )
         }
         {showSplitModal && (
            <SplitTicketModal
               originalItems={cart}
               currencySymbol={baseCurrency.symbol}
               onClose={() => setShowSplitModal(false)}
               onConfirm={handleSplitConfirm}
            />
         )}
         <InteractionProgress ref={checkoutProgressRef}/>
         {showPaymentModal && <UnifiedPaymentModal compactHandheld={isCompactHandheld} retainedPaymentIntent={retainedDispatchPayment} retainedOfflineCash={retainedOfflineCash} receiptOnlyInitialTransaction={receiptOnlyInitialTransaction} recoverCommittedReceipt={completeCommittedFiscalReceipt} openingTrace={paymentModalTraceRef.current} total={amountDueNow} items={cart} taxAmount={nextPaymentFractionPart && cartTotal > 0 ? cartTax * (amountDueNow / cartTotal) : cartTax} currencySymbol={baseCurrency.symbol} config={config} onClose={() => {
            finishInteraction(paymentModalTraceRef.current, 'cancelled');
            recordCheckoutDiagnostic('PAYMENT_CLOSE');
            // Closing the charge screen abandons the attempt: never keep the box locked on it.
            paymentFinalizationInFlightRef.current = false;
            paymentFinalizationStartedAtRef.current = 0;
            setReceiptOnlyInitialTransaction(null);setShowPaymentModal(false);
            if (returnToTableMapAfterPayment && onOpenTableMap) {
               setReturnToTableMapAfterPayment(false);
               onOpenTableMap();
            }
         }} paymentOperationId={activeV3Reservation?.claimId} paymentIdNamespace={(():string=>{const cartKey=currentFiscalCheckoutCartIdentity();if(!paymentAttemptRef.current||paymentAttemptRef.current.cartKey!==cartKey)paymentAttemptRef.current={cartKey,id:stableCheckoutAttemptId(cartKey,()=>createUuid())};return paymentAttemptRef.current.id;})()} paymentOperationDate={activeV3Reservation?.invoiceDate} onFiscalAttemptClosed={onFiscalAttemptClosed} offlineFiscalReserve={offlineFiscalReserveInfo} fiscalReserveWarning={fiscalReserveAlert?.tone === 'warning' ? fiscalReserveAlert.message : undefined} amountChangeNotice={amountChangeNotice} beforePaymentEffects={beforeV3PaymentEffects} validatePaymentAuthority={validatePaymentModalAuthority} onConfirm={handlePaymentConfirm} themeColor={config.themeColor} customer={effectiveSelectedCustomer} isDelinquent={isDelinquent} users={users} roles={roles} isMaster={isMaster} currentUser={currentUser} isRestaurantMode={isRestaurantMode} isInstallmentPayment={isIntermediateFractionPayment} />}
         {showLoyaltyModal && <LoyaltyScanModal onClose={() => setShowLoyaltyModal(false)} onScan={handleLoyaltyScan} />}
         {showTableSellerModal && activeTable && <TableSellerModal
            tableName={activeTable.nombre || activeTable.name || 'Mesa'}
            users={users}
            selectedSellerId={activeTableSellerId}
            assigning={assigningTableSeller}
            onSelect={sellerId => { void handleAssignTableSeller(sellerId); }}
            onClose={() => setShowTableSellerModal(false)}
         />}
         {editingItem && <CartItemOptionsModal
            item={editingItem}
            readCartItemErpAvailableStock={readCartItemErpAvailableStock}
            quantityDecimals={quantityPresentation.salesDecimals}
            config={config}
            users={users}
            salesUsers={salesUsers}
            lockedSalespersonName={activeTableSellerId ? resolveSalespersonLabel(activeTableSellerId) : undefined}
            roles={roles}
            onClose={() => setEditingItem(null)}
            onUpdate={(updatedItem, cartIdToDelete) => {
               if (!cartItemEditCapabilities.annotationOnly) {
                  void updateCartItem(updatedItem, cartIdToDelete);
                  return;
               }
               if (!updatedItem || cartIdToDelete) return;
               void updateCartItem(preserveCartItemCommercialFields(editingItem, updatedItem));
            }}
            canApplyDiscount={cartItemEditCapabilities.canApplyDiscount && !isKdsReturnedCartItem(editingItem)}
            canOverridePrice={cartItemEditCapabilities.canOverridePrice && !isKdsReturnedCartItem(editingItem)}
            canEditQuantity={cartItemEditCapabilities.canEditQuantity && !editingItem.dispatched}
            canVoidItem={cartItemEditCapabilities.canVoidItem && !editingItem.dispatched}
         />}
         <InventoryPresentationDialogHost picker={presentationPicker}>
            {({ product }) => product.inventoryPresentationMaster && <>
               {renderPresentationWarning(!hasFormattedPresentationLine)}
               <ArticleFormatSelector
                  {...salePresentationProps(product, product.inventoryPresentationMaster)}
                  confirming={confirmingPresentation}
                  confirmationMessage={presentationConfirmationMessage}
                  onClose={() => {
                     clearRetailFormatSearch(retailPresentationSearch.current);
                     clearPresentationSelection();
                  }}
                  onSelect={format => { void confirmSalePresentation(product, format.id); }}
               />
            </>}
         </InventoryPresentationDialogHost>
         {formatSelection?.product.article_formats && <ArticleFormatSelector itemName={formatSelection.product.name} dto={formatSelection.product.article_formats} variantId={formatSelection.variantId} tariffId={activeTariffId} baseTariffPrice={formatSelection.basePrice} stockBase={getScopedProductStock(formatSelection.product) - (committedByProduct[formatSelection.product.id] || 0) - formatStockDemand(cart,formatSelection.product.id)} currencySymbol={baseCurrency.symbol} onClose={() => {
            clearRetailFormatSearch(formatSelection.isCurrentSearch);
            setFormatSelection(null);
         }} onSelect={(format,price) => {
            void addSelectedFormat(formatSelection.product,format,price,1,formatSelection.modifiers).then(added => {
               if (added && formatSelection.isCurrentSearch) clearRetailFormatSearch(formatSelection.isCurrentSearch);
            });
         }} />}
         {selectedProductForVariants && <ProductVariantSelector product={selectedProductForVariants} productSalesPrice={getProductPrice(selectedProductForVariants)} currencySymbol={baseCurrency.symbol} onClose={() => setSelectedProductForVariants(null)} onConfirm={handleVariantConfirm} />}
         {productForScale && saleScaleContext && <ScaleModal key={JSON.stringify(saleScaleContext)}
            scales={saleScaleContext.scales} defaultScaleId={saleScaleContext.defaultScaleId}
            product={productForScale} currencySymbol={baseCurrency.symbol} onClose={() => setProductForScale(null)}
            onConfirm={(w, weightPresentation) => {
               try { assertCurrentScaleContext(saleScaleContext, config, activeTerminalId); }
               catch (error) { setErrorToast(error instanceof Error ? error.message : 'La balanza cambió.'); setProductForScale(null); return; }
               addToCart({ ...productForScale, weightPresentation } as CartItem, isReturnMode ? -w : w); setProductForScale(null); }} />}
         {
            showGlobalDiscount && <GlobalDiscountModal currentSubtotal={cartSubtotal} currencySymbol={baseCurrency.symbol} initialValue={globalDiscount.value.toString()} initialType={globalDiscount.type} themeColor={config.themeColor} onClose={() => setShowGlobalDiscount(false)} onConfirm={async (val, type) => {
               const numVal = parseFloat(val) || 0;
               const isSubtotalizedMutation = hasSubtotalizedCart;
               if (!(await authorizeSubtotalizedEdit('Modificar descuento de ticket subtotalizado'))) return;
               const authorized = await requestApproval({
                  permission: 'POS_DISCOUNT',
                  actionDescription: 'Aplicar Descuento Global',
                  context: {
                     newValue: type === 'PERCENT'
                        ? numVal
                        : (cartSubtotal > 0 ? (numVal / cartSubtotal) * 100 : 0),
                     originalValue: cartSubtotal,
                  }
               });
               if (!authorized) return;

               if (isSubtotalizedMutation) onUpdateCart(current => clearCartSubtotalization(current));
               setGlobalDiscount({ value: numVal, type });
               setShowGlobalDiscount(false);
               returnToTicketView();
            }} />
         }

         <SupervisorModal {...supervisorModalProps} users={users} />

         {
            showConsignmentModal && (
               <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                  <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl animate-in zoom-in-95 duration-200">
                     <div className="flex items-center justify-between border-b border-gray-100 px-5 py-4">
                        <div className="flex items-center gap-3">
                           <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-cyan-50 text-cyan-700">
                              <Package size={20} />
                           </div>
                           <div>
                              <h3 className="text-lg font-black text-gray-800">Consignaciones ERP</h3>
                              <p className="text-[10px] font-black uppercase tracking-[0.22em] text-gray-400">Búsqueda on-demand</p>
                           </div>
                        </div>
                        <button onClick={() => setShowConsignmentModal(false)} className="p-2 hover:bg-gray-100 rounded-full text-gray-400">
                           <X size={20} />
                        </button>
                     </div>

                     <div className="border-b border-gray-100 p-4">
                        <div className="flex flex-col gap-2 sm:flex-row">
                           <div className="relative flex-1">
                              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                              <input
                                 value={consignmentSearchTerm}
                                 onChange={(e) => setConsignmentSearchTerm(e.target.value)}
                                 onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                       e.preventDefault();
                                       handleSearchConsignments();
                                    }
                                 }}
                                 placeholder="Documento, cliente, producto..."
                                 className="w-full rounded-xl bg-gray-100 py-3 pl-10 pr-3 text-sm font-bold outline-none transition-all focus:bg-white focus:ring-2 focus:ring-cyan-500"
                              />
                           </div>
                           <button
                              type="button"
                              onClick={handleSearchConsignments}
                              disabled={isSearchingConsignments}
                              className="inline-flex items-center justify-center gap-2 rounded-xl bg-cyan-700 px-5 py-3 text-sm font-black text-white shadow-sm transition-all hover:bg-cyan-800 disabled:cursor-not-allowed disabled:opacity-60"
                           >
                              {isSearchingConsignments ? <RefreshCw size={16} className="animate-spin" /> : <Search size={16} />}
                              Buscar
                           </button>
                        </div>
                        {consignmentError && (
                           <div className="mt-3 rounded-xl border border-amber-100 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-700">
                              {consignmentError}
                           </div>
                        )}
                     </div>

                     <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[280px_minmax(0,1fr)]">
                        <div className="min-h-0 overflow-y-auto border-r border-gray-100 bg-gray-50 p-3">
                           {consignmentResults.length === 0 ? (
                              <div className="flex h-full min-h-[180px] items-center justify-center text-center text-xs font-bold uppercase tracking-widest text-gray-400">
                                 Busca una consignación
                              </div>
                           ) : (
                              <div className="space-y-2">
                                 {consignmentResults.map((consignment) => {
                                    const isSelected = selectedConsignment?.id === consignment.id;
                                    return (
                                       <button
                                          key={String(consignment.id)}
                                          type="button"
                                          onClick={() => handleOpenConsignment(consignment)}
                                          className={`w-full rounded-xl border p-3 text-left transition-all ${isSelected ? 'border-cyan-200 bg-white shadow-sm ring-2 ring-cyan-50' : 'border-gray-100 bg-white hover:border-cyan-100'}`}
                                       >
                                          <p className="truncate text-sm font-black text-gray-800">{getConsignmentDocumentNo(consignment) || consignment.id}</p>
                                          <p className="mt-1 truncate text-[11px] font-bold text-gray-500">{getConsignmentCustomerName(consignment) || 'Cliente no especificado'}</p>
                                          {consignment.status && (
                                             <span className="mt-2 inline-flex rounded-full bg-gray-100 px-2 py-0.5 text-[9px] font-black uppercase tracking-wide text-gray-500">
                                                {consignment.status}
                                             </span>
                                          )}
                                       </button>
                                    );
                                 })}
                              </div>
                           )}
                        </div>

                        <div className="min-h-0 overflow-y-auto p-4">
                           {isLoadingConsignment ? (
                              <div className="flex h-full min-h-[240px] items-center justify-center gap-2 text-sm font-black text-cyan-700">
                                 <RefreshCw size={18} className="animate-spin" />
                                 Cargando consignación
                              </div>
                           ) : selectedConsignment ? (
                              <div className="space-y-4">
                                 <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                                    <div>
                                       <p className="text-[10px] font-black uppercase tracking-[0.22em] text-cyan-600">Documento</p>
                                       <h4 className="text-xl font-black text-gray-900">{getConsignmentDocumentNo(selectedConsignment)}</h4>
                                       <p className="text-sm font-bold text-gray-500">{getConsignmentCustomerName(selectedConsignment) || 'Cliente no especificado'}</p>
                                    </div>
                                    <button
                                       type="button"
                                       onClick={() => handleAddAllConsignmentLines(selectedConsignment)}
                                       className="inline-flex items-center justify-center gap-2 rounded-xl bg-gray-900 px-4 py-3 text-sm font-black text-white transition-all hover:bg-gray-800"
                                    >
                                       <PlusCircle size={17} />
                                       Agregar todo
                                    </button>
                                 </div>

                                 <div className="overflow-hidden rounded-xl border border-gray-100">
                                    {getConsignmentLines(selectedConsignment).map((line) => {
                                       const product = consignmentSyncService.findMatchingProduct(line, products);
                                       const quantity = getConsignmentLineQuantity(line);
                                       const price = getConsignmentLinePrice(line, product ? getProductPrice(product) : 0);
                                       return (
                                          <div key={String(line.id)} className="flex flex-col gap-3 border-b border-gray-100 p-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
                                             <div className="min-w-0">
                                                <p className="truncate text-sm font-black text-gray-800">{getConsignmentLineProductName(line)}</p>
                                                <p className="text-[11px] font-bold text-gray-500">
                                                   {quantity} x {baseCurrency.symbol}{price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                                </p>
                                                <p className={`mt-1 text-[10px] font-black uppercase tracking-wide ${product ? 'text-emerald-600' : 'text-amber-600'}`}>
                                                   {product ? `Vinculado: ${product.name}` : 'Requiere actualización de catálogo'}
                                                </p>
                                             </div>
                                             <button
                                                type="button"
                                                onClick={() => handleAddConsignmentLine(selectedConsignment, line)}
                                                className="inline-flex items-center justify-center gap-2 rounded-xl border border-cyan-100 bg-cyan-50 px-4 py-2.5 text-xs font-black uppercase tracking-wide text-cyan-700 transition-all hover:bg-cyan-100 disabled:cursor-not-allowed disabled:opacity-50"
                                             >
                                                <Plus size={14} />
                                                Agregar
                                             </button>
                                          </div>
                                       );
                                    })}
                                 </div>
                              </div>
                           ) : (
                              <div className="flex h-full min-h-[240px] items-center justify-center text-center text-xs font-bold uppercase tracking-widest text-gray-400">
                                 Selecciona una consignación
                              </div>
                           )}
                        </div>
                     </div>
                  </div>
               </div>
            )
         }

         {
            showCouponModal && (
               <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
                  <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden animate-in zoom-in-95 duration-200">
                     <div className="p-6">
                        <div className="flex justify-between items-center mb-6">
                           <h3 className="text-xl font-black text-gray-800 flex items-center gap-2">
                              <QrCode className="text-blue-600" />
                              Canjear Cupón
                           </h3>
                           <button onClick={() => setShowCouponModal(false)} className="p-2 hover:bg-gray-100 rounded-full text-gray-400">
                              <X size={20} />
                           </button>
                        </div>

                        <div className="space-y-4">
                           <div>
                              <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-2">Código del Cupón</label>
                              <input
                                 autoFocus
                                 type="text"
                                 value={couponCode}
                                 onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
                                 className="w-full text-center text-2xl font-black tracking-widest p-4 bg-gray-50 border-2 border-gray-200 rounded-xl outline-none focus:border-blue-500 focus:bg-white transition-all uppercase placeholder-gray-300"
                                 placeholder="XXXX-XXXX"
                                 onKeyDown={(e) => e.key === 'Enter' && handleRedeemCoupon()}
                              />
                           </div>

                           <button
                              onClick={handleRedeemCoupon}
                              className="w-full py-4 bg-blue-600 text-white rounded-xl font-bold text-lg shadow-lg hover:bg-blue-700 active:scale-95 transition-all flex items-center justify-center gap-2"
                           >
                              <Check size={20} />
                              Validar y Aplicar
                           </button>

                           {isMobile && (
                              <button
                                 type="button"
                                 onClick={() => setIsScannerOpen(true)}
                                 className="w-full py-3.5 border-2 border-blue-100 bg-blue-50 text-blue-700 rounded-xl font-bold transition-all hover:bg-blue-100 active:scale-95 flex items-center justify-center gap-2"
                              >
                                 <ScanBarcode size={20} />
                                 Escanear QR
                              </button>
                           )}
                        </div>
                     </div>
                  </div>
               </div>
            )
         }

         {
            showReservationModal && (
               <div className="fixed inset-0 z-[120] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
                  <div className="bg-white rounded-[2rem] w-full max-w-lg shadow-2xl overflow-hidden">
                     <div className="p-6 border-b bg-amber-50 flex justify-between items-center">
                        <h3 className="font-black text-xl text-amber-900 flex items-center gap-2">
                           <StickyNote size={20} />
                           {isEditingRecoveredReservation ? 'Actualizar Reserva' : 'Reserva / Hold'}
                        </h3>
                        <button onClick={() => setShowReservationModal(false)} className="p-2 hover:bg-amber-100 rounded-full text-amber-700">
                           <X size={18} />
                        </button>
                     </div>
                     <div className="p-6 space-y-4">
                        {isEditingRecoveredReservation && activeRecoveredReservation && (
                           <div className="p-3 rounded-xl border border-amber-200 bg-amber-50 text-amber-800 text-xs font-bold">
                              Editando {activeRecoveredReservation.code}. Se guardará con la misma referencia y QR.
                           </div>
                        )}

                        <div>
                           <label className="block text-[11px] font-black text-gray-500 uppercase tracking-widest mb-2">Cliente (Obligatorio)</label>
                           <select
                              value={reservationCustomerId}
                              onChange={(e) => setReservationCustomerId(e.target.value)}
                              className="w-full p-3 rounded-xl border border-gray-200 font-bold text-sm outline-none focus:ring-2 focus:ring-amber-100"
                           >
                              <option value="">Seleccionar Cliente</option>
                              {(customers || []).map(c => (
                                 <option key={c.id} value={c.id}>{c.name}</option>
                              ))}
                           </select>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                           <div>
                              <label className="block text-[11px] font-black text-gray-500 uppercase tracking-widest mb-2">Monto de Abono</label>
                              <input
                                 type="number"
                                 min={0}
                                 step="0.01"
                                 value={reservationAdvanceInput}
                                 onChange={(e) => setReservationAdvanceInput(e.target.value)}
                                 className="w-full p-3 rounded-xl border border-gray-200 font-bold text-sm outline-none focus:ring-2 focus:ring-amber-100"
                              />
                           </div>
                           <div>
                              <label className="block text-[11px] font-black text-gray-500 uppercase tracking-widest mb-2">Fecha de Entrega</label>
                              <input
                                 type="date"
                                 value={reservationDeliveryDate}
                                 onChange={(e) => setReservationDeliveryDate(e.target.value)}
                                 className="w-full p-3 rounded-xl border border-gray-200 font-bold text-sm outline-none focus:ring-2 focus:ring-amber-100"
                              />
                           </div>
                        </div>

                        <div className="p-3 rounded-xl border border-amber-200 bg-amber-50 text-amber-800 text-xs">
                           Vigencia: {reservationPolicy.validityDays} día(s)
                           {reservationPolicy.requireAdvance && (
                              <span> • Anticipo mínimo: {reservationPolicy.minimumAdvancePercent}%</span>
                           )}
                        </div>

                        <div className="p-4 rounded-xl border border-gray-100 bg-gray-50 text-sm">
                           <div className="flex justify-between font-bold text-gray-600">
                              <span>Total Reserva</span>
                              <span>{baseCurrency.symbol}{cartTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                           </div>
                           <div className="flex justify-between text-gray-500 mt-1">
                              <span>Saldo estimado</span>
                              <span>{baseCurrency.symbol}{Math.max(0, cartTotal - (parseFloat(reservationAdvanceInput || '0') || 0)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                           </div>
                        </div>
                     </div>
                     <div className="px-6 pb-6 flex justify-end gap-3">
                        <button onClick={() => setShowReservationModal(false)} className="px-4 py-2 rounded-xl border border-gray-200 text-gray-600 font-bold hover:bg-gray-50">
                           Cancelar
                        </button>
                        <button onClick={handleCreateReservation} className="px-5 py-2.5 rounded-xl bg-amber-600 text-white font-black hover:bg-amber-700 transition-all">
                           {isEditingRecoveredReservation ? 'Actualizar Reserva' : 'Guardar Reserva'}
                        </button>
                     </div>
                  </div>
               </div>
            )
         }

         {
            showRecoverReservationModal && (
               <div className="fixed inset-0 z-[120] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
                  <div className="bg-white rounded-[2rem] w-full max-w-2xl shadow-2xl overflow-hidden">
                     <div className="p-6 border-b bg-teal-50 flex justify-between items-center">
                        <h3 className="font-black text-xl text-teal-900 flex items-center gap-2">
                           <QrCode size={20} />
                           Reservas y Pedidos
                        </h3>
                        <button onClick={closeRecoverReservationModal} className="p-2 hover:bg-teal-100 rounded-full text-teal-700">
                           <X size={18} />
                        </button>
                     </div>
                     <div className="p-6 space-y-4">
                        <div className="flex gap-2">
                           <div className="flex-1 relative">
                              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                              <input
                                 type="text"
                                 value={reservationSearchTerm}
                                 onChange={(e) => setReservationSearchTerm(e.target.value)}
                                 placeholder="Buscar por cliente, código, display o ID..."
                                 className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-gray-200 font-bold text-sm outline-none focus:ring-2 focus:ring-teal-100"
                              />
                           </div>
                           <button
                              onClick={() => loadUberPendingOrders().catch(console.error)}
                              className="px-4 py-2.5 rounded-xl border border-slate-200 bg-white text-slate-700 font-bold hover:bg-slate-50"
                           >
                              Actualizar
                           </button>
                           <button
                              onClick={() => {
                                 if (isMobile) {
                                    closeRecoverReservationModal();
                                    setIsScannerOpen(true);
                                    return;
                                 }

                                 setSuccessToast('Escanee la reserva con el lector QR del equipo.');
                                 setTimeout(() => setSuccessToast(null), 2200);
                              }}
                              className="px-4 py-2.5 rounded-xl border border-teal-200 bg-teal-50 text-teal-700 font-bold hover:bg-teal-100"
                           >
                              {isMobile ? 'Escanear QR' : 'Leer con Lector'}
                           </button>
                        </div>

                        {!isMobile && (
                           <div className="rounded-xl border border-sky-100 bg-sky-50 px-3 py-2.5">
                              <p className="text-[11px] font-black uppercase tracking-[0.14em] text-sky-600">
                                 Desktop
                              </p>
                              <p className="mt-1 text-xs font-semibold text-sky-900">
                                 El lector QR funciona como teclado. No hace falta abrir la cámara para recuperar reservas o pedidos Uber Eats.
                              </p>
                           </div>
                        )}

                        {reservationCustomerFilterId && (
                           <div className="flex items-center justify-between rounded-xl border border-teal-100 bg-teal-50 px-3 py-2">
                              <p className="text-xs font-bold text-teal-800">
                                 Mostrando reservas activas de {reservationFilterCustomerName}
                              </p>
                              <button
                                 onClick={openRecoverReservationModal}
                                 className="text-[11px] font-black uppercase text-teal-700 hover:text-teal-900"
                              >
                                 Ver todas
                              </button>
                           </div>
                        )}

                        {!reservationCustomerFilterId && (
                           <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
                              <span className="text-[11px] font-black uppercase tracking-[0.18em] text-slate-500">
                                 Uber Eats
                              </span>
                              <span className="rounded-full bg-black px-2 py-0.5 text-[10px] font-black text-white">
                                 {uberPendingOrders.length}
                              </span>
                              {isLoadingUberPendingOrders && (
                                 <span className="text-[11px] font-bold text-slate-500">Cargando pedidos...</span>
                              )}
                              {!isLoadingUberPendingOrders && uberPendingOrdersError && (
                                 <span className="text-[11px] font-bold text-red-500">{uberPendingOrdersError}</span>
                              )}
                           </div>
                        )}

                        <div className="max-h-[45vh] overflow-y-auto space-y-2">
                           {recoverableOrders.map((entry) => {
                              if (entry.kind === 'UBER_EATS') {
                                 const order = entry.order;
                                 const existingTransaction = findUberTransactionByOrderId(order.uberOrderId);

                                 return (
                                    <button
                                       key={order.id || order.uberOrderId}
                                       onClick={() => { void handleRecoverUberOrder(order); }}
                                       className="w-full text-left p-4 rounded-xl border border-gray-100 hover:border-slate-900 hover:bg-slate-50 transition-all"
                                    >
                                       <div className="flex justify-between items-start gap-2">
                                          <div>
                                             <div className="flex items-center gap-2">
                                                <span className="inline-flex items-center rounded-full bg-black px-2.5 py-0.5 text-[10px] font-black uppercase tracking-[0.18em] text-white">
                                                   Uber Eats
                                                </span>
                                                <span className="text-[11px] font-black text-slate-500">{order.displayId || order.uberOrderId}</span>
                                             </div>
                                             <p className="mt-2 font-black text-gray-800">{order.customerName || 'Cliente Uber Eats'}</p>
                                             <p className="text-[11px] font-bold text-gray-500 mt-0.5">
                                                Estado: {order.status} • POS: {order.posSyncStatus}
                                             </p>
                                          </div>
                                          <div className="text-right">
                                             <p className="text-xs font-black text-gray-800">{baseCurrency.symbol}{order.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                                             <p className="text-[11px] text-gray-500">{order.itemCount} artículo(s)</p>
                                          </div>
                                       </div>
                                       <p className="text-[11px] text-gray-500 mt-2">
                                          {existingTransaction
                                             ? `Factura local detectada: ${existingTransaction.displayId || existingTransaction.id}. Toque para reconfirmar ERP.`
                                             : 'Toque para cargar el pedido y convertirlo en factura local POS.'}
                                       </p>
                                    </button>
                                 );
                              }

                              const reservation = entry.reservation;
                              return (
                                 <button
                                    key={reservation.id}
                                    onClick={() => handleRecoverReservation(reservation)}
                                    className="w-full text-left p-4 rounded-xl border border-gray-100 hover:border-teal-300 hover:bg-teal-50 transition-all"
                                 >
                                    <div className="flex justify-between items-start gap-2">
                                       <div>
                                          <p className="font-black text-gray-800">{reservation.customerName}</p>
                                          <p className="text-[11px] font-bold text-gray-500 mt-0.5">{reservation.code}</p>
                                       </div>
                                       <div className="text-right">
                                          <p className="text-xs font-black text-gray-800">{baseCurrency.symbol}{reservation.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                                          <p className="text-[11px] text-gray-500">Abono: {baseCurrency.symbol}{(reservation.balancePaid || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                                       </div>
                                    </div>
                                    <p className="text-[11px] text-gray-500 mt-2">
                                       Vence: {new Date(reservation.expiryDate).toLocaleDateString()} {reservation.deliveryDate ? `• Entrega: ${new Date(reservation.deliveryDate).toLocaleDateString()}` : ''}
                                    </p>
                                 </button>
                              );
                           })}
                           {recoverableOrders.length === 0 && (
                              <div className="p-8 rounded-xl border border-dashed border-gray-200 text-center text-sm text-gray-400">
                                 No hay reservas ni pedidos Uber Eats pendientes para mostrar.
                              </div>
                           )}
                        </div>
                     </div>
                  </div>
               </div>
            )
         }

         {
            showReservationReceipt && (
               <div className="fixed inset-0 z-[130] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
                  <div className="bg-white rounded-[2rem] w-full max-w-md shadow-2xl overflow-hidden">
                     <div className="p-6 border-b bg-slate-50">
                        <h3 className="font-black text-xl text-slate-800">Nota de Reserva</h3>
                        <p className="text-xs text-slate-500 mt-1">Documento no fiscal generado correctamente.</p>
                     </div>
                     <div className="p-6 space-y-4">
                        <div className="text-center">
                           <img
                              src={`https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(showReservationReceipt.qrPayload)}`}
                              alt="QR Reserva"
                              className="mx-auto w-40 h-40 rounded-xl border border-gray-200"
                           />
                           <p className="text-[11px] text-gray-500 font-mono mt-2">{showReservationReceipt.code}</p>
                        </div>
                        <div className="p-4 rounded-xl border border-gray-100 bg-gray-50 text-sm">
                           <div className="flex justify-between"><span className="text-gray-500">Cliente</span><span className="font-bold text-gray-800">{showReservationReceipt.customerName}</span></div>
                           <div className="flex justify-between mt-1"><span className="text-gray-500">Total</span><span className="font-bold text-gray-800">{baseCurrency.symbol}{showReservationReceipt.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>
                           <div className="flex justify-between mt-1"><span className="text-gray-500">Abono</span><span className="font-bold text-gray-800">{baseCurrency.symbol}{(showReservationReceipt.balancePaid || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>
                           <div className="flex justify-between mt-1"><span className="text-gray-500">Vence</span><span className="font-bold text-gray-800">{new Date(showReservationReceipt.expiryDate).toLocaleDateString()}</span></div>
                        </div>
                     </div>
                     <div className="px-6 pb-6 flex justify-between items-center gap-3">
                        <button
                           onClick={async () => {
                              if (isPrintingReservationReceipt) return;
                              setIsPrintingReservationReceipt(true);
                              try {
                                 const printed = await printReservation(
                                    showReservationReceipt,
                                    config,
                                    Math.max(1, Math.floor(Number(reservationPolicy.printCopies || 1)))
                                 );
                                 if (printed) {
                                    setSuccessToast(`Reserva ${showReservationReceipt.code} enviada a impresión`);
                                 } else {
                                    setErrorToast('No se pudo imprimir la nota de reserva. Verifica la impresora configurada.');
                                    setTimeout(() => setErrorToast(null), 3500);
                                 }
                              } catch (error) {
                                 console.error('Reservation print failed:', error);
                                 setErrorToast('Error al imprimir la nota de reserva.');
                                 setTimeout(() => setErrorToast(null), 3500);
                              } finally {
                                 setIsPrintingReservationReceipt(false);
                              }
                           }}
                           disabled={isPrintingReservationReceipt}
                           className="flex-1 px-5 py-2.5 rounded-xl bg-blue-600 text-white font-black hover:bg-blue-700 transition-all flex items-center justify-center gap-2 shadow-lg shadow-blue-100"
                        >
                           <Printer size={18} /> {isPrintingReservationReceipt ? 'Imprimiendo...' : 'Imprimir'}
                        </button>
                        <button
                           onClick={() => setShowReservationReceipt(null)}
                           className="flex-1 px-5 py-2.5 rounded-xl bg-slate-100 text-slate-600 font-bold hover:bg-slate-200 transition-all"
                        >
                           Cerrar
                        </button>
                     </div>
                  </div>
               </div>
            )
         }

         {/* Save Parked Ticket Alias */}
         {showParkAliasModal && canParkDirectSale && (
            <div className="fixed inset-0 z-[101] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in zoom-in-95">
               <div className="bg-white rounded-[2.5rem] w-full max-w-lg shadow-2xl overflow-hidden animate-in zoom-in-95">
                  <div className="p-6 border-b bg-gray-50 flex justify-between items-center">
                     <div>
                        <h3 className="font-black text-xl text-gray-800">{activeTable ? 'Nombre temporal de mesa' : 'Guardar En Espera'}</h3>
                        <p className="text-sm text-gray-500 mt-1">{activeTable ? 'Agrega o modifica el nombre visible mientras esta mesa tenga una cuenta activa.' : 'Agrega un alias para ubicar esta factura más rápido.'}</p>
                     </div>
                     <button onClick={closeParkAliasModal} className="p-2 hover:bg-gray-200 rounded-full">
                        <X size={20} />
                     </button>
                  </div>
                  <div className="p-6 space-y-4">
                     <div>
                        <label htmlFor="park-ticket-alias" className="block text-sm font-bold text-gray-700 mb-2">
                           {activeTable ? 'Nombre temporal' : 'Alias de la factura'}
                        </label>
                        <input
                           id="park-ticket-alias"
                           ref={parkAliasInputRef}
                           value={parkTicketAlias}
                           onChange={(e) => setParkTicketAlias(e.target.value)}
                           onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                 if (canParkDirectSale) void handleParkCurrentTicket(parkTicketAlias);
                              }
                           }}
                           placeholder={activeTable ? 'Ej. Cumpleaños Ana, Terraza VIP' : 'Ej. Cliente VIP, Pedido oficina, Recoger luego'}
                           maxLength={80}
                           className="w-full rounded-2xl border border-gray-200 px-4 py-3 text-base font-medium text-gray-800 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                        />
                     </div>
                     <div className="rounded-2xl border border-blue-100 bg-blue-50/70 px-4 py-3">
                        <p className="text-[11px] font-black uppercase tracking-[0.18em] text-blue-500 mb-1">Nombre Base</p>
                        <p className="text-sm font-semibold text-blue-900">{buildParkedTicketName()}</p>
                     </div>
                  </div>
                  <div className="p-6 pt-0 flex gap-3">
                     <button
                        onClick={closeParkAliasModal}
                        className="flex-1 rounded-2xl border border-gray-200 px-4 py-3 text-sm font-black uppercase tracking-[0.12em] text-gray-500 hover:bg-gray-50 transition-colors"
                     >
                        Cancelar
                     </button>
                     <button
                        onClick={() => { if (canParkDirectSale) void handleParkCurrentTicket(parkTicketAlias); }}
                        className="flex-1 rounded-2xl bg-blue-600 px-4 py-3 text-sm font-black uppercase tracking-[0.12em] text-white hover:bg-blue-700 transition-colors"
                     >
                        {activeTable ? 'Actualizar mesa' : 'Guardar En Espera'}
                     </button>
                  </div>
               </div>
            </div>
         )}

         {/* List of Parked Tickets */}
         {
            showParkedList && canParkDirectSale && (
               <div className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in zoom-in-95">
                  <div className="bg-white rounded-[2.5rem] w-full max-w-md shadow-2xl overflow-hidden animate-in zoom-in-95">
                     <div className="p-6 border-b bg-gray-50 flex justify-between items-center">
                        <h3 className="font-black text-xl text-gray-800">Tickets en Espera</h3>
                        <button onClick={() => setShowParkedList(false)} className="p-2 hover:bg-gray-200 rounded-full"><X size={20} /></button>
                     </div>
                     <div className="p-4 overflow-y-auto max-h-[60vh] space-y-3">
                        {recoverableDirectSaleTickets.map((pt, idx) => (
                           <div key={pt.id || `parked-${idx}`} onClick={() => handleRestoreTicket(pt)} className="p-4 bg-white border border-gray-100 rounded-2xl hover:border-orange-400 hover:bg-orange-50 cursor-pointer group transition-all">
                              <div className="flex justify-between items-start mb-2">
                                 <div className="min-w-0 pr-3">
                                    <span className="block font-bold text-gray-800 truncate">{pt.alias || pt.name}</span>
                                    {pt.alias && (
                                       <span className="block text-[11px] font-semibold text-gray-400 truncate mt-1">
                                          {pt.name}
                                       </span>
                                    )}
                                 </div>
                                 <span className="text-[10px] font-bold text-gray-400 uppercase">{new Date(pt.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                              </div>
                              <div className="flex justify-between items-center">
                                 <div className="min-w-0 pr-3">
                                    <span className="text-xs text-gray-500 block">{pt.items.length} productos</span>
                                    <span className="text-sm font-black text-gray-900 block mt-1">
                                       {formatCurrency(Number(pt.total || 0), baseCurrency.symbol)}
                                    </span>
                                 </div>
                                 <ArrowRight size={16} className="text-orange-300 group-hover:text-orange-500 transition-colors shrink-0" />
                              </div>
                           </div>
                        ))}
                        {recoverableDirectSaleTickets.length === 0 && <div className="py-10 text-center text-gray-400 italic">No hay tickets directos guardados</div>}
                     </div>
                  </div>
               </div>
            )
         }
         {productForModifiers && (
            <ModifierModal
               product={productForModifiers}
               productImageUrl={resolveProductImageSrc(productForModifiers)}
               resolveOptionImage={(option) => {
                  const found = option.product_id ? (products || []).find(row => String(row.id) === String(option.product_id)) : null;
                  return found ? resolveProductImageSrc(found) : null;
               }}
               currencySymbol={baseCurrency.symbol}
               themeColor="blue"
               onClose={() => setProductForModifiers(null)}
               onConfirm={(selectedModifierNames, finalPrice, note, restaurantConfig) => {
                  addToCart(productForModifiers, isReturnMode ? -1 : 1, finalPrice, selectedModifierNames, undefined, undefined, undefined, note, restaurantConfig as CartItem['restaurantConfig']);
                  setProductForModifiers(null);
               }}
            />
         )}

         <PromoBottomSheet
            isOpen={showPromoSheet}
            onClose={() => setShowPromoSheet(false)}
            product={selectedPromoProduct}
            onAddToCart={(p) => handleProductClick(p)}
            config={config}
         />

         <BarcodeScannerModal
            isOpen={isScannerOpen}
            onClose={() => setIsScannerOpen(false)}
            onScan={async (code) => processBarcode(code, {
               inCamera: true,
               onReservationRecovered: () => setIsScannerOpen(false),
            })}
         />
         {missingScanMessage && (
            <div className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-950/60 p-4">
               <div role="alertdialog" aria-modal="true" aria-label="Código no encontrado"
                  aria-describedby="pos-missing-scan-instructions" className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-2xl">
                  <h2 className="text-lg font-bold text-red-700">Código no encontrado</h2>
                  {missingScanMessage !== 'Código no encontrado' && <p className="mt-2 text-sm text-slate-700">{missingScanMessage}</p>}
                  <p id="pos-missing-scan-instructions" className="mt-2 text-sm text-slate-700">
                     El artículo no se agregó al ticket. Presiona Enter para continuar.
                  </p>
                  <button type="button" autoFocus data-pos-scan-ack onClick={acknowledgeMissingScan}
                     className="mt-5 w-full rounded-xl bg-red-700 px-4 py-3 font-bold text-white focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2">
                     Enter
                  </button>
               </div>
            </div>
         )}
         {warehousePrompt && (
            <div className="fixed inset-0 z-[130] flex items-center justify-center bg-black/50 p-4" role="presentation" onClick={() => setWarehousePrompt(null)}>
               <div role="dialog" aria-modal="true" aria-label="Almacén de venta" className="w-full max-w-md overflow-hidden rounded-2xl bg-white shadow-2xl" onClick={event => event.stopPropagation()}>
                  <div className="border-b border-slate-200 px-5 py-4">
                     <h3 className="text-base font-black text-slate-900">Este artículo no tiene almacén de descarga en esta caja</h3>
                     <p className="mt-1 text-xs text-slate-500">
                        <span className="font-bold text-slate-700">{warehousePrompt.product.name}</span> tiene existencia en
                        {warehousePrompt.candidates.length === 1 ? ' este almacén' : ' estos almacenes'}. Elegir uno cambia el almacén de venta
                        de toda la caja (las próximas ventas descargarán de ahí).
                     </p>
                  </div>
                  <div className="max-h-[45vh] space-y-2 overflow-y-auto px-5 py-4">
                     {warehousePrompt.candidates.map(candidate => (
                        <button key={candidate.id} onClick={() => applySaleWarehouse(candidate.id)}
                           className="flex w-full items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-left hover:border-blue-300 hover:bg-blue-50">
                           <span className="min-w-0">
                              <span className="block truncate text-sm font-bold text-slate-800">{candidate.name}</span>
                              {candidate.code && <span className="text-[10px] font-black uppercase tracking-wide text-slate-400">{candidate.code}</span>}
                           </span>
                           <span className="shrink-0 text-[11px] font-black text-blue-600">Usar este</span>
                        </button>
                     ))}
                  </div>
                  <div className="flex justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">
                     <button onClick={() => setWarehousePrompt(null)} className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-600">Cancelar</button>
                  </div>
               </div>
            </div>
         )}

         {
            quickActionData && (
               <ProductQuickActions
                  product={quickActionData.product}
                  position={{ x: quickActionData.x, y: quickActionData.y }}
                  onClose={() => setQuickActionData(null)}
                  onUpdateProduct={(updatedProduct) => {
                     setSuccessToast(`Producto ${updatedProduct.name} actualizado`);
                  }}
                  onAdvancedEdit={(p) => {
                     setQuickActionData(null);
                     onOpenSettings('CATALOG', { productId: p.id, tab: 'OPERATIVE' });
                  }}
                  onViewHistory={(p) => {
                     setQuickActionData(null);
                     // Conditional Navigation logic:
                     // 1. If product is Serialized or Lotted -> Go to Specific Tracking View
                     // 2. If standard product -> Go to Kardex Tab in Catalog
                     if (p.operationalFlags?.usesSerial || p.operationalFlags?.usesLots) {
                        onOpenInventoryTracking(p.id);
                     } else {
                        onOpenSettings('CATALOG', { productId: p.id, tab: 'KARDEX' });
                     }
                  }}
                  warehouses={operatingWarehouses}
                  config={config}
                  currentUser={currentUser}
                  roles={roles}
               />
            )
         }

         {
            incomingUberToast && (
               <div className="fixed top-6 right-6 z-[210] animate-in slide-in-from-top-4">
                  <button
                     onClick={openRecoverReservationModal}
                     className="max-w-sm rounded-[1.6rem] border border-black bg-white px-5 py-4 text-left shadow-2xl transition-all hover:-translate-y-0.5 hover:shadow-black/20"
                  >
                     <div className="flex items-start gap-3">
                        <div className="rounded-2xl bg-black p-2 text-white">
                           <ShoppingBag size={18} />
                        </div>
                        <div className="min-w-0 flex-1">
                           <p className="text-[10px] font-black uppercase tracking-[0.24em] text-slate-500">Uber Eats</p>
                           <p className="mt-1 text-sm font-black text-slate-900">
                              {incomingUberToast.count === 1 ? 'Nuevo pedido listo para POS' : `${incomingUberToast.count} pedidos nuevos listos para POS`}
                           </p>
                           <p className="mt-1 text-xs font-semibold text-slate-500">
                              {incomingUberToast.displayIds.join(' • ')}
                           </p>
                           <p className="mt-2 text-[11px] font-black uppercase tracking-[0.18em] text-blue-600">
                              Tocar para abrir pedidos
                           </p>
                        </div>
                     </div>
                  </button>
               </div>
            )
         }

         {
            successToast && (
               <div className="fixed bottom-24 left-1/2 -translate-x-1/2 z-[200] animate-in slide-in-from-bottom-5">
                  <div className="bg-emerald-600 text-white px-6 py-3 rounded-2xl shadow-2xl flex items-center gap-3 font-bold border border-emerald-500">
                     <Check size={20} />
                     <span role="status">{successToast}</span>
                  </div>
               </div>
            )
         }

         {
            pendingTrackingProduct && (
               <TrackingSelectionModal
                  product={pendingTrackingProduct.product}
                  warehouseId={defaultSalesWarehouseId || 'wh_central'}
                  quantity={pendingTrackingProduct.format?toBaseQuantity(pendingTrackingProduct.quantity,pendingTrackingProduct.format.factor):v3Operational?presentationInventoryQuantity({...pendingTrackingProduct.product,quantity:pendingTrackingProduct.quantity} as CartItem):pendingTrackingProduct.quantity}
                  loadOptions={v3Operational?loadPendingV3Tracking:undefined}
                  onClose={() => setPendingTrackingProduct(null)}
                  onSelect={(tracking) => {
                     if(pendingTrackingProduct.format){void addSelectedFormat(pendingTrackingProduct.product,pendingTrackingProduct.format,pendingTrackingProduct.price!,pendingTrackingProduct.quantity,pendingTrackingProduct.modifiers,tracking);setPendingTrackingProduct(null);return;}
                     addToCart(
                        pendingTrackingProduct.product,
                        pendingTrackingProduct.quantity,
                        pendingTrackingProduct.price,
                        pendingTrackingProduct.modifiers,
                        tracking,pendingTrackingProduct.selectedVariant,pendingTrackingProduct.variantInfo,pendingTrackingProduct.note,pendingTrackingProduct.restaurantConfig
                     );
                     setPendingTrackingProduct(null);
                  }}
               />
            )
         }
      </div>
   );
};

export default POSInterface;
