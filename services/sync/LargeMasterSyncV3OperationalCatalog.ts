import { markInteractionStage, measureInteractionStage, type PosInteractionTrace } from '../../utils/interactionPerformance';
import { weightUnit } from '../../utils/scaleWeight';
import { v3ArticleImages } from '../../utils/v3ArticlePresentation';
import { v3RestaurantContract } from '../../utils/v3RestaurantContract';
import { hasV3KilogramContract } from '../../utils/weightedProduct';
import type { V3CategoryFilter } from './LargeMasterSyncV3Categories';
import type { Product, ProductOperationalFlags, ProductVariant, TaxDefinition,
  V3SaleAuthorityStamp } from '../../types';
import type { LargeMasterSyncV3CandidateReady } from './LargeMasterSyncV3Candidate';
import { LargeMasterSyncV3SaleCatalog, type V3SaleArticle } from './LargeMasterSyncV3SaleCatalog';
import { LargeMasterSyncV3Error, type V3CatalogPageRequest } from './LargeMasterSyncV3Types';
import { convertV3TariffPrice } from './LargeMasterSyncV3TariffFx';

type RecordObject = Record<string, unknown>;

const stringValue = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const optionalString = (value: unknown): string | undefined => stringValue(value) || undefined;
const booleanValue = (value: unknown): boolean => value === true;
const taxType = (value: unknown): TaxDefinition['type'] => {
  if (value === 'SALES' || value === 'VAT') return 'VAT';
  if (value === 'SERVICE_CHARGE' || value === 'EXEMPT') return value;
  throw new LargeMasterSyncV3Error('SYNC_V3_TAX_TYPE_INVALID');
};
const variantPrice = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new LargeMasterSyncV3Error('SYNC_V3_VARIANT_PRICE_INVALID');
  }
  return value;
};

const operationalFlags = (value: unknown): ProductOperationalFlags => {
  const source = value && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordObject : {};
  return {
    isWeighted: booleanValue(source.isWeighted),
    trackInventory: booleanValue(source.trackInventory),
    autoPrintLabel: booleanValue(source.autoPrintLabel),
    promptPrice: booleanValue(source.promptPrice),
    integersOnly: booleanValue(source.integersOnly),
    ageRestricted: booleanValue(source.ageRestricted),
    allowNegativeStock: booleanValue(source.allowNegativeStock),
    excludeFromPromotions: booleanValue(source.excludeFromPromotions),
    excludeFromLoyalty: booleanValue(source.excludeFromLoyalty),
    usesLots: booleanValue(source.usesLots),
    usesSerial: booleanValue(source.usesSerial),
  };
};

export interface V3ArticleDiagnostic { articleId: string; sku: string; code: string; reason: string }

class UnsupportedArticleError extends LargeMasterSyncV3Error {
  constructor(readonly reason: string) { super('SYNC_V3_ADVANCED_ARTICLE_CONTRACT_REQUIRED', 'SYNC_V3_ADVANCED_ARTICLE_CONTRACT_REQUIRED: ' + reason); }
}

export interface V3OperationalProduct {
  product: Product;
  taxes: TaxDefinition[];
  authority: Readonly<V3SaleAuthorityStamp>;
}

/**
 * On-demand adapter for the existing POS product model. It never reads the
 * legacy product, price, tax or inventory collections and does not persist the
 * adapted product into them. The authority stamp must travel with cart lines.
 */
/** Opened catalogs keyed by runtime instance + immutable ready/inventory revision. A WeakMap keeps
 * two runtimes with the same version (tests, retained sources) from ever sharing a catalog. */
const catalogOpenCache = new WeakMap<object, Map<string, Promise<LargeMasterSyncV3OperationalCatalog>>>();

export class LargeMasterSyncV3OperationalCatalog {
  private constructor(
    private readonly saleCatalog: LargeMasterSyncV3SaleCatalog,
    private readonly ready: LargeMasterSyncV3CandidateReady,
    private readonly warehouseId: string,
  ) {}

