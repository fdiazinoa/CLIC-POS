import { assertSalePostedPayload, buildPaymentPostedPayload, buildSalePostedSummary } from '../sync/SalePostedContract';

export const appliedEventSql = `UPDATE sync_outbox_v2
 SET status='APPLIED_ERP', erp_applied_at=?, lease_owner=NULL, lease_expires_at=NULL,
     next_retry_at=NULL, updated_at=?, last_error=NULL
 WHERE event_id=? AND status IN ('SENDING','SYNCED_MASTER')`;

// The sale and the document are serialized together by commitFinancialTransaction.
// Only project the exact source image. Never repair older/edited tickets on replay.
export function appliedTicketSource(rows: Record<string, any>[]): string | null {
  if (!rows.length || rows.length > 2 || rows.some(r => r.status !== 'APPLIED_ERP'
    || !r.erp_applied_at || r.schema_version !== 1)) return null;
  try {
    const sale = rows.find(r => r.event_type === 'SALE_POSTED');
    if (!sale) return null;
    const payload = JSON.parse(sale.payload_json);
    const tx = payload.transaction;
    if (tx.syncStatus !== 'PENDING' || tx.id !== sale.aggregate_id || !tx.id
      || tx.status !== 'COMPLETED' || tx.v3InventoryBaseline || payload.fiscalReturnContract
      || !(tx.source_terminal_id || tx.terminalId) || !Array.isArray(tx.payments)) return null;
    assertSalePostedPayload(payload);
    const summary = JSON.stringify(buildSalePostedSummary(tx));
    if (summary !== JSON.stringify(payload.summary)) return null;
    const expected = buildPaymentPostedPayload(tx);
    if (expected) {
      const payment = rows.find(r => r.event_type === 'PAYMENT_POSTED');
      if (!payment || payment.aggregate_id !== tx.id) return null;
      const actual = JSON.parse(payment.payload_json);
      if (JSON.stringify(actual.summary) !== summary || actual.occurred_at !== expected.occurred_at
        || JSON.stringify(actual.payments) !== JSON.stringify(expected.payments)) return null;
    } else if (rows.length !== 1) return null;
    return JSON.stringify(tx);
  } catch {
    return null;
  }
}
