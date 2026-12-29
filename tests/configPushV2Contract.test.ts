import assert from 'node:assert/strict';
import test from 'node:test';
import {ownBrowserFixtureTimers} from './browserFixtureLifecycle';
const fixtureTimers=ownBrowserFixtureTimers();
test.after(async()=>{const {supabase}=await import('../utils/supabase');await supabase.auth.stopAutoRefresh();fixtureTimers.dispose();});

class MemoryStorage {
    private values = new Map<string, string>();
    getItem(key: string) { return this.values.get(key) ?? null; }
    setItem(key: string, value: string) { this.values.set(key, String(value)); }
    removeItem(key: string) { this.values.delete(key); }
    clear() { this.values.clear(); }
}

class TestCustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, options?: { detail?: unknown }) {
        this.type = type;
        this.detail = options?.detail;
    }
}

const localStorage = new MemoryStorage();
const sessionStorage = new MemoryStorage();
const dispatchedEvents: Array<{ type: string; detail?: unknown }> = [];
Object.assign(globalThis, {
    localStorage,
    sessionStorage,
    CustomEvent: TestCustomEvent,
    window: {
        localStorage,
        setTimeout,
        clearTimeout,
        dispatchEvent: (event: { type?: string; detail?: unknown }) => {
            if (event?.type) dispatchedEvents.push({ type: event.type, detail: event.detail });
            return true;
        },
    },
});

const { getInitialConfig } = await import('../constants');
const { db } = await import('../utils/db');
const { dbAdapter } = await import('../services/db');
const lifecycle = await import('../utils/erpSyncLifecycle');
const { resolvePosSalesStartView } = await import('../utils/posStartupView');
const { calculatePointsEarned } = await import('../utils/loyaltyEngine');

const terminalId = '9ffc6771-7845-4976-afd3-20cebc3cc6e8';
const taxId = '7e70f4fd-240d-4665-99c9-603f3615ee0e';
const deviceId = 'DEV-QA-CONTRACT';
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const collections = new Map<string, unknown>();

const resetHarness = () => {
    // This suite models CURRENT storage in memory; security v2 has separate durable/HTTP suites.
    dbAdapter.readPosSecurityState = async () => [];
    localStorage.clear();
    sessionStorage.clear();
    dispatchedEvents.length = 0;
    collections.clear();
    const config = getInitialConfig('Supermercado' as any);
    const localTerminalId = config.terminals[0].id;
    collections.set('config', clone(config));
    collections.set('products', []);
    collections.set('productPrices', []);
    localStorage.setItem('CLIC_ERP_BASE_URL', 'https://erp.example.test');
    localStorage.setItem('CLIC_POS_DEVICE_ID', deviceId);
    localStorage.setItem('clic_tenant_id', 'tenant-config-push-contract');
    localStorage.setItem('clic_erp_sync_tenant_id', 'tenant-config-push-contract');
    localStorage.setItem('clic_erp_sync_terminal_id', terminalId);
    localStorage.setItem('clic_erp_sync_local_terminal_id', localTerminalId);
    localStorage.setItem('active_terminal_id', localTerminalId);
    localStorage.setItem('clic_pos_config_push_v2_state', JSON.stringify({
        versionHash: null,
        domainVersions: {},
        inFlight: null,
    }));
    (db as any).get = async (collection: string) => clone(collections.get(collection) ?? []);
    (db as any).save = async (collection: string, value: unknown) => {
        collections.set(collection, clone(value));
    };
    return { config, localTerminalId };
};

const makeEvent = (id: string, scopes: string[], versions: Record<string, number>) => ({
    id,
    event_type: 'CONFIG_PUSH_V2',
    status: 'PROCESSING',
    payload: {
        contract_version: 2,
        snapshot_id: `snapshot-${id}`,
        version_hash: `hash-${id}`,
        versions,
        scopes,
        terminal_id: terminalId,
    },
});