  static async open(
    ready: LargeMasterSyncV3CandidateReady,
    tariffId: string,
    warehouseId: string,
  ): Promise<LargeMasterSyncV3OperationalCatalog> {
    if (!stringValue(warehouseId)) throw new LargeMasterSyncV3Error('SYNC_V3_WAREHOUSE_REQUIRED');
    // Every add-to-cart and every checkout validated the cart by rebuilding the sale catalog and
    // re-reading the inventory snapshot. The snapshot is immutable for a given ready/inventory
    // revision, so the opened catalog (and its inventory proof) is reused until that revision moves.
    const key = JSON.stringify([ready.inventoryVersion, ready.inventoryCursor, tariffId, warehouseId.trim()]);
    const perRuntime = catalogOpenCache.get(ready.runtime) || new Map<string, Promise<LargeMasterSyncV3OperationalCatalog>>();
    catalogOpenCache.set(ready.runtime, perRuntime);
    const cached = perRuntime.get(key);
    if (cached) return cached;
    const opening = (async () => {
      const catalog = new LargeMasterSyncV3OperationalCatalog(
        await LargeMasterSyncV3SaleCatalog.open(ready.runtime, tariffId), ready, warehouseId.trim(),
      );
      await catalog.assertInventoryVersion();
      return catalog;
    })();
    perRuntime.set(key, opening);
    while (perRuntime.size > 4) {
      const oldest = perRuntime.keys().next().value;
      if (oldest === undefined) break;
      perRuntime.delete(oldest);
    }
    opening.catch(() => { if (perRuntime.get(key) === opening) perRuntime.delete(key); });
    return opening;
  }

  /** Cheap live identity used by the POS to detect cart lines stamped on another inventory generation. */
  get liveInventory(): { syncId: string; syncVersion: number; inventoryVersion: number; inventoryCursor: string } {
    return {
      syncId: this.ready.runtime.version.syncId,
      syncVersion: this.ready.runtime.version.syncVersion,
      inventoryVersion: this.ready.inventoryVersion,
      inventoryCursor: this.ready.inventoryCursor,
    };
  }

  private async assertInventoryVersion(): Promise<void> {
    this.checkInventoryVersion(await this.ready.runtime.getInventorySnapshotVersion());
  }

  private checkInventoryVersion(inventory: { version: number; cursor: string } | null): void {
    if (!inventory || inventory.version !== this.ready.inventoryVersion
      || inventory.cursor !== this.ready.inventoryCursor) {
      throw new LargeMasterSyncV3Error('SYNC_V3_INVENTORY_NOT_READY');
    }
  }

