import type { CartItem } from '../../types';
import {
  presentationUnitPrice, type InventoryPresentationMaster,
} from '../inventoryPresentations/contract';
import { resolveVariantSalesPrice } from '../../utils/variantSalesPrice';
import type { V3OperationalProduct } from './LargeMasterSyncV3OperationalCatalog';

export async function repriceV3Cart(
  lines: readonly CartItem[],
  tariffId: string,
  readArticle: (id: string) => Promise<V3OperationalProduct | null>,
  masters: Record<string, InventoryPresentationMaster>,
): Promise<CartItem[]> {
  const articles = new Map<string, V3OperationalProduct | null>();
  const next: CartItem[] = [];
  for (const line of lines) {
    const hasProtectedAmounts = line.adjustmentSource === 'MANUAL_PRICE_OVERRIDE'
      || line.adjustmentSource === 'PROMOTION' || line.appliedPromotionId
      || line.price !== (line.originalPrice ?? line.price);
    if (!line.v3SaleAuthority || line.quantity <= 0 || line.isReturnLine || line.v3ReservationId
      || line.dispatched || line.restaurantCommittedAt || line.restaurantConfig || line.consignmentLineId
      || line.articleFormat || line.subtotalizedAt || hasProtectedAmounts) {
      throw new Error('SYNC_V3_TARIFF_CHANGE_PROTECTED_CART');
    }
    if (!articles.has(line.id)) articles.set(line.id, await readArticle(line.id));
    const item = articles.get(line.id);
    if (!item) throw new Error('SYNC_V3_TARIFF_PRICE_REQUIRED');
    const variant = line.variantId || line.variantSku ? item.product.variants?.find(row => line.variantId
      ? row.id === line.variantId && (!line.variantSku || row.sku === line.variantSku)
      : row.sku === line.variantSku) : undefined;
    if ((line.variantId || line.variantSku) && !variant) throw new Error('SYNC_V3_VARIANT_SOURCE_CHANGED');
    const descriptor = line.inventoryPresentation;
    let price = resolveVariantSalesPrice(variant, item.product.price);
    if (descriptor) {
      const master = masters[descriptor.masterRevision];
      const format = master?.formats.find(row => row.id === descriptor.format.id && row.active && row.allowSale);
      if (!format || !master.basePrices.some(row => row.tariffId === tariffId)) {
        throw new Error('SYNC_V3_TARIFF_PRICE_REQUIRED');
      }
      price = presentationUnitPrice(format, tariffId, master);
    }
    next.push({
      ...line,
      price,
      originalPrice: price,
      taxable: item.product.taxable,
      appliedTaxIds: item.product.appliedTaxIds,
      netAmount: undefined,
      taxAmount: undefined,
      totalAmount: undefined,
      taxRate: undefined,
      v3SaleAuthority: {
        ...item.authority,
        binding: line.v3SaleAuthority.binding,
        warehouseId: line.v3SaleAuthority.warehouseId,
      },
      ...(descriptor ? { inventoryPresentation: { ...descriptor, tariffId } } : {}),
    });
  }
  return next;
}
