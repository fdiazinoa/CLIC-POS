import type { CloudChannel } from './SyncProfile';
import { LargeMasterSyncV3Error } from './LargeMasterSyncV3Types';

export const LARGE_MASTER_SYNC_V3_STABLE_ENABLED =
  import.meta.env?.VITE_LARGE_MASTER_SYNC_V3_STABLE === 'true';

// The release verifier checks the compiled JavaScript, independently of the shell flags.
if (import.meta.env?.VITE_LARGE_MASTER_SYNC_V3_STABLE === 'true' && import.meta.env?.VITE_POS_FISCAL_IDLE_PREFETCH === 'true'
  && import.meta.env?.VITE_LARGE_MASTER_SYNC_V3_CANDIDATE !== 'true'
  && import.meta.env?.VITE_LARGE_MASTER_SYNC_V3_CANARY !== 'true') {
  Object.defineProperty(globalThis, '__CLIC_POS_BUILD_MODE__', { value: 'clic-pos:stable-v3:idle-prefetch:v1' });
}

/** Existing consumers use this switch for the operational V3 capability in both modes. */
export const LARGE_MASTER_SYNC_V3_CANDIDATE_ENABLED =
  import.meta.env?.VITE_LARGE_MASTER_SYNC_V3_CANDIDATE === 'true' || LARGE_MASTER_SYNC_V3_STABLE_ENABLED;

/** Legacy collection endpoints replaced by contract-v2 V3 datasets. */
const V3_REPLACED_ERP_MASTERS = new Set([
  'products', 'items', 'priceLists', 'productPrices', 'taxes', 'productStocks',
]);

export const usesLargeMasterSyncV3Authority = (
  channel: CloudChannel,
  candidateEnabled = LARGE_MASTER_SYNC_V3_CANDIDATE_ENABLED,
): boolean => candidateEnabled && channel === 'ERP_ACTIVE';

export const isLargeMasterSyncV3ReplacedCollection = (collection: string): boolean =>
  V3_REPLACED_ERP_MASTERS.has(collection);

export const assertLegacyMasterPullAllowed = (
  collection: string,
  channel: CloudChannel,
  candidateEnabled = LARGE_MASTER_SYNC_V3_CANDIDATE_ENABLED,
): void => {
  if (usesLargeMasterSyncV3Authority(channel, candidateEnabled)
    && isLargeMasterSyncV3ReplacedCollection(collection)) {
    throw new LargeMasterSyncV3Error('SYNC_V3_LEGACY_MASTER_FORBIDDEN',
      `V3 no permite descargar el maestro legacy ${collection}`);
  }
};
