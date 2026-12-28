import Decimal from 'decimal.js';
import type { CartItem, V3TariffConversion, V3TariffFxQuote } from '../../types';
import { LargeMasterSyncV3Error } from './LargeMasterSyncV3Types';

export const isV3UsdTariff = (currency: unknown): boolean =>
  typeof currency === 'string' && currency.trim().toUpperCase() === 'USD';

export function readV3TariffFxQuote(tariff: Record<string, unknown>): V3TariffFxQuote | undefined {
  const currency = typeof tariff.currency === 'string' ? tariff.currency.trim().toUpperCase() : '';
  if (!currency || currency === 'DOP') return undefined;
  if (!isV3UsdTariff(currency)) {
    if (tariff.fxQuote !== undefined) throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_CURRENCY_UNSUPPORTED');
    return undefined;
  }
  const quote = tariff.fxQuote as Partial<V3TariffFxQuote> | undefined;
  if (!quote || Object.keys(quote).length !== 4 || quote.currency !== 'USD' || quote.baseCurrency !== 'DOP'
      || typeof quote.rate !== 'number' || !Number.isFinite(quote.rate) || quote.rate <= 0 || quote.rate === 1
      || (quote.source !== 'tariff' && quote.source !== 'company')) {
    throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_FX_REQUIRED');
  }
  return { currency: 'USD', baseCurrency: 'DOP', rate: quote.rate, source: quote.source };
}

export function convertV3TariffPrice(sourcePrice: number, quote: V3TariffFxQuote): number {
  if (!Number.isFinite(sourcePrice) || sourcePrice < 0) throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_FX_PRICE_INVALID');
  const price = new Decimal(sourcePrice).times(quote.rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
  if (!Number.isFinite(price) || (sourcePrice > 0 && price <= 0)) {
    throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_FX_PRICE_INVALID');
  }
  return price;
}

export function assertV3TariffConversion(
  line: Pick<CartItem, 'tariffConversion' | 'originalPrice' | 'price'> & Partial<Pick<CartItem, 'tariffs'>>,
  expected?: V3TariffConversion,
  tariffId?: string,
): void {
  const actual = line.tariffConversion;
  if (actual === undefined && !expected) return;
  if (!actual || !expected || Object.keys(actual).length !== 6
      || actual.currency !== expected.currency || actual.baseCurrency !== expected.baseCurrency
      || actual.rate !== expected.rate || actual.source !== expected.source
      || actual.sourceUnitPrice !== expected.sourceUnitPrice || actual.sourceCommercialPrice !== expected.sourceCommercialPrice
      || (tariffId !== undefined && (line.tariffs?.length !== 1 || line.tariffs[0].tariffId !== tariffId
        || line.tariffs[0].price !== expected.sourceUnitPrice))
      || (line.originalPrice ?? line.price) !== convertV3TariffPrice(expected.sourceCommercialPrice, expected)) {
    throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_FX_PRICE_INVALID');
  }
}

export function assertStandaloneV3TariffFxLines(lines: readonly CartItem[]): void {
  if (lines.some(line => !line.tariffConversion)) throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_FX_REQUIRED');
  if (lines.some(line => line.type !== 'PRODUCT' || !Number.isFinite(line.quantity) || line.quantity <= 0
      || line.isReturnLine || !Number.isFinite(line.price) || line.price !== line.originalPrice
      || line.adjustmentSource || line.appliedPromotionId || line.appliedPromotionCode
      || (line.discountAmount ?? 0) !== 0 || (line.discountRate ?? 0) !== 0
      || line.variantId || line.variantSku || line.weightPresentation || line.trackingData?.length
      || line.recipeDetails?.length || line.restaurantConfig || line.articleFormat || line.consignmentLineId
      || line.v3ReservationId || line.subtotalizedAt || line.restaurantCommittedAt || line.dispatched)) {
    throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_FX_CHECKOUT_UNSUPPORTED');
  }
}