  private async adapt(sale: V3SaleArticle, support?: {
    balance: { qtyOnHand: number; qtyReserved: number; qtyCommitted: number } | null;
    variants: RecordObject[];
  }, trace?: PosInteractionTrace, checkedSupport = false, historicalPriceAlreadyIssued = false): Promise<V3OperationalProduct> {
    const article = sale.article;
    const sourceFlags = operationalFlags(article.operationalFlags);
    const rawFlags = article.operationalFlags as RecordObject | undefined;
    if (rawFlags?.isWeighted !== undefined && typeof rawFlags.isWeighted !== 'boolean') {
      throw new UnsupportedArticleError('Indicador de peso inválido');
    }
    if (!['PRODUCT', 'SERVICE'].includes(String(article.type))) throw new UnsupportedArticleError('Tipo de artículo no soportado');
    if ((sourceFlags.usesLots || sourceFlags.usesSerial)&&(article.tracking_contract_version!==1||!Array.isArray(article.tracking_authorities))) throw new UnsupportedArticleError('Autoridad finita de lotes o series requerida');
    if (sourceFlags.isWeighted && !hasV3KilogramContract(article)) {
      const reasons = [sourceFlags.trackInventory && 'control de stock', sourceFlags.integersOnly !== false && 'cantidades enteras',
        (!weightUnit(article.measurementUnit) || weightUnit(article.measurementUnit) !== weightUnit(article.purchaseUnit)) && 'unidades de peso incompatibles',
        article.conversionFactor !== 1 && 'factor de conversión'].filter(Boolean);
      throw new UnsupportedArticleError('Contrato de peso: ' + (reasons.join(', ') || 'configuración avanzada no soportada'));
    }
    if (Array.isArray(article.modifiers) && article.modifiers.length) {
      throw new UnsupportedArticleError('Modificadores no soportados');
    }
    let restaurant: ReturnType<typeof v3RestaurantContract>;
    try { restaurant = v3RestaurantContract(article); }
    catch (error) { throw new UnsupportedArticleError((error as Error).message); }
    const articleId = stringValue(article.id);
    const name = stringValue(article.name);
    if (!articleId || !name || sale.version.syncId !== this.ready.runtime.version.syncId
      || sale.version.syncVersion !== this.ready.runtime.version.syncVersion) {
      throw new LargeMasterSyncV3Error('SYNC_V3_ARTICLE_INVALID');
    }
    const readSupport = async () => {
      const combined = checkedSupport
        ? await this.ready.runtime.getOperationalSupports([articleId], this.warehouseId, true)
        : undefined;
      return combined ? [combined.balances[articleId] ?? null, combined.variants[articleId] ?? []] as const
        : Promise.all([
          this.ready.runtime.getInventoryBalance(articleId, this.warehouseId),
          this.ready.runtime.getOperationalVariants(articleId),
        ]);
    };
    const [balance, sourceVariants] = support ? [support.balance, support.variants]
      : trace ? await measureInteractionStage(trace, 'ADD_CATALOG_SUPPORT_START', 'ADD_CATALOG_SUPPORT_END', readSupport)
      : await readSupport();
    const fxQuote = historicalPriceAlreadyIssued ? undefined : this.saleCatalog.fxQuote;
    if (fxQuote && (article.type !== 'PRODUCT' || sourceVariants.some(row => row.active === true) || sourceFlags.isWeighted
        || sourceFlags.usesLots || sourceFlags.usesSerial || sourceFlags.promptPrice
        || Array.isArray(article.recipeDetails) && article.recipeDetails.length
        || restaurant.product_type === 'COMBO' || restaurant.product_type === 'FRACTIONABLE'
        || restaurant.modifier_groups?.length || restaurant.combo_groups?.length || restaurant.fraction_rule)) {
      throw new UnsupportedArticleError('Presentación avanzada no disponible para tarifas en USD');
    }
    // Missing balances are zero availability, not a catalog visibility rule.
    // Sale validation enforces the authoritative negative-stock settings.
    if (sourceFlags.isWeighted && sourceVariants.length > 0) {
      throw new UnsupportedArticleError('Variantes de artículo pesado no soportadas');
    }
    const variants: ProductVariant[] = sourceVariants.filter(row => row.active === true).map(row => ({
      id: stringValue(row.id),
      sku: stringValue(row.sku),
      barcode: Array.isArray(row.barcodes) ? row.barcodes.map(stringValue).filter(Boolean) : [],
      attributeValues: row.attributeValues && typeof row.attributeValues === 'object'
        && !Array.isArray(row.attributeValues) ? row.attributeValues as Record<string, string> : {},
      price: variantPrice(row.price),
      initialStock: typeof row.initialStock === 'number' ? row.initialStock : undefined,
    }));
    const taxes: TaxDefinition[] = sale.taxes.map(row => ({
      id: stringValue(row.id),
      code: optionalString(row.code),
      name: stringValue(row.name),
      rate: row.rate as number,
      type: taxType(row.type),
    }));
    const flags = operationalFlags(article.operationalFlags);
    const authority: Readonly<V3SaleAuthorityStamp> = Object.freeze({
      ...(this.ready.inventorySyncId ? { inventorySyncId: this.ready.inventorySyncId,
        inventorySyncVersion: this.ready.inventorySyncVersion } : {}),
      syncId: sale.version.syncId,
      syncVersion: sale.version.syncVersion,
      tariffId: this.saleCatalog.tariffId,
      taxIncluded: sale.tariff.taxIncluded === true,
      inventoryVersion: this.ready.inventoryVersion,
      inventoryCursor: this.ready.inventoryCursor,
    });
    const product: Product = {
      ...restaurant,
      ...((sourceFlags.usesLots||sourceFlags.usesSerial)?{v3TrackingAuthorities:structuredClone(article.tracking_authorities) as Product['v3TrackingAuthorities']}:{ }),
      id: articleId,
      sku: optionalString(article.sku),
      externalCode: optionalString(article.externalCode),
      name,
      description: optionalString(article.description),
      price: fxQuote ? convertV3TariffPrice(sale.price, fxQuote) : sale.price,
      ...(fxQuote ? { tariffConversion: { ...fxQuote, sourceUnitPrice: sale.price, sourceCommercialPrice: sale.price } } : {}),
      ...(typeof article.cost === 'number' && Number.isFinite(article.cost) && article.cost >= 0
        ? { cost: article.cost } : {}),
      category: stringValue(article.category),
      posCategoryId: optionalString(article.posCategoryId),
      familyId: optionalString(article.familyId),
      posSortOrder: typeof article.posSortOrder === 'number' ? article.posSortOrder : undefined,
      type: article.type === 'SERVICE' ? 'SERVICE' : 'PRODUCT',
      is_active: true,
      is_sellable: true,
      v3SaleAuthority: authority,
      isInventoriable: booleanValue(article.inventoriable),
      taxable: booleanValue(article.taxable),
      appliedTaxIds: taxes.map(tax => tax.id),
      operationalFlags: flags,
      stock: balance ? balance.qtyOnHand - balance.qtyReserved - balance.qtyCommitted : 0,
      stockBalances: { [this.warehouseId]: balance
        ? balance.qtyOnHand - balance.qtyReserved - balance.qtyCommitted : 0 },
      measurementUnit: optionalString(article.measurementUnit),
      purchaseUnit: optionalString(article.purchaseUnit),
      conversionFactor: typeof article.conversionFactor === 'number' ? article.conversionFactor : undefined,
      activeInWarehouses: Array.isArray(article.activeWarehouseIds)
        ? article.activeWarehouseIds.map(stringValue).filter(Boolean) : [],
      images: v3ArticleImages(article),
      imageVersion: stringValue(article.image_version).length <= 128
        ? optionalString(article.image_version) : undefined,
      attributes: [],
      variants,
      tariffs: [{ tariffId: this.saleCatalog.tariffId, price: sale.price }],
    };
    return { product, taxes, authority };
  }