const runEvent = async (input: {
    id: string;
    scopes: string[];
    versions: Record<string, number>;
    domains?: Record<string, unknown>;
    snapshotResponses?: Response[];
    observe?: (acks: Array<Record<string, unknown>>) => void;
    onAck?: (body: Record<string, unknown>) => void;
    onSnapshot?: () => void;
}) => {
    const event = makeEvent(input.id, input.scopes, input.versions);
    let outboxServed = false;
    const acks: Array<Record<string, unknown>> = [];
    const snapshotUrls: string[] = [];
    const responses = [...(input.snapshotResponses || [])];
    globalThis.fetch = (async (request: string | URL | Request, init?: RequestInit) => {
        const url = String(request);
        if (url.includes('/outbox/pull')) {
            if (outboxServed) return Response.json({ status: 'success', events: [], count: 0 });
            outboxServed = true;
            return Response.json({ status: 'success', events: [event], count: 1 });
        }
        if (url.includes('/config-snapshots/')) {
            snapshotUrls.push(url);
            input.onSnapshot?.();
            const queued = responses.shift();
            if (queued) return queued;
            return Response.json({
                status: 'success',
                snapshot_id: event.payload.snapshot_id,
                version_hash: event.payload.version_hash,
                versions: input.versions,
                scopes: input.scopes,
                domains: input.domains || {},
            });
        }
        if (url.includes('/outbox/ack')) {
            const body = JSON.parse(String(init?.body || '{}'));
            acks.push(body);
            input.onAck?.(body);
            return Response.json({ status: 'success', outbox_id: body.outbox_id, applied_status: body.status });
        }
        throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    input.observe?.(acks);
    const result = await lifecycle.triggerErpSyncOutbox('manual_sync');
    return { result, acks, snapshotUrls };
};

test('maps ERP prices { cursor, prices } to canonical productPrices', async () => {
    resetHarness();
    const prices = Array.from({ length: 6 }, (_, index) => ({
        product_id: `product-${index}`,
        item_id: `item-${index}`,
        tariff_id: 'tariff-1',
        tariff_code: 'GENERAL',
        price: index + 10,
        updated_at: '2026-07-14T00:00:00.000Z',
    }));
    const writes = await lifecycle.buildConfigPushV2DomainWrites('prices', { cursor: 'cursor-1', prices });
    assert.deepEqual(writes.map((write) => write.collection), ['productPrices']);
    assert.equal((writes[0].value as unknown[]).length, 6);
    assert.equal((writes[0].value as any[])[0].productId, 'product-0');
    assert.equal((writes[0].value as any[])[0].tariffId, 'tariff-1');
});

test('migrates legacy config and documents version keys to canonical ERP domains', () => {
    resetHarness();
    localStorage.setItem('clic_pos_config_push_v2_state', JSON.stringify({
        versionHash: 'legacy-domain-state',
        domainVersions: { config: 7, terminal_config: 6, documents: 4 },
    }));

    assert.deepEqual(lifecycle.getConfigPushV2Diagnostics().domainVersions, {
        terminal_config: 7,
        fiscal: 4,
    });
});

test('accepts an empty ERP prices array as an authoritative clear', async () => {
    resetHarness();
    const writes = await lifecycle.buildConfigPushV2DomainWrites('prices', { cursor: 'cursor-empty', prices: [] });
    assert.equal(writes[0].collection, 'productPrices');
    assert.deepEqual(writes[0].value, []);
});

test('keeps compatibility with legacy productPrices', async () => {
    resetHarness();
    const writes = await lifecycle.buildConfigPushV2DomainWrites('prices', {
        productPrices: [{ productId: 'p1', tariffId: 't1', price: 25 }],
    });
    assert.equal(writes[0].collection, 'productPrices');
    assert.equal((writes[0].value as any[])[0].price, 25);
});

test('maps terminal_config to the existing terminal without replacing BusinessConfig', async () => {
    const { config, localTerminalId } = resetHarness();
    const writes = await lifecycle.buildConfigPushV2DomainWrites('config', {
        terminal: {
            terminal_id: terminalId,
            config: { session: { autoLockMinutes: 7 } },
        },
        resolved: {},
    });
    const nextConfig = writes.find((write) => write.collection === 'config')?.value as any;
    assert.equal(nextConfig.currencySymbol, config.currencySymbol);
    assert.equal(nextConfig.terminals.find((terminal: any) => terminal.id === localTerminalId).config.security.autoLogoutMinutes, 7);
});

test('applies and persists USD from CONFIG_PUSH_V2 while keeping DOP enabled', async () => {
    const { localTerminalId } = resetHarness();
    const { result, acks } = await runEvent({
        id: 'usd-base-currency',
        scopes: ['terminal_config'],
        versions: { terminal_config: 7 },
        domains: {
            terminal_config: {
                terminal: {
                    terminal_id: terminalId,
                    config: {
                        currency_code: 'USD',
                        currencies: {
                            default: 'USD',
                            base: 'USD',
                            list: [
                                { code: 'DOP', symbol: 'RD$', exchange_rate: 1, is_base: false, enabled: true },
                                { code: 'USD', symbol: 'US$', exchange_rate: 59, is_base: true, enabled: true },
                            ],
                        },
                    },
                },
                resolved: {},
            },
        },
    });

    assert.equal(result?.applied, 1);
    assert.equal(acks[0].status, 'APPLIED');

    const persisted = clone(collections.get('config')) as any;
    const persistedTerminal = persisted.terminals.find((terminal: any) => terminal.id === localTerminalId);
    assert.ok(persistedTerminal);
    assert.equal(persisted.currencies.find((currency: any) => currency.code === 'USD')?.isBase, true);
    assert.equal(persisted.currencies.find((currency: any) => currency.code === 'USD')?.isEnabled, true);
    assert.equal(persisted.currencies.find((currency: any) => currency.code === 'DOP')?.isBase, false);
    assert.equal(persisted.currencies.find((currency: any) => currency.code === 'DOP')?.isEnabled, true);
    assert.equal(persisted.currencySymbol, 'US$');
    assert.equal(persistedTerminal.config.currencies.list.find((currency: any) => currency.code === 'USD')?.enabled, true);
    assert.equal(persistedTerminal.config.currencies.list.find((currency: any) => currency.code === 'DOP')?.enabled, true);

    const configEvent = dispatchedEvents.find((event) => event.type === 'configUpdated');
    assert.deepEqual(configEvent?.detail, persisted);

    const configReloadedAfterRestart = clone(collections.get('config')) as any;
    assert.equal(configReloadedAfterRestart.currencies.find((currency: any) => currency.isBase)?.code, 'USD');
    assert.equal(configReloadedAfterRestart.currencySymbol, 'US$');

    const diagnostics = lifecycle.getConfigPushV2Diagnostics();
    assert.equal(diagnostics.versionHash, 'hash-usd-base-currency');
    assert.equal(diagnostics.domainVersions.terminal_config, 7);
    assert.ok(diagnostics.appliedAt);
});

test('CONFIG_PUSH_V2 persiste el perfil canónico de empresa y emite configUpdated', async () => {
    resetHarness();
    const { result, acks } = await runEvent({
        id: 'company-profile',
        scopes: ['terminal_config'],
        versions: { terminal_config: 9 },
        domains: {
            terminal_config: {
                terminal: { terminal_id: terminalId, config: {} },
                resolved: {
                    company: {
                        trade_name: 'Comercial ERP',
                        legal_name: 'Empresa ERP, SRL',
                        tax_id: '1-01-99999-9',
                        phone: '809-555-0199',
                        address_line: 'Calle ERP #10',
                        email: 'empresa@erp.test',
                        website: 'https://erp.test',
                        receipt_logo_url: 'https://cdn.erp.test/receipt.png',
                        logo_url: 'https://cdn.erp.test/general.png',
                    },
                },
            },
        },
    });

    assert.equal(result?.applied, 1);
    assert.equal(acks[0].status, 'APPLIED');

    const persisted = clone(collections.get('config')) as any;
    assert.deepEqual(persisted.companyInfo, {
        name: 'Comercial ERP',
        rnc: '1-01-99999-9',
        phone: '809-555-0199',
        address: 'Calle ERP #10',
        email: 'empresa@erp.test',
        website: 'https://erp.test',
    });
    assert.equal(persisted.receiptConfig.logo, 'https://cdn.erp.test/receipt.png');

    const configEvent = dispatchedEvents.find((event) => event.type === 'configUpdated');
    assert.deepEqual(configEvent?.detail, persisted);
});

test('applies DOP, EUR and USD from terminal.config when resolved data is present', async () => {
    const { localTerminalId } = resetHarness();
    const { result, acks } = await runEvent({
        id: 'terminal-multicurrency-list',
        scopes: ['terminal_config'],
        versions: { terminal_config: 8 },
        domains: {
            terminal_config: {
                currency_code: 'DOP',
                terminal: {
                    terminal_id: terminalId,
                    config: {
                        currency_code: 'DOP',
                        allowed_currency_codes: ['DOP', 'EUR', 'USD'],
                        currencies: {
                            default: 'DOP',
                            base: 'DOP',
                            list: [
                                { code: 'DOP', name: 'Peso Dominicano', symbol: 'RD$', exchange_rate: 1, is_base: true, enabled: true },
                                { code: 'EUR', name: 'Euro', symbol: '€', exchange_rate: 70, is_base: false, enabled: true },
                                { code: 'USD', name: 'Dólar Estadounidense', symbol: '$', exchange_rate: 60, is_base: false, enabled: true },
                            ],
                        },
                    },
                },
                resolved: {
                    pricing: {
                        tariffs: [],
                    },
                },
            },
        },
    });

    assert.equal(result?.applied, 1);
    assert.equal(acks[0].status, 'APPLIED');

    const persisted = clone(collections.get('config')) as any;
    const persistedTerminal = persisted.terminals.find((terminal: any) => terminal.id === localTerminalId);
    assert.deepEqual(
        persisted.currencies.map((currency: any) => currency.code),
        ['DOP', 'EUR', 'USD']
    );
    assert.equal(persisted.currencies.find((currency: any) => currency.code === 'DOP')?.isBase, true);
    assert.equal(persisted.currencies.find((currency: any) => currency.code === 'EUR')?.rate, 70);
    assert.equal(persisted.currencies.find((currency: any) => currency.code === 'USD')?.rate, 60);
    assert.deepEqual(persistedTerminal.config.allowedCurrencyCodes, ['DOP', 'EUR', 'USD']);
    assert.deepEqual(persistedTerminal.config.financial.acceptedCurrencies, ['DOP', 'EUR', 'USD']);
    assert.deepEqual(
        persistedTerminal.config.currencies.list.map((currency: any) => currency.code),
        ['DOP', 'EUR', 'USD']
    );

    const configReloadedAfterRestart = clone(collections.get('config')) as any;
    assert.deepEqual(
        configReloadedAfterRestart.currencies.map((currency: any) => currency.code),
        ['DOP', 'EUR', 'USD']
    );
});

test('applies RETAIL to RESTAURANT terminal_config, persists it and refreshes runtime state', async () => {
    const { localTerminalId } = resetHarness();
    const { result, acks } = await runEvent({
        id: 'restaurant-mode',
        scopes: ['terminal_config'],
        versions: { terminal_config: 2 },
        domains: {
            terminal_config: {
                terminal: { terminal_id: terminalId, config: {} },
                business_config: {
                    vertical_negocio: 'RESTAURANT',
                    businessVertical: 'RESTAURANT',
                    usa_mesas: true,
                    useTables: true,
                    pantalla_inicio: 'MAPA_MESAS',
                },
                operational: {
                    vertical_negocio: 'RESTAURANT',
                    usa_mesas: true,
                    pantalla_inicio: 'MAPA_MESAS',
                },
                vertical_negocio: 'RESTAURANT',
                usa_mesas: true,
                useTables: true,
                pantalla_inicio: 'MAPA_MESAS',
            },
        },
    });

    assert.equal(result?.applied, 1);
    assert.equal(acks[0].status, 'APPLIED');
    const persisted = clone(collections.get('config')) as any;
    const terminal = persisted.terminals.find((entry: any) => entry.id === localTerminalId);
    assert.equal(persisted.vertical, 'RESTAURANT');
    assert.equal(persisted.business_config.vertical_negocio, 'RESTAURANT');
    assert.equal(persisted.business_config.businessVertical, 'RESTAURANT');
    assert.equal(persisted.business_config.usa_mesas, true);
    assert.equal(persisted.business_config.useTables, true);
    assert.equal(persisted.business_config.pantalla_inicio, 'MAPA_MESAS');
    assert.equal(persisted.operational.vertical_negocio, 'RESTAURANT');
    assert.equal(terminal.config.operational.vertical_negocio, 'RESTAURANT');
    assert.equal(terminal.config.operational.usa_mesas, true);
    assert.equal(terminal.config.operational.pantalla_inicio, 'MAPA_MESAS');

    const configEvent = dispatchedEvents.find((event) => event.type === 'configUpdated');
    assert.deepEqual(configEvent?.detail, persisted);

    const configReloadedAfterRestart = clone(collections.get('config')) as any;
    const reloadedTerminal = configReloadedAfterRestart.terminals.find((entry: any) => entry.id === localTerminalId);
    assert.equal(resolvePosSalesStartView(configReloadedAfterRestart, reloadedTerminal.config), 'TABLE_MAP');
});

test('persists ORDER_TAKER contract from CONFIG_PUSH_V2 across restart', async () => {
    const { localTerminalId } = resetHarness();
    const { result, acks } = await runEvent({
        id: 'order-taker-contract',
        scopes: ['terminal_config'],
        versions: { terminal_config: 12 },
        domains: {
            terminal_config: {
                terminal: {
                    terminal_id: terminalId,
                    terminal_type: 'ORDER_TAKER',
                    master_terminal_id: 'master-terminal-001',
                    device_profile: {
                        form_factor: 'TABLET',
                        orientation: 'PORTRAIT',
                        touch_optimized: true,
                    },
                    capabilities: ['TABLES', 'ORDERS', 'KDS_SEND'],
                    restrictions: ['NO_OFFLINE', 'NO_PAYMENTS', 'NO_FISCAL_DOCUMENTS', 'NO_CASH_SESSION', 'NO_Z_CLOSE'],
                    config: {
                        terminal_type: 'ORDER_TAKER',
                        master_terminal_id: 'master-terminal-001',
                        device_profile: {
                            form_factor: 'TABLET',
                            orientation: 'PORTRAIT',
                            touch_optimized: true,
                        },
                        capabilities: ['TABLES', 'ORDERS', 'KDS_SEND'],
                        restrictions: ['NO_OFFLINE', 'NO_PAYMENTS', 'NO_FISCAL_DOCUMENTS', 'NO_CASH_SESSION', 'NO_Z_CLOSE'],
                    },
                },
                resolved: {
                    terminal: {
                        terminal_type: 'ORDER_TAKER',
                        master_terminal_id: 'master-terminal-001',
                    },
                },
            },
        },
    });

    assert.equal(result?.applied, 1);
    assert.equal(acks[0].status, 'APPLIED');

    const persisted = clone(collections.get('config')) as any;
    const terminal = persisted.terminals.find((entry: any) => entry.id === localTerminalId);
    assert.equal(terminal.config.deviceRole.role, 'ORDER_TAKER');
    assert.equal(terminal.config.terminal_type, 'ORDER_TAKER');
    assert.equal(terminal.config.master_terminal_id, 'master-terminal-001');
    assert.deepEqual(terminal.config.deviceProfile, {
        formFactor: 'TABLET',
        orientation: 'PORTRAIT',
        touchOptimized: true,
    });
    assert.equal(terminal.config.device_profile.form_factor, 'TABLET');
    assert.deepEqual(terminal.config.capabilities, ['TABLES', 'ORDERS', 'KDS_SEND']);
    assert.ok(terminal.config.restrictions.includes('NO_OFFLINE'));
    assert.ok(terminal.config.restrictions.includes('NO_PAYMENTS'));

    const reloaded = clone(collections.get('config')) as any;
    const reloadedTerminal = reloaded.terminals.find((entry: any) => entry.id === localTerminalId);
    assert.equal(reloadedTerminal.config.deviceRole.role, 'ORDER_TAKER');
    assert.equal(reloadedTerminal.config.master_terminal_id, 'master-terminal-001');
    assert.equal(reloadedTerminal.config.deviceProfile.formFactor, 'TABLET');
});

test('same terminal_config version hash is idempotent and does not download or reapply', async () => {
    resetHarness();
    const input = {
        id: 'restaurant-idempotent',
        scopes: ['terminal_config'],
        versions: { terminal_config: 2 },
        domains: {
            terminal_config: {
                terminal: { terminal_id: terminalId, config: {} },
                business_config: {
                    vertical_negocio: 'RESTAURANT',
                    usa_mesas: true,
                    pantalla_inicio: 'MAPA_MESAS',
                },
            },
        },
    };
    const first = await runEvent(input);
    const second = await runEvent(input);

    assert.equal(first.result?.applied, 1);
    assert.equal(second.result?.applied, 1);
    assert.equal(second.snapshotUrls.length, 0);
    assert.equal(second.acks[0].status, 'APPLIED');
});

test('terminal_config persistence failure never ACKs APPLIED', async () => {
    const { config } = resetHarness();
    let failNextConfigWrite = true;
    (db as any).save = async (collection: string, value: unknown) => {
        if (collection === 'config' && failNextConfigWrite) {
            failNextConfigWrite = false;
            throw new Error('simulated config persistence failure');
        }
        collections.set(collection, clone(value));
    };

    const { result, acks } = await runEvent({
        id: 'restaurant-persistence-failure',
        scopes: ['terminal_config'],
        versions: { terminal_config: 2 },
        domains: {
            terminal_config: {
                terminal: { terminal_id: terminalId, config: {} },
                business_config: {
                    vertical_negocio: 'RESTAURANT',
                    usa_mesas: true,
                    pantalla_inicio: 'MAPA_MESAS',
                },
            },
        },
    });

    assert.equal(result?.applied, 0);
    assert.equal(result?.failed, 1);
    assert.equal(acks[0].status, 'FAILED');
    assert.equal((collections.get('config') as any).vertical, config.vertical);
});

test('maps nested loyalty into BusinessConfig and legacy loyalty collections', async () => {
    resetHarness();
    const writes = await lifecycle.buildConfigPushV2DomainWrites('loyalty', {
        loyalty: {
            config: { isEnabled: true, earnRate: 2, redeemRate: 0.5, minRedemptionPoints: 10, expirationMonths: 12, excludedCategories: [] },
            loyaltyPrograms: [{ id: 'program-1' }],
            loyaltyTiers: [{ id: 'tier-1' }],
            campaigns: [],
            coupons: [],
        },
    });
    assert.deepEqual((writes.find((write) => write.collection === 'loyaltyPrograms')?.value as any[]).map((row) => row.id), ['program-1']);
    assert.deepEqual((writes.find((write) => write.collection === 'loyaltyTiers')?.value as any[]).map((row) => row.id), ['tier-1']);
    assert.deepEqual(writes.find((write) => write.collection === 'campaigns')?.value, []);
    assert.deepEqual(writes.find((write) => write.collection === 'coupons')?.value, []);
    assert.equal((writes.find((write) => write.collection === 'config')?.value as any).loyalty.earnRate, 2);
});

test('an ERP loyalty push stores OFF before ACK and stops the checkout points preview', async () => {
    const { config } = resetHarness();
    const cart = [{ price: 100, quantity: 1 }] as Parameters<typeof calculatePointsEarned>[0];
    assert.equal(calculatePointsEarned(cart, config), 10);

    const { result, acks } = await runEvent({
        id: 'disable-loyalty', scopes: ['loyalty'], versions: { loyalty: 2 },
        domains: { loyalty: { loyalty: { config: { ...config.loyalty, isEnabled: false } } } },
        onAck: (ack) => {
            assert.equal(ack.status, 'APPLIED');
            assert.equal((collections.get('config') as typeof config).loyalty?.isEnabled, false);
        },
    });

    assert.equal(result?.applied, 1);
    assert.equal(acks[0].status, 'APPLIED');
    const updatedConfig = collections.get('config') as typeof config;
    assert.equal(updatedConfig.loyalty?.isEnabled, false);
    assert.equal(calculatePointsEarned(cart, updatedConfig), 0);
});

test('out-of-order loyalty and mixed terminal ACKs cannot undo a newer OFF rule', async () => {
    const { config } = resetHarness();
    const on = config.loyalty;
    const off = { ...on, isEnabled: false };
    const loyalty = (version: number, rule: unknown) => runEvent({
        id: `loyalty-order-${version}`, scopes: ['loyalty'], versions: { loyalty: version },
        domains: { loyalty: { loyalty: { config: rule } } },
    });
    const savedConfig = () => collections.get('config') as typeof config;
    const savedVersion = () => lifecycle.getConfigPushV2Diagnostics().domainVersions.loyalty;

    assert.equal((await loyalty(5, off)).acks[0].status, 'APPLIED');
    assert.equal(savedConfig().erpLoyaltyPolicyVersion?.version, 5);
    // Restart after durable OFF was written but before the outbox cursor made it to storage.
    localStorage.setItem('clic_pos_config_push_v2_state', JSON.stringify({
        versionHash: 'previous-loyalty', domainVersions: { loyalty: 3 }, inFlight: null,
    }));
    const oldest = await loyalty(3, on);
    assert.equal(oldest.acks[0].status, 'APPLIED');
    assert.deepEqual(oldest.snapshotUrls, []);
    assert.equal(savedVersion(), 5);

    const scope = ['terminal_config', 'loyalty'];
    const versions = { terminal_config: 2, loyalty: 4 };
    const mixedEvent = makeEvent('mixed-old-loyalty', scope, versions);
    const mixed = await runEvent({
        id: mixedEvent.id, scopes: scope, versions,
        snapshotResponses: [Response.json({
            status: 'success', snapshot_id: mixedEvent.payload.snapshot_id,
            version_hash: mixedEvent.payload.version_hash, versions, scopes: ['terminal_config'],
            domains: { terminal_config: {
                terminal: { terminal_id: terminalId, config: { loyalty: on, session: { autoLockMinutes: 9 } } },
                resolved: { loyalty: { config: on } },
            } },
        })],
    });
    assert.equal(mixed.acks[0].status, 'APPLIED');
    assert.equal(lifecycle.getConfigPushV2Diagnostics().domainVersions.terminal_config, 2);
    assert.equal(savedVersion(), 5);
    assert.equal(savedConfig().loyalty?.isEnabled, false);

    assert.deepEqual((await loyalty(4, on)).snapshotUrls, []);
    assert.equal(savedVersion(), 5);
    assert.equal(savedConfig().loyalty?.isEnabled, false);
    assert.equal((await loyalty(6, on)).acks[0].status, 'APPLIED');
    assert.equal(savedVersion(), 6);
    assert.equal(savedConfig().loyalty?.isEnabled, true);
    assert.equal(savedConfig().erpLoyaltyPolicyVersion?.version, 6);
});

test('an existing event hash cannot ACK a loyalty policy lost from durable config', async () => {
    const { config } = resetHarness();
    const id = 'recover-same-loyalty-hash';
    localStorage.setItem('clic_pos_config_push_v2_state', JSON.stringify({
        versionHash: `hash-${id}`, domainVersions: { loyalty: 5 }, inFlight: null,
    }));

    const { acks, snapshotUrls } = await runEvent({
        id, scopes: ['loyalty'], versions: { loyalty: 5 },
        domains: { loyalty: { loyalty: { config: { ...config.loyalty, isEnabled: false } } } },
        onAck: (ack) => {
            assert.equal(ack.status, 'APPLIED');
            const persisted = collections.get('config') as typeof config;
            assert.equal(persisted.loyalty?.isEnabled, false);
            assert.equal(persisted.erpLoyaltyPolicyVersion?.version, 5);
        },
    });
    assert.equal(acks[0].status, 'APPLIED');
    assert.equal(snapshotUrls.length, 1);
    assert.doesNotMatch(snapshotUrls[0], /current_version=/);
});

test('the same terminal needs durable loyalty evidence for its new store', async () => {
    const { config } = resetHarness();
    localStorage.setItem('clic_erp_sync_store_id', 'store-a');
    const off = { ...config.loyalty, isEnabled: false };
    const send = (id: string, version: number, rule: typeof config.loyalty, storeId: string | null) => runEvent({
        id, scopes: ['loyalty'], versions: { loyalty: version },
        domains: { loyalty: { ...(storeId ? { store_id: storeId } : {}), loyalty: { config: rule } } },
    });
    assert.equal((await send('store-a-off', 5, off, 'store-a')).acks[0].status, 'APPLIED');
    assert.equal((collections.get('config') as typeof config).erpLoyaltyPolicyVersion?.storeId, 'store-a');

    localStorage.setItem('clic_erp_sync_store_id', 'store-b');
    const wrongBranch = await send('queued-in-store-a', 6, config.loyalty, 'store-a');
    assert.notEqual(wrongBranch.acks[0]?.status, 'APPLIED');
    assert.equal((collections.get('config') as typeof config).loyalty?.isEnabled, false);
    const { acks, snapshotUrls } = await send('store-b-on', 2, config.loyalty, 'store-b');
    assert.equal(acks[0].status, 'APPLIED');
    assert.equal(snapshotUrls.length, 1);
    const saved = collections.get('config') as typeof config;
    assert.equal(saved.erpLoyaltyPolicyVersion?.storeId, 'store-b');
    assert.equal(saved.erpLoyaltyPolicyVersion?.version, 2);
    assert.equal(saved.loyalty?.isEnabled, true);
    const unscoped = await send('old-unscoped-policy', 10, off, null);
    assert.equal(unscoped.acks[0]?.status, 'APPLIED');
    assert.equal((collections.get('config') as typeof config).loyalty?.isEnabled, true);
    assert.equal((collections.get('config') as typeof config).erpLoyaltyPolicyVersion?.version, 2);
    const midDownload = await runEvent({
        id: 'changed-store-during-download', scopes: ['loyalty'], versions: { loyalty: 3 },
        domains: { loyalty: { store_id: 'store-b', loyalty: { config: off } } },
        onSnapshot: () => localStorage.setItem('clic_erp_sync_store_id', 'store-c'),
    });
    assert.notEqual(midDownload.acks[0]?.status, 'APPLIED');
    assert.equal((collections.get('config') as typeof config).loyalty?.isEnabled, true);
});

test('checkout waits for the current ERP store rule after changing branches', async () => {
    const { config } = resetHarness();
    const { preserveErpLoyaltyFromLegacyConfig, setErpLoyaltyBindingStoreId } = await import('../utils/loyaltyConfigAuthority');
    const cart = [{ price: 100, quantity: 1 }] as Parameters<typeof calculatePointsEarned>[0];
    const saved = () => collections.get('config') as typeof config;
    const send = (storeId: string, version: number) => runEvent({
        id: `points-${storeId}`, scopes: ['loyalty'], versions: { loyalty: version },
        domains: { loyalty: { store_id: storeId, loyalty: { config: config.loyalty } } },
    });

    setErpLoyaltyBindingStoreId(localStorage, 'store-a');
    assert.equal(calculatePointsEarned(cart, saved()), 10);
    assert.equal((await send('store-a', 5)).acks[0]?.status, 'APPLIED');
    assert.equal(calculatePointsEarned(cart, saved()), 10);

    setErpLoyaltyBindingStoreId(localStorage, 'store-b');
    assert.equal(calculatePointsEarned(cart, saved()), 0);
    assert.ok(dispatchedEvents.some(event => event.type === 'erpLoyaltyBindingStoreChanged'));
    const refreshed = preserveErpLoyaltyFromLegacyConfig(saved(), config, {
        tenantId: 'tenant-config-push-contract', terminalId, storeId: 'store-b',
    });
    assert.equal(calculatePointsEarned(cart, refreshed), 0);
    assert.equal(refreshed.erpLoyaltyPolicyVersion?.storeId, 'store-a');
    collections.set('config', refreshed);

    assert.equal((await send('store-b', 2)).acks[0]?.status, 'APPLIED');
    assert.equal(calculatePointsEarned(cart, saved()), 10);
});

test('a stamped loyalty snapshot cannot acknowledge a missing program policy', async () => {
    const { config } = resetHarness();
    localStorage.setItem('clic_erp_sync_store_id', 'store-a');
    const { acks } = await runEvent({
        id: 'stamped-no-loyalty-policy', scopes: ['loyalty'], versions: { loyalty: 5 },
        domains: { loyalty: { store_id: 'store-a', loyalty: { config: null, campaigns: [], coupons: [] } } },
    });
    assert.notEqual(acks[0]?.status, 'APPLIED');
    assert.equal((collections.get('config') as typeof config).erpLoyaltyPolicyVersion, undefined);
});

test('a campaign-only snapshot does not prove a newer program policy was applied', async () => {
    const { config } = resetHarness();
    localStorage.setItem('clic_erp_sync_store_id', 'store-a');
    const send = (id: string, version: number, loyalty: Record<string, unknown>, storeId?: string) => runEvent({
        id, scopes: ['loyalty'], versions: { loyalty: version },
        domains: { loyalty: { ...(storeId ? { store_id: storeId } : {}), loyalty } },
    });
    assert.equal((await send('policy-off', 5, { config: { ...config.loyalty, isEnabled: false } }, 'store-a')).acks[0].status, 'APPLIED');
    assert.equal((await send('only-campaigns', 7, { config: null, campaigns: [], coupons: [] })).acks[0].status, 'APPLIED');
    const program = () => (collections.get('config') as typeof config).erpLoyaltyPolicyVersion;
    assert.equal(program()?.version, 5);

    const genuineChange = await send('policy-on', 6, { config: config.loyalty }, 'store-a');
    assert.equal(genuineChange.acks[0].status, 'APPLIED');
    assert.equal(genuineChange.snapshotUrls.length, 1);
    assert.equal(program()?.version, 6);
});

test('a loyalty policy without an explicit Boolean cannot be applied or acknowledged', async () => {
    const { config } = resetHarness();
    const { acks } = await runEvent({
        id: 'malformed-loyalty-policy', scopes: ['loyalty'], versions: { loyalty: 5 },
        domains: { loyalty: { loyalty: { config: { ...config.loyalty, isEnabled: 'false' } } } },
    });
    assert.notEqual(acks[0]?.status, 'APPLIED');
    assert.equal((collections.get('config') as typeof config).erpLoyaltyPolicyVersion, undefined);
    assert.equal((collections.get('config') as typeof config).loyalty?.isEnabled, true);
});

test('writes from kiosk redemption and payment audit retain the latest ERP program rule', async () => {
    const { config, localTerminalId } = resetHarness();
    const { persistKioskCouponTicketReference } = await import('../utils/couponService');
    const { createPaymentIntegrationAuditEvent, dispatchAuditEventConfigUpdate } = await import('../services/payments/paymentIntegrationAudit');
    const integration = {
        id: 'integration-active', name: 'Payment test', provider: 'INGENICO_AZUL_WEBAPI',
        environment: 'TEST', isEnabled: true, baseUrl: 'https://payment.example.test',
    } as NonNullable<typeof config.integrations>[number];
    const fallback = { ...config, integrations: [integration], coupons: [{
        id: 'coupon-active', code: 'TEST-CUPON', campaignId: 'campaign', status: 'ASSIGNED' as const,
        createdAt: '2026-11-28T12:00:00Z',
    }] };
    collections.set('config', fallback);
    assert.equal((await runEvent({
        id: 'disable-before-audit', scopes: ['loyalty'], versions: { loyalty: 5 },
        domains: { loyalty: { loyalty: { config: { ...config.loyalty, isEnabled: false } } } },
    })).acks[0].status, 'APPLIED');

    const couponConfig = await persistKioskCouponTicketReference(
        db, fallback, 'coupon-active', localTerminalId, 'TICKET-1', () => {},
    );
    assert.equal(couponConfig?.coupons?.[0].ticketRef, 'TICKET-1');
    assert.equal(couponConfig?.coupons?.[0].status, 'REDEEMED');
    assert.equal(couponConfig?.loyalty?.isEnabled, false);
    assert.equal(couponConfig?.erpLoyaltyPolicyVersion?.version, 5);

    const event = createPaymentIntegrationAuditEvent(integration, {
        action: 'SALE', status: 'SUCCESS', message: 'Fixture',
    });
    const audited = await dispatchAuditEventConfigUpdate(fallback, integration.id, event);
    assert.equal(audited?.integrations?.[0].auditEvents?.[0].id, event.id);
    assert.equal(audited?.coupons?.[0].ticketRef, 'TICKET-1');
    assert.equal(audited?.loyalty?.isEnabled, false);
    assert.equal(audited?.erpLoyaltyPolicyVersion?.version, 5);
});

test('a delayed resolved refresh and pending bootstrap cannot restore earlier unversioned ON', async () => {
    const { config, localTerminalId } = resetHarness();
    const { syncManager } = await import('../services/sync/SyncManager');
    const snapshot = {
        terminal_id: terminalId,
        tenant_id: 'tenant-config-push-contract',
        resolved: { loyalty: { config: { ...config.loyalty, isEnabled: true } } },
    };
    const staleBase = { ...config, loyalty: { ...config.loyalty!, isEnabled: false } };
    const priorRehydrate = db.rehydrateOperationalDocumentState;
    db.rehydrateOperationalDocumentState = async () => undefined as never;
    try {
        const bootstrap = await syncManager.refreshTerminalResolvedConfig(snapshot, {
            baseConfig: staleBase, supplementalMode: 'skip',
        });
        assert.equal(bootstrap?.loyalty?.isEnabled, true);
        assert.equal(bootstrap?.erpLoyaltyPolicyVersion, undefined);

        let requestStarted!: () => void;
        let returnOldSnapshot!: (response: Response) => void;
        const started = new Promise<void>(resolve => { requestStarted = resolve; });
        const delayedResponse = new Promise<Response>(resolve => { returnOldSnapshot = resolve; });
        globalThis.fetch = async (request) => {
            assert.match(String(request), /\/terminals\/[^/]+\/config/);
            requestStarted();
            return delayedResponse;
        };
        const refresh = syncManager.refreshTerminalResolvedConfig(undefined, {
            baseConfig: config, supplementalMode: 'skip',
        });
        await Promise.race([started, refresh.then(() => { throw new Error('Expected the ERP config request'); })]);
        try {
            assert.equal((await runEvent({
                id: 'durable-disable-loyalty', scopes: ['loyalty'], versions: { loyalty: 5 },
                domains: { loyalty: { loyalty: { config: { ...config.loyalty, isEnabled: false } } } },
            })).acks[0].status, 'APPLIED');
        } finally {
            returnOldSnapshot(Response.json({ terminal_config: snapshot }));
        }
        const refreshed = await refresh;
        assert.equal(refreshed?.loyalty?.isEnabled, false);
        assert.equal(refreshed?.erpLoyaltyPolicyVersion?.version, 5);

        localStorage.setItem('clic_pos_terminal_config_pending_snapshot', JSON.stringify({
            erpTerminalId: terminalId, localTerminalId, snapshot,
        }));
        globalThis.fetch = async () => { throw new Error('ERP unavailable'); };
        const pending = await syncManager.refreshTerminalResolvedConfig(undefined, { supplementalMode: 'skip' });
        assert.equal(pending?.loyalty?.isEnabled, false);
        assert.equal((collections.get('config') as typeof config).erpLoyaltyPolicyVersion?.version, 5);
    } finally {
        db.rehydrateOperationalDocumentState = priorRehydrate;
    }
});

test('applies prices + terminal_config + loyalty atomically and ACKs APPLIED', async () => {
    resetHarness();
    const { result, acks, snapshotUrls } = await runEvent({
        id: 'multi-domain',
        scopes: ['prices', 'terminal_config', 'loyalty'],
        versions: { prices: 2, terminal_config: 3, loyalty: 4 },
        domains: {
            prices: { cursor: 'p2', prices: [{ product_id: 'p1', tariff_id: 't1', price: 12 }] },
            terminal_config: { terminal: { terminal_id: terminalId, config: { session: { autoLockMinutes: 9 } } }, resolved: {} },
            loyalty: { loyalty: { config: { isEnabled: true, earnRate: 1, redeemRate: 1, minRedemptionPoints: 0, expirationMonths: 0, excludedCategories: [] }, campaigns: [], coupons: [] } },
        },
    });
    assert.equal(result?.applied, 1);
    assert.equal(acks[0].status, 'APPLIED');
    assert.match(snapshotUrls[0], /scopes=prices%2Cterminal_config%2Cloyalty/);
    assert.equal((collections.get('productPrices') as any[]).length, 1);
    const state = JSON.parse(localStorage.getItem('clic_pos_config_push_v2_state') || '{}');
    assert.deepEqual(state.domainVersions, { prices: 2, terminal_config: 3, loyalty: 4 });
});

test('CONFIG_PUSH_V2 acopla fiscal y catálogo y confirma después del commit local', async () => {
    resetHarness();
    localStorage.setItem('clic_pos_config_push_v2_state', JSON.stringify({
        versionHash: 'previous-fiscal-hash', domainVersions: { catalog: 11, fiscal: 7 }, inFlight: null,
    }));
    const originalAtomicSave = dbAdapter.saveDocumentsAtomically;
    const committedCollections: string[][] = [];
    const before = clone([...collections]);
    let release!: () => void; let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const committing = new Promise<void>(resolve => { entered = resolve; });
    let observedAcks: Array<Record<string, unknown>> = [];
    let atAck: any;
    (dbAdapter as any).saveDocumentsAtomically = async (documents: any[], _requireAbsent: boolean, replaceCollections: string[]) => {
        entered();
        await barrier;
        committedCollections.push([...replaceCollections]);
        const grouped = new Map<string, any[]>();
        for (const document of documents) {
            const rows = grouped.get(document.collectionName) || [];
            rows.push(clone(document.document));
            grouped.set(document.collectionName, rows);
        }
        for (const collection of replaceCollections) {
            const rows = grouped.get(collection) || [];
            collections.set(collection, collection === 'config' ? clone(rows[0] || {}) : clone(rows));
        }
    };
    try {
        const operation = runEvent({
            observe: acks => { observedAcks = acks; },
            onAck: body => { if (body.status === 'APPLIED') atAck = { data: clone([...collections]), state: lifecycle.getConfigPushV2Diagnostics() }; },
            id: 'fiscal-catalog-coupled',
            scopes: ['catalog', 'fiscal'],
            versions: { catalog: 12, fiscal: 8 },
            domains: {
                fiscal: { taxes: [{ id: taxId, code: '001', name: 'ITBIS', rate: 0.18 }] },
                catalog: { products: [{ id: 'shirt-a', sku: 'REF-0001', name: 'CAMISA A', precio_venta: 100.57, taxable: true, tax_id: taxId }] },
            },
        });
        await committing;
        assert.deepEqual(observedAcks, []);
        assert.deepEqual([...collections], before);
        assert.deepEqual(lifecycle.getConfigPushV2Diagnostics().domainVersions, { catalog: 11, fiscal: 7 });
        assert.equal(lifecycle.getConfigPushV2Diagnostics().versionHash, 'previous-fiscal-hash');
        release();
        const { result, acks, snapshotUrls } = await operation;
        assert.equal(result?.applied, 1);
        assert.equal(acks[0].status, 'APPLIED');
        assert.match(snapshotUrls[0], /scopes=catalog%2Cfiscal/);
        assert.deepEqual(atAck.data, [...collections]);
        assert.deepEqual(atAck.state.domainVersions, { catalog: 12, fiscal: 8 });
        assert.ok(committedCollections[0].includes('config'));
        assert.equal(committedCollections.length, 1);
        assert.ok(committedCollections[0].includes('taxes'));
        assert.ok(committedCollections[0].includes('products'));
        const shirt = (collections.get('products') as any[]).find((product) => product.sku === 'REF-0001');
        assert.equal(shirt.taxable, true);
        assert.equal(shirt.price, 100.57);
        assert.deepEqual(shirt.appliedTaxIds, [taxId]);
    } finally {
        release();
        (dbAdapter as any).saveDocumentsAtomically = originalAtomicSave;
    }
});

test('catalog-only version bump uses the projected delta and does not download the full snapshot', async () => {
    const { config } = resetHarness();
    localStorage.setItem('clic_pos_config_push_v2_state', JSON.stringify({
        versionHash: 'previous-hash', domainVersions: { catalog: 1880, fiscal: 996 }, inFlight: null,
    }));
    const { syncManager } = await import('../services/sync/SyncManager');
    const originalRefresh = syncManager.refreshTerminalResolvedConfig;
    const calls: unknown[] = [];
    (syncManager as any).refreshTerminalResolvedConfig = async (_snapshot: unknown, options: unknown) => {
        calls.push(options);
        return config;
    };
    try {
        const { result, acks, snapshotUrls } = await runEvent({
            id: 'catalog-delta-only',
            scopes: ['catalog', 'fiscal'],
            versions: { catalog: 1881, fiscal: 996 },
        });
        assert.equal(result?.applied, 1);
        assert.equal(acks[0].status, 'APPLIED');
        assert.equal(snapshotUrls.length, 0);
        assert.equal(calls.length, 1);
        const options = calls[0] as Record<string, unknown>;
        assert.equal(options.forceRemoteFetch, true);
        assert.equal(options.requireCatalogDelta, true);
        assert.deepEqual(options.resolvedScopes, ['catalog']);
        assert.ok((options.masterScopes as string[]).includes('items'));
        const state = JSON.parse(localStorage.getItem('clic_pos_config_push_v2_state') || '{}');
        assert.equal(state.domainVersions.catalog, 1881);
        assert.equal(state.domainVersions.fiscal, 996);
        assert.equal(state.versionHash, 'hash-catalog-delta-only');
    } finally {
        (syncManager as any).refreshTerminalResolvedConfig = originalRefresh;
    }
});

test('strict catalog delta does not fetch or ACK when the local catalog cursor is absent', async () => {
    resetHarness();
    const { syncManager } = await import('../services/sync/SyncManager');
    let fetchCount = 0;
    globalThis.fetch = (async () => {
        fetchCount += 1;
        throw new Error('unexpected fetch');
    }) as typeof fetch;
    const result = await syncManager.refreshTerminalResolvedConfig(undefined, {
        forceRemoteFetch: true,
        requireCatalogDelta: true,
        masterScopes: ['items'],
        resolvedScopes: ['catalog'],
        supplementalMode: 'skip',
    });
    assert.equal(result, null);
    assert.equal(fetchCount, 0);
});

test('catalog delta unavailable requests the fiscal/catalog snapshot and never ACKs APPLIED on failure', async () => {
    resetHarness();
    localStorage.setItem('clic_pos_config_push_v2_state', JSON.stringify({
        versionHash: 'previous-hash', domainVersions: { catalog: 1880, fiscal: 996 }, inFlight: null,
    }));
    const { syncManager } = await import('../services/sync/SyncManager');
    const originalRefresh = syncManager.refreshTerminalResolvedConfig;
    (syncManager as any).refreshTerminalResolvedConfig = async () => null;
    try {
        const { result, acks, snapshotUrls } = await runEvent({
            id: 'catalog-delta-fallback',
            scopes: ['catalog', 'fiscal'],
            versions: { catalog: 1881, fiscal: 996 },
            snapshotResponses: [new Response(JSON.stringify({ status: 'error', code: 'SYNC_SNAPSHOT_FAILED' }), {
                status: 409,
                headers: { 'Content-Type': 'application/json' },
            })],
        });
        assert.equal(result?.failed, 1);
        assert.equal(acks[0].status, 'FAILED');
        assert.equal(snapshotUrls.length, 1);
        assert.match(snapshotUrls[0], /scopes=catalog%2Cfiscal/);
    } finally {
        (syncManager as any).refreshTerminalResolvedConfig = originalRefresh;
    }
});

test('rolls back every prior collection when a later domain is invalid', async () => {
    resetHarness();
    const original = [{ id: 'old', productId: 'p0', tariffId: 't0', price: 1, updatedAt: 'old' }];
    collections.set('productPrices', clone(original));
    const { result, acks } = await runEvent({
        id: 'rollback',
        scopes: ['prices', 'loyalty'],
        versions: { prices: 2, loyalty: 2 },
        domains: {
            prices: { prices: [{ product_id: 'p1', tariff_id: 't1', price: 50 }] },
            loyalty: {},
        },
    });
    assert.equal(result?.failed, 1);
    assert.equal(acks[0].status, 'FAILED');
    assert.deepEqual(collections.get('productPrices'), original);
    const state = JSON.parse(localStorage.getItem('clic_pos_config_push_v2_state') || '{}');
    assert.equal(state.versionHash, null);
    assert.deepEqual(state.domainVersions, {});
});

test('retries a BUILDING snapshot and applies it once READY', async () => {
    resetHarness();
    const eventId = 'building';
    const event = makeEvent(eventId, ['prices'], { prices: 2 });
    const building = new Response(JSON.stringify({ status: 'pending', code: 'SYNC_SNAPSHOT_BUILDING', retry_after_ms: 1 }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
    });
    const ready = Response.json({
        status: 'success',
        snapshot_id: event.payload.snapshot_id,
        version_hash: event.payload.version_hash,
        versions: { prices: 2 },
        scopes: ['prices'],
        domains: { prices: { prices: [] } },
    });
    const { result, acks } = await runEvent({
        id: eventId,
        scopes: ['prices'],
        versions: { prices: 2 },
        snapshotResponses: [building, ready],
    });
    assert.equal(result?.applied, 1);
    assert.equal(acks.length, 1);
    assert.equal(acks[0].status, 'APPLIED');
});

test('ACKs FAILED for a non-retryable snapshot failure', async () => {
    resetHarness();
    const failed = new Response(JSON.stringify({ status: 'error', code: 'SYNC_SNAPSHOT_FAILED' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
    });
    const { result, acks } = await runEvent({
        id: 'snapshot-failed',
        scopes: ['prices'],
        versions: { prices: 2 },
        snapshotResponses: [failed],
    });
    assert.equal(result?.failed, 1);
    assert.equal(acks[0].status, 'FAILED');
});

test('maps the nested catalog contract', async () => {
    resetHarness();
    const writes = await lifecycle.buildConfigPushV2DomainWrites('catalog', {
        masters: { items: [{ id: 'p1' }], customers: [{ id: 'c1' }], suppliers: [], pos_users: [], pos_roles: [] },
        catalog: { product_groups: [{ id: 'g1' }], categories: [{ id: 'cat1' }] },
    });
    assert.deepEqual(writes.map((write) => write.collection), ['products', 'customers', 'suppliers', 'users', 'roles', 'categories', 'productGroups']);
});

test('maps inventory balances to canonical productStocks', async () => {
    resetHarness();
    const writes = await lifecycle.buildConfigPushV2DomainWrites('inventory', {
        cursor: 'inventory-1',
        balances: [{ item_id: 'p1', warehouse_id: 'w1', qty_on_hand: 8, qty_committed: 3 }],
    });
    const stock = (writes.find((write) => write.collection === 'productStocks')?.value as any[])[0];
    assert.deepEqual({ productId: stock.productId, warehouseId: stock.warehouseId, qtyAvailable: stock.qtyAvailable }, { productId: 'p1', warehouseId: 'w1', qtyAvailable: 5 });
});

test('maps fiscal documents and taxes without discarding config', async () => {
    resetHarness();
    const writes = await lifecycle.buildConfigPushV2DomainWrites('documents', {
        documents: { document_series: [{ id: 'series-1' }], fiscal_ranges: [], fiscal_allocations: [] },
        taxes: [{ id: 'tax-1', rate: 18 }],
        fiscal: {},
    });
    assert.ok(writes.some((write) => write.collection === 'documentSeries'));
    assert.ok(writes.some((write) => write.collection === 'taxes'));
    assert.ok(writes.some((write) => write.collection === 'config'));
});

test('maps promotions, purchase orders and transfers contracts', async () => {
    resetHarness();
    const promotions = await lifecycle.buildConfigPushV2DomainWrites('promotions', { promotions: [{ id: 'promo-1' }] });
    const orders = await lifecycle.buildConfigPushV2DomainWrites('purchase_orders', { purchase_orders: [{ id: 'po-1' }] });
    const transfers = await lifecycle.buildConfigPushV2DomainWrites('transfers', { transfers: [{ id: 'tr-1' }] });
    assert.equal(promotions[0].collection, 'promotions');
    assert.equal(orders[0].collection, 'purchaseOrders');
    assert.equal(transfers[0].collection, 'transfers');
});

test('CONFIG_PUSH_V2 incorpora nuevos rangos maestros sin retroceder un cursor consumido', async () => {
    resetHarness();
    const { dbAdapter } = await import('../services/db');
    const { mergeMasterNumberRange } = await import('../services/sync/masterNumberRangeContract');
    const originalGet = dbAdapter.getCollection;
    const originalUpsert = dbAdapter.upsertMasterNumberRanges;
    const ranges = new Map<string, any>();
    const row = {
        id: 'range-1', entity_type: 'CUSTOMER', prefix: 'CLI',
        start_number: 1000, end_number: 1099, next_number: 1000,
        last_issued_number: 999, padding: 6, status: 'ACTIVE',
        updated_at: '2026-09-02T15:00:00.000Z',
    };
    try {
        (dbAdapter as any).getCollection = async (collection: string) => clone(collections.get(collection) ?? []);
        dbAdapter.upsertMasterNumberRanges = async (incoming) => {
            incoming.forEach(range => ranges.set(range.id, mergeMasterNumberRange(ranges.get(range.id), range)));
        };
        const first = await runEvent({
            id: 'master-ranges-first', scopes: ['terminal_config'], versions: { terminal_config: 20 },
            domains: { terminal_config: { terminal: { terminal_id: terminalId, config: {} }, resolved: { master_number_ranges: [row] } } },
        });
        assert.equal(first.acks[0].status, 'APPLIED');
        assert.equal(ranges.get('range-1').terminalId, terminalId);
        ranges.set('range-1', { ...ranges.get('range-1'), nextNumber: 1005, lastIssuedNumber: 1004, progressPending: true });
        const second = await runEvent({
            id: 'master-ranges-next', scopes: ['terminal_config'], versions: { terminal_config: 21 },
            domains: { terminal_config: { terminal: { terminal_id: terminalId, config: {} }, resolved: { master_number_ranges: [
                row,
                { ...row, id: 'range-2', start_number: 1100, end_number: 1199, next_number: 1100, last_issued_number: 1099 },
            ] } } },
        });
        assert.equal(second.acks[0].status, 'APPLIED');
        assert.equal(ranges.get('range-1').nextNumber, 1005);
        assert.equal(ranges.get('range-2').nextNumber, 1100);
        assert.ok(dispatchedEvents.some(event => event.type === 'masterNumberRangesUpdated'));
    } finally {
        dbAdapter.getCollection = originalGet;
        dbAdapter.upsertMasterNumberRanges = originalUpsert;
    }
});

test('terminal preferences push persists UX, agenda and partial policies without changing B or order counter', async () => {
    const { config, localTerminalId } = resetHarness();
    const a = config.terminals[0].config;
    a.operational.orderNumbers = { enabled: true, nextNumber: 81, prefix: 'A', padding: 4 };
    a.operational.reservationPolicy = { validityDays: 14, printCopies: 3, requireAdvance: true, minimumAdvancePercent: 35 };
    config.terminals.push({ id: 'B', config: clone(a) });
    const b = clone(config.terminals.find(row => row.id === 'B'));
    collections.set('config', clone(config));
    const { result, acks } = await runEvent({
        id: 'terminal-options', scopes: ['terminal_config'], versions: { terminal_config: 40 },
        domains: { terminal_config: { terminal: { terminal_id: terminalId, config: {
            ux: { showProductImages: false, viewMode: 'RETAIL' }, startWithAgenda: true,
            operational: { orderNumbers: { enabled: false, nextNumber: 1 }, reservationPolicy: { requireAdvance: false }, deliveryAlerts: { isDeliveryTerminal: false, autoOpenUberEatsModal: true } },
            security: { requirePinForVoid: false, requireManagerForVoid: true },
        } } } },
    });
    assert.equal(result?.applied, 1);
    assert.equal(acks[0].status, 'APPLIED');
    const persisted = clone(collections.get('config')) as any;
    const terminal = persisted.terminals.find((row: any) => row.id === localTerminalId).config;
    assert.equal(terminal.ux.showProductImages, false);
    assert.equal(terminal.ux.viewMode, 'RETAIL');
    assert.equal(terminal.startWithAgenda, true);
    assert.deepEqual(terminal.operational.orderNumbers, { enabled: false, nextNumber: 81, prefix: 'A', padding: 4 });
    assert.equal(terminal.operational.reservationPolicy.minimumAdvancePercent, 35);
    assert.equal(terminal.operational.deliveryAlerts.autoOpenUberEatsModal, false);
    assert.equal(terminal.security.requirePinForVoid, false);
    assert.deepEqual(persisted.terminals.find((row: any) => row.id === 'B'), b);
});

test('silent preference persistence loss fails without advancing version or ACK APPLIED', async () => {
    resetHarness();
    (db as any).save = async (collection: string, value: unknown) => {
        const saved = clone(value) as any;
        if (collection === 'config') saved.terminals[0].config.ux.showProductImages = true;
        collections.set(collection, saved);
    };
    const { result, acks } = await runEvent({
        id: 'silent-preference-loss', scopes: ['terminal_config'], versions: { terminal_config: 41 },
        domains: { terminal_config: { terminal: { terminal_id: terminalId, config: { ux: { showProductImages: false } } } } },
    });
    assert.equal(result?.applied, 0);
    assert.equal(acks[0].status, 'FAILED');
    assert.deepEqual(lifecycle.getConfigPushV2Diagnostics().domainVersions, {});
});

test('snapshot for another terminal cannot change local preferences', async () => {
    const { config } = resetHarness();
    const { result, acks } = await runEvent({
        id: 'wrong-preference-terminal', scopes: ['terminal_config'], versions: { terminal_config: 42 },
        snapshotResponses: [Response.json({
            status: 'success', terminal_id: 'OTHER-TERMINAL', snapshot_id: 'snapshot-wrong-preference-terminal',
            version_hash: 'hash-wrong-preference-terminal', versions: { terminal_config: 42 }, scopes: ['terminal_config'],
            domains: { terminal_config: { terminal: { terminal_id: 'OTHER-TERMINAL', config: { ux: { showProductImages: false } } } } },
        })],
    });
    assert.equal(result?.applied, 0);
    assert.equal(acks[0].status, 'FAILED');
    assert.deepEqual(collections.get('config'), clone(config));
});

test('repeated preference hash does not reapply or roll back an advanced local order counter', async () => {
    const { config } = resetHarness();
    config.terminals[0].config.operational.orderNumbers = { enabled: false, nextNumber: 50, prefix: 'A', padding: 3 };
    collections.set('config', clone(config));
    const input = {
        id: 'repeat-preferences', scopes: ['terminal_config'], versions: { terminal_config: 43 },
        domains: { terminal_config: { terminal: { terminal_id: terminalId, config: {
            ux: { showProductImages: false }, operational: { orderNumbers: { enabled: true, nextNumber: 1 } },
        } } } },
    };
    const first = await runEvent(input);
    assert.equal(first.acks[0].status, 'APPLIED');
    const persisted = clone(collections.get('config')) as any;
    persisted.terminals[0].config.operational.orderNumbers.nextNumber = 52;
    collections.set('config', persisted);
    const second = await runEvent(input);
    assert.equal(second.acks[0].status, 'APPLIED');
    assert.equal(second.snapshotUrls.length, 0);
    assert.equal((collections.get('config') as any).terminals[0].config.operational.orderNumbers.nextNumber, 52);
});

test('CONFIG_PUSH_V2 rejected fiscal/catalog commit cannot acknowledge or activate versions', async () => {
    resetHarness();
    localStorage.setItem('clic_pos_config_push_v2_state', JSON.stringify({ versionHash: 'old', domainVersions: { catalog: 11, fiscal: 7 }, inFlight: null }));
    const before = clone([...collections]);
    const original = dbAdapter.saveDocumentsAtomically;
    let attempts = 0;
    (dbAdapter as any).saveDocumentsAtomically = async () => { attempts++; throw new Error('DISK_WRITE_FAILED'); };
    try {
        const { result, acks } = await runEvent({ id: 'rejected-commit', scopes: ['catalog', 'fiscal'], versions: { catalog: 12, fiscal: 8 }, domains: { catalog: { products: [{ id: 'product', name: 'Product' }] }, fiscal: { taxes: [] } } });
        assert.equal(attempts, 1);
        assert.equal(result?.applied, 0);
        assert.equal(result?.failed, 1);
        assert.equal(acks.some(ack => ack.status === 'APPLIED'), false);
        assert.deepEqual([...collections], before);
        assert.deepEqual(lifecycle.getConfigPushV2Diagnostics().domainVersions, { catalog: 11, fiscal: 7 });
        assert.equal(lifecycle.getConfigPushV2Diagnostics().versionHash, 'old');
    } finally { (dbAdapter as any).saveDocumentsAtomically = original; }
});

test('catalog-only snapshot retains operational balances by product ID before ACK', async () => {
    resetHarness();
    const balances = { central: 12, store: -2 };
    const stocks = [{ id: 'p_central', productId: 'p', warehouseId: 'central', qtyPhysical: 12 }];
    collections.set('productStocks', clone(stocks));
    collections.set('products', [
        { id: 'p', sku: 'shared', name: 'Old', stockBalances: balances, stock: 10, obsolete: true },
        { id: 'empty', stockBalances: { central: 0 }, stock: 0 },
        { id: 'removed', stock: 90 },
    ]);
    const items = [
        { id: 'empty', stockBalances: { central: 9 }, stock: 9 },
        { id: 'p', sku: 'shared', name: 'New', stockBalances: {}, activeInWarehouses: ['central'] },
        { id: 'new', sku: 'shared', stock: 3 },
    ];
    const expected = [
        { id: 'empty', stockBalances: { central: 0 }, stock: 0 },
        { ...items[1], stockBalances: balances, stock: 10 },
        items[2],
    ];
    const { acks } = await runEvent({
        id: 'catalog-rename', scopes: ['catalog'], versions: { catalog: 3 },
        domains: { catalog: { masters: { items } } },
        onAck: () => assert.deepEqual(collections.get('products'), expected),
    });
    assert.deepEqual(collections.get('products'), expected);
    assert.deepEqual(collections.get('productStocks'), stocks);
    assert.deepEqual(acks.map(ack => ack.status), ['APPLIED']);
});

test('inventory V2 crossing an ACK leaves the immutable snapshot pending and accepts its successor', async () => {
    const { commitInventoryAck } = await import('../utils/inventoryAckFence');
    resetHarness();
    const stock = (quantity: number) => [{ id: 'P_W', productId: 'P', warehouseId: 'W', quantity }];
    collections.set('productStocks', stock(11));
    const stale = { id: 'old', scopes: ['inventory'], versions: { inventory: 7 },
        domains: { inventory: { productStocks: stock(12) } } };
    const blocked = await runEvent({ ...stale, onSnapshot: () => { void commitInventoryAck(async () => {}); } });
    assert.equal(blocked.acks.length, 0);
    assert.deepEqual(collections.get('productStocks'), stock(11));
    assert.equal((await runEvent(stale)).snapshotUrls.length, 0);
    assert.equal(JSON.parse(localStorage.getItem('clic_pos_config_push_v2_state')!).domainVersions.inventory, undefined);
    const next = await runEvent({ ...stale, id: 'new', versions: { inventory: 8 },
        domains: { inventory: { productStocks: stock(9) } } });
    assert.equal(next.acks[0].status, 'APPLIED');
    assert.equal((collections.get('productStocks') as any[])[0].quantity, 9);
});

test('catalog-only ERP taxes reach the POS cart before ACK without replacing inventory', async () => {
    const { calculateLineFiscalValuesForTransaction, resolveEffectiveTaxIds } = await import('../utils/fiscalBreakdown');
    const { normalizeErpTaxDefinition } = await import('../utils/erpFiscalCatalogSync');
    const { config } = resetHarness();
    config.taxes = [normalizeErpTaxDefinition({ id: taxId, name: 'ITBIS', rate: 18 })];
    config.taxRate = 0;
    const terminal = { operational: { defaultTaxIds: [] } } as any;
    const stock = [{ id: 'P_W', quantity: 11, erpOpening: { quantity: 12, cost: 5 } }];
    collections.set('productStocks', clone(stock));
    collections.set('products', [{ id: 'P', stock: 11, stockBalances: { W: 11 } }]);
    const items = [
        { id: 'P', taxable: true, tax_ids: [taxId], price: 12, stock: 0 },
        { id: 'alias', tax_id: taxId },
        { id: 'metadata', metadata: { taxIds: [taxId, 'other', taxId] } },
        { id: 'empty', taxable: true, tax_ids: [] },
        { id: 'exempt', taxable: false, taxId },
        { id: 'legacy' },
    ];
    const readCart = () => (collections.get('products') as any[]).map(item => ({
        ...item, quantity: 1, appliedTaxIds: resolveEffectiveTaxIds(item.appliedTaxIds, terminal, item.taxable),
    }));
    let atAck: string[][] = [];
    const { acks } = await runEvent({
        id: 'tax-cart', scopes: ['catalog'], versions: { catalog: 15 },
        domains: { catalog: { masters: { items } } },
        onAck: () => { atAck = readCart().map(p => p.appliedTaxIds); },
    });
    assert.deepEqual(acks.map(ack => ack.status), ['APPLIED']);
    const [product] = readCart();
    const [line] = calculateLineFiscalValuesForTransaction([product], config, { isTaxIncluded: true, terminalConfig: terminal });
    assert.deepEqual([line.netAmount, line.taxAmount, line.totalAmount].map(n => n.toFixed(2)), ['10.17','1.83','12.00']);
    assert.deepEqual(atAck, [[taxId], [taxId], [taxId, 'other'], [], [], []]);
    assert.equal(product.stock, 11);
    assert.deepEqual(product.stockBalances, { W: 11 });
    assert.deepEqual(collections.get('productStocks'), stock);
});
