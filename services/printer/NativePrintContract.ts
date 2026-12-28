import { ConnectionType } from '../../types';

export type NativePrinterStatus = 'CONNECTED' | 'DISCONNECTED';
export type NativePrinterType = 'TICKET' | 'LABEL' | 'KITCHEN' | 'LOGISTICS';

export interface NativePrinterDevice {
  id: string;
  name: string;
  connection?: ConnectionType;
  address?: string;
  status?: NativePrinterStatus;
  type?: NativePrinterType;
}

export interface NativePrintBasePayload {
  printerId?: string;
  printerName?: string;
  printerAddress?: string;
  connection?: string;
  role?: string;
  jobType?: string;
  referenceId?: string;
  copies?: number;
}

export interface NativeHtmlBridgePayload extends NativePrintBasePayload {
  html: string;
}

export interface NativeEscPosBridgePayload extends NativePrintBasePayload {
  dataBase64: string;
}

export interface NativePrintResult {
  status?: 'success' | 'printed' | 'queued' | 'ok' | 'error';
  success?: boolean;
  printed?: boolean;
  message?: string;
  errorCode?: string;
}

export interface NativePrinterHealthResult {
  status?: 'ONLINE' | 'OFFLINE' | 'UNKNOWN' | 'CONNECTED' | 'DISCONNECTED' | 'READY' | 'ERROR';
  success?: boolean;
  message?: string;
}

export interface NativeKdsServerStatus {
  status?: 'running' | 'stopped' | 'error';
  success?: boolean;
  running?: boolean;
  port?: number;
  localIp?: string | null;
  localIps?: string[];
  url?: string | null;
  ordersCount?: number;
  message?: string;
}

export interface NativePrinterBridge {
  platform?: string;
  validateDgiiRnc?: (payload?: { rnc?: string }) => Promise<{
    rnc?: string;
    name?: string;
    commercialName?: string;
    status?: 'ACTIVO' | 'INACTIVO' | 'NO_REGISTRADO';
    regimeType?: string;
    economicActivity?: string;
    error?: string;
  }> | {
    rnc?: string;
    name?: string;
    commercialName?: string;
    status?: 'ACTIVO' | 'INACTIVO' | 'NO_REGISTRADO';
    regimeType?: string;
    economicActivity?: string;
    error?: string;
  };

  discoverPrinters?: (payload?: { connection?: ConnectionType }) => Promise<NativePrinterDevice[] | { devices?: NativePrinterDevice[]; printers?: NativePrinterDevice[] }> | NativePrinterDevice[] | { devices?: NativePrinterDevice[]; printers?: NativePrinterDevice[] };
  scanPrinters?: (payload?: { connection?: ConnectionType }) => Promise<NativePrinterDevice[] | { devices?: NativePrinterDevice[]; printers?: NativePrinterDevice[] }> | NativePrinterDevice[] | { devices?: NativePrinterDevice[]; printers?: NativePrinterDevice[] };
  listPrinters?: (payload?: { connection?: ConnectionType }) => Promise<NativePrinterDevice[] | { devices?: NativePrinterDevice[]; printers?: NativePrinterDevice[] }> | NativePrinterDevice[] | { devices?: NativePrinterDevice[]; printers?: NativePrinterDevice[] };

  pairPrinter?: (payload?: Partial<NativePrinterDevice>) => Promise<NativePrinterDevice | { printer?: NativePrinterDevice }> | NativePrinterDevice | { printer?: NativePrinterDevice };
  connectPrinter?: (payload?: Partial<NativePrinterDevice>) => Promise<NativePrinterDevice | { printer?: NativePrinterDevice }> | NativePrinterDevice | { printer?: NativePrinterDevice };
  bindPrinter?: (payload?: Partial<NativePrinterDevice>) => Promise<NativePrinterDevice | { printer?: NativePrinterDevice }> | NativePrinterDevice | { printer?: NativePrinterDevice };
  testPrinter?: (payload?: Partial<NativePrinterDevice>) => Promise<NativePrinterHealthResult> | NativePrinterHealthResult;
  testPrinterConnection?: (payload?: Partial<NativePrinterDevice>) => Promise<NativePrinterHealthResult> | NativePrinterHealthResult;
  getPrinterStatus?: (payload?: Partial<NativePrinterDevice> | { printerId?: string }) => Promise<NativePrinterHealthResult> | NativePrinterHealthResult;
  checkStatus?: (payload?: Partial<NativePrinterDevice> | { printerId?: string }) => Promise<NativePrinterHealthResult> | NativePrinterHealthResult;

