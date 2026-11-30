import { isLargeMasterSyncV3OperationalWindowHeld } from './LargeMasterSyncV3OperationGate';
import { getLargeMasterSyncV3OperationalSession, getLargeMasterSyncV3RetainedSession } from './LargeMasterSyncV3OperationalSession';

/** With an active sale, a refresh cannot publish until checkout releases its operating window.
 * Reuse the independently verified SQLite session and keep the caller's normal validation and CAS. */
export const getLargeMasterSyncV3FinancialSession = () =>
  isLargeMasterSyncV3OperationalWindowHeld() ? getLargeMasterSyncV3RetainedSession() : getLargeMasterSyncV3OperationalSession();
