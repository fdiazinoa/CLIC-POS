import type { RoleDefinition, User } from '../types';
import { hasTicketRolePermission } from './ticketHistoryPermission';

export function canAuthorizeOfflineFiscalRecovery(user: User, roles: readonly RoleDefinition[]): boolean {
    return hasTicketRolePermission(user, roles, 'POS_CHECKOUT')
        && hasTicketRolePermission(user, roles, 'SETTINGS_ACCESS');
}