  printZpl?: (payload: NativeEscPosBridgePayload) => Promise<NativePrintResult> | NativePrintResult;
  printEscPos?: (payload: NativeEscPosBridgePayload) => Promise<boolean | NativePrintResult> | boolean | NativePrintResult;
  printEscpos?: (payload: NativeEscPosBridgePayload) => Promise<boolean | NativePrintResult> | boolean | NativePrintResult;
  printRaw?: (payload: NativeEscPosBridgePayload) => Promise<boolean | NativePrintResult> | boolean | NativePrintResult;

  printHtml?: (payload: NativeHtmlBridgePayload) => Promise<boolean | NativePrintResult> | boolean | NativePrintResult;
  print?: (payload: NativeHtmlBridgePayload) => Promise<boolean | NativePrintResult> | boolean | NativePrintResult;

  getDeviceProfile?: () => Promise<{ profile?: string; integratedPrinter?: boolean }> | { profile?: string; integratedPrinter?: boolean };
  getDeviceInfo?: () => Promise<{
    profile?: string;
    integratedPrinter?: boolean;
    localIp?: string | null;
    localIps?: string[];
  }> | {
    profile?: string;
    integratedPrinter?: boolean;
    localIp?: string | null;
    localIps?: string[];
  };

  startKdsServer?: (payload?: { port?: number }) => Promise<NativeKdsServerStatus> | NativeKdsServerStatus;
  stopKdsServer?: (payload?: { port?: number }) => Promise<NativeKdsServerStatus> | NativeKdsServerStatus;
  getKdsServerStatus?: (payload?: { port?: number }) => Promise<NativeKdsServerStatus> | NativeKdsServerStatus;
  startMasterServer?: (payload?: { port?: number; config?: unknown; users?: unknown[]; rooms?: unknown[]; tables?: unknown[]; parkedTickets?: unknown[]; catalogs?: unknown; restaurantRevision?: number }) => Promise<NativeKdsServerStatus> | NativeKdsServerStatus;
  updateMasterServerConfig?: (payload?: { config?: unknown; users?: unknown[]; rooms?: unknown[]; tables?: unknown[]; parkedTickets?: unknown[]; catalogs?: unknown; restaurantRevision?: number }) => Promise<NativeKdsServerStatus> | NativeKdsServerStatus;
  updateMasterParkedTickets?: (payload: { parkedTickets: unknown[]; baseRevision: number; tableId?: string; ownerId?: string; lockToken?: string }) => Promise<unknown> | unknown;
  updateMasterFloorPlan?: (payload: { rooms: unknown[]; tables: unknown[] }) => Promise<unknown> | unknown;
  stopMasterServer?: (payload?: { port?: number }) => Promise<NativeKdsServerStatus> | NativeKdsServerStatus;
  getMasterServerStatus?: (payload?: { port?: number }) => Promise<NativeKdsServerStatus> | NativeKdsServerStatus;
  discoverMasterServers?: (payload?: { timeoutMs?: number }) => Promise<{ success?: boolean; masters?: Array<{ name?: string; host?: string; port?: number; url?: string; tenantId?: string; terminalId?: string; companyName?: string }> }>;
  getMasterRestaurantState?: (payload?: Record<string, never>) => Promise<unknown> | unknown;
  acquireMasterTableLock?: (payload: Record<string, unknown>) => Promise<unknown> | unknown;
  releaseMasterTableLock?: (payload: Record<string, unknown>) => Promise<unknown> | unknown;

  /** Enumeración de lectores biométricos USB/red (Android nativo). */
  discoverFingerprintReaders?: (payload?: { connection?: ConnectionType }) => Promise<unknown>;
  scanFingerprintReaders?: (payload?: { connection?: ConnectionType }) => Promise<unknown>;
  testFingerprintReader?: (payload?: { address?: string; id?: string; connection?: string }) => Promise<unknown>;
  enrollFingerprint?: (payload?: { address?: string; id?: string }) => Promise<unknown>;
  verifyFingerprint?: (payload?: { address?: string; id?: string; templates?: Array<{ credentialID: string; publicKey: string }> }) => Promise<unknown>;
  verifyFingerprintAsync?: (payload?: { address?: string; id?: string; templates?: Array<{ credentialID: string; publicKey: string }> }) => Promise<unknown>;
}

export interface NativeBridgeContractStatus {
  available: boolean;
  printCapable: boolean;
  peripheralCapable: boolean;
  detectedMethods: string[];
  missingRecommended: string[];
}