  categories() { return this.saleCatalog.categories(); }

  async search(query: string, categoryId?: V3CategoryFilter, limit = 60, onDiagnostics?: (diagnostics: V3ArticleDiagnostic[]) => void): Promise<V3OperationalProduct[]> {
    await this.assertInventoryVersion();
    const sales = await this.saleCatalog.search(query, categoryId, limit);
    const supports = await this.ready.runtime.getOperationalSupports(sales.map(sale => stringValue(sale.article.id)), this.warehouseId);
    const diagnostics: V3ArticleDiagnostic[] = [];
    const items = await Promise.all(sales.map(async sale => { try { return await this.adapt(sale, supports ? {
      balance: supports.balances[stringValue(sale.article.id)] || null,
      variants: supports.variants[stringValue(sale.article.id)] || [],
    } : undefined); } catch(error) {
      if (error instanceof UnsupportedArticleError) {
        if (diagnostics.length < 10) diagnostics.push({ articleId: stringValue(sale.article.id), sku: stringValue(sale.article.sku), code: error.code, reason: error.reason });
        return null;
      }
      throw error;
    }}));
    await this.assertInventoryVersion();
    onDiagnostics?.(diagnostics);
    return items.filter((item): item is V3OperationalProduct => item !== null);
  }

  /** Native cursor paging without treating administrative DTOs as sale authority. */
  async page(request: Pick<V3CatalogPageRequest, 'query' | 'afterId' | 'limit' | 'categoryId' | 'posCategoryId' | 'operationalCategoryKeys'>) {
    await this.assertInventoryVersion();
    const result = await this.ready.runtime.readAdministrativeCatalogPage({ ...request,
      limit: 30, tariffId: this.saleCatalog.tariffId, warehouseId: this.warehouseId,
      inventoryVersion: this.ready.inventoryVersion, inventoryCursor: this.ready.inventoryCursor });
    const sales = await this.saleCatalog.getMany(result.rows.map(row => row.id));
    const supports = await this.ready.runtime.getOperationalSupports(sales.map(sale => stringValue(sale.article.id)), this.warehouseId);
    const diagnostics: V3ArticleDiagnostic[] = [];
    const items = await Promise.all(sales.map(async sale => {
      try { return await this.adapt(sale, supports ? {
        balance: supports.balances[stringValue(sale.article.id)] || null,
        variants: supports.variants[stringValue(sale.article.id)] || [],
      } : undefined); }
      catch (error) {
        if (!(error instanceof UnsupportedArticleError)) throw error;
        diagnostics.push({ articleId: stringValue(sale.article.id), sku: stringValue(sale.article.sku), code: error.code, reason: error.reason });
        return null;
      }
    }));
    await this.assertInventoryVersion();
    return { items: items.filter((item): item is V3OperationalProduct => item !== null),
      diagnostics, nextCursor: result.nextCursor };
  }

