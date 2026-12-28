import type { V3CategoryFilter } from './LargeMasterSyncV3Categories';
import { LargeMasterSyncV3Runtime } from './LargeMasterSyncV3Runtime';
import { LargeMasterSyncV3Error, type LargeMasterSyncV3RuntimeVersion } from './LargeMasterSyncV3Types';
import { readV3TariffFxQuote } from './LargeMasterSyncV3TariffFx';

type RecordObject = Record<string, unknown>;

export interface V3SaleArticle {
  article: RecordObject;
  price: number;
  tariff: RecordObject;
  taxes: RecordObject[];
  /** The same immutable snapshot is retained through cart and checkout. */
  version: LargeMasterSyncV3RuntimeVersion;
}

const id = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

/**
 * Read-only sale boundary for one V3 snapshot and one effective tariff. It
 * never substitutes a price, tax, or article from the legacy collections.
 * The caller must keep this instance pinned until the sale has finished.
 */
export class LargeMasterSyncV3SaleCatalog {
  private constructor(
    private readonly runtime: LargeMasterSyncV3Runtime,
    private readonly tariff: RecordObject,
    private readonly taxes: Map<string, RecordObject>,
  ) {}

  static async open(runtime: LargeMasterSyncV3Runtime, tariffId: string): Promise<LargeMasterSyncV3SaleCatalog> {
    if ((runtime.version.contractVersion || 1) < 2) {
      throw new LargeMasterSyncV3Error('SYNC_V3_OPERATIONAL_CONTRACT_REQUIRED');
    }
    const effectiveTariffId = id(tariffId);
    if (!effectiveTariffId) throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_REQUIRED');
    const [tariffs, taxes] = await Promise.all([
      runtime.getOperationalTariffs(), runtime.getOperationalTaxes(),
    ]);
    const tariff = tariffs.find(row => id(row.id) === effectiveTariffId && row.active === true);
    if (!tariff || typeof tariff.taxIncluded !== 'boolean') {
      throw new LargeMasterSyncV3Error('SYNC_V3_TARIFF_UNAVAILABLE');
    }
    const activeTaxes = new Map<string, RecordObject>();
    for (const tax of taxes) {
      const taxId = id(tax.id);
      if (taxId && tax.active === true && typeof tax.rate === 'number'
        && Number.isFinite(tax.rate) && tax.rate >= 0 && tax.rate <= 1) {
        activeTaxes.set(taxId, tax);
      }
    }
    return new LargeMasterSyncV3SaleCatalog(runtime, tariff, activeTaxes);
  }

  get version(): LargeMasterSyncV3RuntimeVersion { return this.runtime.version; }
  get tariffId(): string { return id(this.tariff.id); }
  get fxQuote() { return readV3TariffFxQuote(this.tariff); }

  private async priceArticles(articles: RecordObject[]): Promise<V3SaleArticle[]> {
    const eligible = articles.filter(article => id(article.id)
      && article.active === true && article.sellable === true);
    if (!eligible.length) return [];
    const prices = await this.runtime.getPrices(eligible.map(article => id(article.id)), this.tariffId);
    const byArticle = new Map(prices.filter(price => price.tariffId === this.tariffId)
      .map(price => [price.articleId, price.price]));
    return eligible.flatMap(article => this.resolveArticle(article, byArticle.get(id(article.id))) ?? []);
  }

  resolveArticle(article: RecordObject, price: number | undefined): V3SaleArticle | null {
    // Missing prices never fall back to the article record or another tariff.
    if (!id(article.id) || article.active !== true || article.sellable !== true
      || typeof price !== 'number' || !Number.isFinite(price) || price < 0) return null;
    const taxIds = article.taxIds;
    if (!Array.isArray(taxIds) || taxIds.some(taxId => !id(taxId))) {
      throw new LargeMasterSyncV3Error('SYNC_V3_ARTICLE_TAX_INVALID');
    }
    const resolvedTaxes = taxIds.map(taxId => this.taxes.get(id(taxId)));
    if (resolvedTaxes.some(tax => !tax) || (article.taxable === true && !resolvedTaxes.length)) {
      throw new LargeMasterSyncV3Error('SYNC_V3_ARTICLE_TAX_UNAVAILABLE');
    }
    return { article, price, tariff: this.tariff,
      taxes: resolvedTaxes as RecordObject[], version: this.runtime.version };
  }

  categories() { return this.runtime.getOperationalCategories(this.tariffId); }

  async search(query: string, categoryId?: V3CategoryFilter, limit = 60): Promise<V3SaleArticle[]> {
    const articles = await this.runtime.searchOperationalArticles(query, categoryId, limit);
    return this.priceArticles(articles);
  }

  /** Bounded native IDs are candidates only; prices/taxes still come from sale authority. */
  async getMany(articleIds: string[]): Promise<V3SaleArticle[]> {
    if (articleIds.length > 30) throw new LargeMasterSyncV3Error('SYNC_V3_PAGE_LIMIT_EXCEEDED');
    const articles = await Promise.all([...new Set(articleIds)].map(articleId => this.runtime.getOperationalArticle(id(articleId))));
    return this.priceArticles(articles.filter((article): article is RecordObject => article !== null));
  }

  async get(articleId: string): Promise<V3SaleArticle | null> {
    const article = await this.runtime.getOperationalArticle(id(articleId));
    if (!article) return null;
    return (await this.priceArticles([article]))[0] || null;
  }

  async findBarcode(barcode: string, exactCode = false): Promise<{ saleArticle: V3SaleArticle; variant: RecordObject | null } | null> {
    const match = exactCode ? await this.runtime.findOperationalCode(id(barcode)) : await this.runtime.findBarcode(id(barcode));
    if (!match) return null;
    const saleArticle = await this.get(match.articleId);
    if (!saleArticle) return null;
    if (!match.variantId) return { saleArticle, variant: null };
    const variants = await this.runtime.getOperationalVariants(match.articleId);
    const variant = variants.find(row => id(row.id) === match.variantId && row.active === true);
    return variant ? { saleArticle, variant } : null;
  }
}