  async get(articleId: string, trace?: PosInteractionTrace, combinePrimaryReads = false,
    historicalPriceAlreadyIssued = false): Promise<V3OperationalProduct | null> {
    const read = <T>(stage: 'ADD_CATALOG_SNAPSHOT_BEFORE' | 'ADD_CATALOG_SALE' | 'ADD_CATALOG_SNAPSHOT_AFTER', work: () => Promise<T>) =>
      trace ? measureInteractionStage(trace, `${stage}_START`, `${stage}_END`, work) : work();
    const combined = combinePrimaryReads && this.ready.runtime.readOperationalCatalogSale(articleId.trim(), this.saleCatalog.tariffId,
      trace ? stage => markInteractionStage(trace, `ADD_CATALOG_PRIMARY_${stage}`) : undefined);
    let sale: V3SaleArticle | null;
    if (combined) {
      const { inventory, article, price } = await combined;
      this.checkInventoryVersion(inventory);
      sale = article ? this.saleCatalog.resolveArticle(article, price) : null;
    } else {
      await read('ADD_CATALOG_SNAPSHOT_BEFORE', () => this.assertInventoryVersion());
      sale = await read('ADD_CATALOG_SALE', () => this.saleCatalog.get(articleId));
    }
    const item = sale ? await this.adapt(sale, undefined, trace, combinePrimaryReads, historicalPriceAlreadyIssued) : null;
    await read('ADD_CATALOG_SNAPSHOT_AFTER', () => this.assertInventoryVersion());
    return item;
  }

  async findBarcode(barcode: string, exactCode = false): Promise<{
    item: V3OperationalProduct;
    variant: ProductVariant | null;
  } | null> {
    await this.assertInventoryVersion();
    const match = await this.saleCatalog.findBarcode(barcode, exactCode);
    if (!match) {
      await this.assertInventoryVersion();
      return null;
    }
    const item = await this.adapt(match.saleArticle);
    const variantId = stringValue(match.variant?.id);
    const variant = variantId ? item.product.variants.find(row => row.id === variantId) || null : null;
    if (variantId && !variant) throw new LargeMasterSyncV3Error('SYNC_V3_VARIANT_UNAVAILABLE');
    await this.assertInventoryVersion();
    return { item, variant };
  }
}
