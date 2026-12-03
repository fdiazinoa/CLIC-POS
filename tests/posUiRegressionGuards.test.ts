import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scopedWarehousesForStore, alternativeWarehouseForLines } from '../utils/warehouseScope';
import { reauthorizationHintText } from '../services/sync/ReauthorizationHint';
import type { Warehouse } from '../types';

const source = (relative: string) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');
const pos = () => source('components/POSInterface.tsx');
const settings = () => source('components/Settings.tsx');

/**
 * These guard the UI decisions that a stale base or a bad merge already reverted once.
 * They are source contracts: they fail the suite before a build can ship the old layout.
 */

test('warehouse scope keeps only the terminal store and never drops legacy rows without storeId', () => {
  const rows = [
    { id: 'a', code: 'ALM_CENTRAL', storeId: 'store-1' },
    { id: 'b', code: '001', storeId: 'store-2' },
    { id: 'c', code: 'LEGACY' },
  ] as unknown as Warehouse[];
  assert.deepEqual(scopedWarehousesForStore(rows, 'store-1').map(row => row.id), ['a', 'c']);
  assert.deepEqual(scopedWarehousesForStore(rows, '').map(row => row.id), ['a', 'b', 'c']);
  // Unknown store: only the rows without a storeId survive; nothing is invented.
  assert.deepEqual(scopedWarehousesForStore(rows, 'store-9').map(row => row.id), ['c']);
});

test('the assign-client control lives in the ticket header, not as a full-width row', () => {
  const src = pos();
  assert.match(src, /title="Asignar cliente"/);
  assert.doesNotMatch(src, /w-full flex items-center justify-between px-3 py-2 bg-white border border-dashed/);
  assert.ok(src.indexOf('title="Asignar cliente"') < src.indexOf('TicketStatusControls className={`ml-auto'),
    'the client control must render before the header status controls');
  assert.match(src, /warehouses=\{operatingWarehouses\}/);
});

const desktopRow = () => {
  const src = pos();
  const start = src.indexOf('// DESKTOP CARD DESIGN');
  assert.ok(start > 0, 'desktop row markup not found');
  return src.slice(start, start + 12000);
};

test('ticket rows keep the unit price and drop the per-line tax legend', () => {
  const row = desktopRow();
  assert.match(row, /c\/u/);
  assert.doesNotMatch(row, /\{lineTaxSummary\}/);
});

test('KDS state is an icon marker, never a text chip', () => {
  const row = desktopRow();
  assert.match(row, /ChefHat size=\{12\}/);
  assert.doesNotMatch(row, /'KDS enviado'/);
});

test('checkout actions are icon-only with a green Cobrar', () => {
  const src = pos();
  assert.match(src, /aria-label=\{rightSidebarTab === 'ACTIONS' \? 'Ver ticket' : 'Opciones'\}/);
  assert.doesNotMatch(src, /<span className="truncate">\{rightSidebarTab === 'ACTIONS'/);
  assert.match(src, /bg-emerald-600 text-white hover:bg-emerald-500/);
  assert.match(src, /aria-hidden="true">\$<\/span>/);
});

test('the fiscal badge is a short chip inside the ticket header', () => {
  assert.match(pos(), /<FiscalStatusBadge compact short visible=/);
});

test('settings rows are grouped cards that open a modal grid', () => {
  const src = settings();
  assert.match(src, /setOpenSettingsGroup\(/);
  assert.match(src, /grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3/);
  for (const group of ['Inventario y Catálogo', 'Finanzas y Legal', 'Configuración Local', 'Equipo y Marketing', 'Sistema y Auditoría']) {
    assert.ok(src.includes(`label="${group}"`), `missing settings group ${group}`);
  }
});

test('a retained fiscal attempt that can never reconcile is released instead of blocking the box', () => {
  const src = pos();
  // The checkout flow must offer an escape hatch before failing the reconciliation guard.
  assert.match(src, /fiscalWorkflowV2Client\.cancelUnreconcilableAttempt\(/);
  assert.match(src, /FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED:\$\{outcome\.note\}/);
  assert.match(src, /const reusableTag=!fiscalAttemptReleased/);
  const client = source('services/fiscal/FiscalWorkflowV2Client.ts');
  assert.match(client, /async cancelUnreconcilableAttempt\(/);
  assert.match(client, /async pendingCheckoutInfo\(/);
  assert.match(client, /async diagnostics\(/);
  // A paid online attempt still keeps the ERP as the only authority on the document.
  assert.match(client, /async retireUnbornAttempt\(/);
  assert.match(client, /current\.phase==='EFFECT_POSSIBLE'\)return \{cancelled:false,note:`\$\{retired\.note\} El intento ya tiene un pago/);
  // Local-first: an offline permit (even with a possible payment) and a prepared online permit are
  // released here; only a paid online attempt keeps the ERP as the authority.
  assert.match(client, /current\.phase==='EFFECT_POSSIBLE'&&current\.permit\?\.leaseId&&native\.abandonPreparedWithoutEffects/);
  assert.match(client, /current\.phase==='PREPARED'&&native\.abandonPreparedWithoutEffects&&current\.permit\?\.permitId/);
  assert.match(source('services/db/FiscalWorkflowRetirementStore.ts'), /export async function closeUnbornRetirement\(/);
  // The escape hatch exists only for an ERP that cannot reconcile, with an audited supervisor.
  assert.match(source('components/FiscalDiagnostics.tsx'), /Liberar con autorización/);
  assert.match(source('components/FiscalDiagnostics.tsx'), /inputType: 'password'/);
  assert.match(source('services/db/FiscalWorkflowV2Store.ts'), /async releaseAttemptWithoutErp\(/);
  assert.match(source('services/db/FiscalWorkflowV2Store.ts'), /pos_fiscal_attempt_releases_v1/);
  const store = source('services/db/FiscalWorkflowV2Store.ts');
  assert.match(store, /async abandonPreparedWithoutEffects\(/);
  assert.match(store, /assertRetirementHasNoEffects\(sql/);
  // Boot reconciliation can no longer bail out when the terminal lost its local authority.
  const service = source('services/sync/TerminalReauthorizationService.ts');
  assert.doesNotMatch(service, /if \(!store \|\| !local\) return note;/);
  assert.match(service, /cancelUnreconcilableAttempt\(\{\}\)/);
});

test('fiscal diagnostics stay reachable from Settings', () => {
  const src = settings();
  assert.match(src, /'FISCAL_DIAGNOSTICS'/);
  assert.match(src, /label="Diagnóstico fiscal"/);
  assert.match(src, /<FiscalDiagnostics onClose=/);
  assert.match(source('components/FiscalDiagnostics.tsx'), /Cerrar intento pendiente/);
});

test('a restaurant account restores with its agreed prices and only adopts today authority', () => {
  const src = pos();
  assert.match(src, /v3Operational\.reanchor\(cart\)/);
  assert.doesNotMatch(src, /setSuccessToast\('Ticket actualizado al inventario de hoy/);
  assert.match(source('components/LargeMasterSyncV3OperationalPOS.tsx'), /planV3CartReanchor\(/);
  const planner = source('services/sync/LargeMasterSyncV3CartReanchor.ts');
  assert.match(planner, /output\.push\(\{ \.\.\.line, v3SaleAuthority: next \}\)/);
  assert.match(planner, /taxIncluded !== next\.taxIncluded/);
  // The raw code must never reach the cashier again.
  assert.match(source('utils/v3ErrorMessages.ts'), /SYNC_V3_CART_MIXED_VERSION/);
  assert.doesNotMatch(src, /setErrorToast\(`V3: /);
});

test('presentations have their own read-only diagnostics sweep', () => {
  assert.match(settings(), /label="Diagnóstico de presentaciones"/);
  assert.match(settings(), /'PRESENTATION_DIAGNOSTICS'/);
  const panel = source('components/PresentationDiagnostics.tsx');
  assert.match(panel, /runPresentationDiagnostics\(/);
  assert.match(panel, /no descarga presentaciones ni emite documentos/);
  const sweep = source('services/inventoryPresentations/diagnostics.ts');
  assert.match(sweep, /comparePresentationScope/);
  for (const stage of ['auth', 'scope', 'negotiate', 'context', 'cache', 'cart']) assert.match(sweep, new RegExp(`id: '${stage}'`));
});

test('the presentations panel can adopt the ERP default warehouse for the box', () => {
  const panel = source('components/PresentationDiagnostics.tsx');
  assert.match(panel, /Usar el almacén del ERP/);
  assert.match(panel, /defaultSalesWarehouseId: match\.id/);
  assert.match(panel, /onUpdateConfig\?\.\(nextConfig\)/);
  assert.match(settings(), /onUpdateConfig=\{props\.onUpdateConfig\}/);
});

test('a table saved on another warehouse re-anchors and its presentations adopt today master', () => {
  const src = pos();
  assert.match(src, /stamp\.warehouseId !== liveWarehouse/);
  assert.match(src, /reconcilePresentationLine\(/);
  assert.match(src, /el precio de la presentación cambió/);
  const reconcile = source('services/inventoryPresentations/reconcile.ts');
  assert.match(reconcile, /status: 'reconciled'/);
  assert.match(reconcile, /PRICE_CHANGED/);
  assert.match(source('utils/presentationErrorMessages.ts'), /INVENTORY_PRESENTATION_SOURCE_REQUIRED_NOT_YET_SUPPORTED/);
});

test('an account restored after a master refresh is still settleable offline', () => {
  const source_ = source('services/fiscal/OfflineTableFiscalCheckout.ts');
  assert.match(source_, /export const tableAccountLineFingerprint/);
  assert.match(source_, /tableAccountLineFingerprint\(originals\[0\]\)!==tableAccountLineFingerprint\(line\)/);
  assert.doesNotMatch(source_, /v3RetainedLineFingerprint\(originals\[0\]\)/);
  assert.match(source_, /OFFLINE_FISCAL_TABLE_SOURCE_CHANGED/);
});

test('a transient failure never locks the cashier out of the next attempt', () => {
  const src = pos();
  // A timed-out commit is reconciled against the durable record before failing.
  assert.match(src, /TIMEOUT_CREATE_TRANSACTION/);
  assert.match(src, /La venta no se registró a tiempo\. Se liberó el intento anterior/);
  assert.match(src, /const restate = async \(\) => \{/);
  // A card the terminal already approved is reused instead of charged twice.
  const modal = source('components/PaymentModal.tsx');
  assert.match(modal, /if \(intent && isChargedCardIntentStatus\(intent\.status\)\) \{/);
  assert.match(modal, /gatewayReference: reference/);
  assert.doesNotMatch(modal, /&& intent\?\.status === 'AUTHORIZED'\) throw new Error\('PAYMENT_INTENT_RECONCILIATION_REQUIRED'\)/);
});

test('un intento sin cobros no se marca en rojo', () => {
  const panel = source('components/FiscalDiagnostics.tsx');
  // «sin pagos»/«SIN INTENTO» no es un problema: la fila de cobros del intento no debe alarmar sin cobros.
  assert.match(panel, /\{ label: 'Cobros ligados al intento', value: snapshot\.payments/);
  assert.match(panel, /ok: \/\^\(sin pagos\|sin intento\)\$\/i\.test\(snapshot\.payments/);
  // Los intents del proveedor conservan su propia fila: DECLINED no es dinero y no se pinta en rojo.
  assert.match(panel, /\{ label: 'Payment intents', value: snapshot\.paymentIntents/);
  assert.match(panel, /ok: \/sin intento\|DECLINED\/i\.test\(snapshot\.paymentIntents/);
});

test('el cierre de un intento con cobros pide autorización de supervisor al ERP', () => {
  const panel = source('components/FiscalDiagnostics.tsx');
  // Un intento con cobros ligados no se cierra sin PIN: el ERP exige operador autorizado.
  assert.match(panel, /const hasPayments = !\/\^sin pagos\$\/i\.test\(snapshot\?\.payments \|\| 'sin pagos'\)/);
  // Y los intents del proveedor también cuentan: un intento no DECLINED impide liberar sin PIN.
  assert.match(panel, /!\/sin intentos de pago\/i\.test\(snapshot\?\.paymentIntents \|\| 'sin intentos de pago'\)/);
  // La liberación de emergencia se ofrece salvo que el ERP apunte a un documento emitido.
  assert.match(panel, /const documented = \/COMPROBANTE\|DOCUMENT\|EFFECT\|ISSUED\|BORN\|EMITIDO\/i\.test\(outcome\.note\)/);
  assert.match(panel, /setReleaseOffered\(!outcome\.cancelled && !documented\)/);
  assert.match(panel, /const operator = hasPayments \? await requestSupervisor\(\) : null;/);
  assert.match(panel, /cancelUnreconcilableAttempt\(operator \? \{ operator \} : \{\}\)/);
  assert.match(panel, /hasTicketRolePermission\(user, roles, 'POS_CHECKOUT'\)/);
  // El break-glass reutiliza el mismo PIN y distingue PIN inválido de permiso faltante.
  assert.match(panel, /El PIN corresponde a \$\{known\.name\}, que no tiene permiso de cobro/);
});

test('a modifier tap beyond max_select explains the limit instead of doing nothing', () => {
  const modal = source('components/ModifierModal.tsx');
  // The V3 contract caps a group at max_select distinct option ids: repeated options are impossible.
  assert.match(modal, /setSelectionCapNotice\(modifierSelectionCapNotice\(group\)\)/);
  assert.match(modal, /const capNoticeMessage = selectionCapNotice/);
  assert.match(modal, /role="status"[^\n]*capNoticeMessage/);
});

test('an unanswered card is never charged twice: the cashier confirms it with the voucher', () => {
  const modal = source('components/PaymentModal.tsx');
  // The ambiguous intent states stop the sale before a second provider call.
  assert.match(modal, /isUnknownCardOutcomeStatus\(intent\.status\)/);
  assert.match(modal, /throw new CardOutcomeUnknownError\(outcome\)/);
  // One line plus the two supervised exits; no reconciliation jargon on screen.
  assert.match(modal, /cardOutcomeNoticeLine\(currencySymbol, cardOutcome\.amountBase, cardOutcome\.providerLabel\)/);
  assert.match(modal, /Confirmar con el voucher/);
  assert.match(modal, /No apareció en el voucher/);
  assert.match(modal, /requestSupervisor\('CARD_VOUCHER'\)/);
  assert.match(modal, /requestSupervisor\('CARD_RETRY'\)/);
  // Confirming adopts the printed voucher and resumes the same sale.
  assert.match(modal, /paymentIntentService\.markAuthorized\(outcome\.intentId/);
  assert.match(modal, /buildVoucherConfirmedEntry\(outcome\.payment/);
  // Stating that nothing was charged releases the intent so the retry is a fresh charge.
  assert.match(modal, /paymentIntentService\.markFailed\(outcome\.intentId, \{\s*declined: true,\s*error: 'VOUCHER_NOT_CHARGED'/);
  // The raw gateway string never replaces the exception block.
  assert.match(modal, /if \(isCardOutcomeUnknownError\(error\)\)/);
  const intents = source('services/payments/PaymentIntentService.ts');
  // The persisted status always comes back, and only CREATED/DECLINED may authorize again.
  assert.match(intents, /status: row\.status/);
  assert.match(intents, /WHERE intent_id=\? AND status IN \('CREATED','DECLINED'\)/);
});

test('a native attempt bound to another cart is released instead of blocking the payment', () => {
  const src = pos();
  assert.match(src, /pendingAttempt\.cartIdentity !== currentFiscalCheckoutCartIdentity/);
  assert.match(src, /FISCAL_WORKFLOW_CHECKOUT_RECONCILIATION_REQUIRED:\$\{released\?\.note/);
  // The re-anchor also looks at the native store, not only the in-memory reference.
  assert.match(src, /const pending = await fiscalWorkflowV2Client\.pendingCheckoutInfo\(\)/);
});

test('a stale descriptive copy of an article never blocks the sale', () => {
  const source_ = source('services/sync/LargeMasterSyncV3LineSource.ts');
  assert.match(source_, /SYNC_V3_ARTICLE_SOURCE_CHANGED:identity/);
  assert.match(source_, /SYNC_V3_ARTICLE_SOURCE_CHANGED:tariff/);
  assert.doesNotMatch(source_, /JSON\.stringify\(line\.appliedTaxIds\) !== JSON\.stringify\(product\.appliedTaxIds\)/);
  assert.match(source('utils/v3ErrorMessages.ts'), /SYNC_V3_ARTICLE_SOURCE_CHANGED/);
});

test('a warehouse conflict names where the ticket articles actually live', () => {
  const lines = [{ id: 'a', name: 'Pechuga', activeInWarehouses: ['ALM_CENTRAL'] }];
  const warehouses = [{ id: 'ALM_CENTRAL', name: 'Almacén Central' }, { id: 'A01', name: 'Almacén A01' }];
  const alternative = alternativeWarehouseForLines(lines, warehouses, 'A01');
  assert.deepEqual(alternative, { warehouseId: 'ALM_CENTRAL', name: 'Almacén Central', lineName: 'Pechuga' });
  assert.equal(alternativeWarehouseForLines([{ id: 'b', activeInWarehouses: ['A01'] }], warehouses, 'A01'), null);
  assert.equal(alternativeWarehouseForLines(lines, warehouses, ''), null);
  assert.match(pos(), /alternativeWarehouseForLines\(processedCart as any, warehouses, defaultSalesWarehouseId\)/);
});

test('the box follows the ERP sale warehouse instead of waiting for a manual step', () => {
  const src = pos();
  assert.match(src, /readErpSalesWarehouse\(\)/);
  assert.match(src, /pickAuthorizedWarehouse\(rows, erp\)/);
  assert.doesNotMatch(src, /setSuccessToast\(`Almacén de venta actualizado desde el ERP/);
  assert.doesNotMatch(src, /if \(!v3Operational \|\| cart\.length > 0\) return;/);
});

test('a manual payment keeps its identity when the checkout is retried', () => {
  const modal = source('components/PaymentModal.tsx');
  assert.match(modal, /paymentIdNamespace\?: string/);
  assert.match(modal, /id: \(paymentOperationId \|\| paymentIdNamespace\) \? `\$\{paymentOperationId \|\| paymentIdNamespace\}:payment:\$\{payments\.length\}`/);
  const src = pos();
  assert.match(src, /paymentAttemptRef=useRef<\{cartKey:string;id:string\}\|null>/);
  assert.match(src, /paymentIdNamespace=\{\(\(\):string=>\{const cartKey=currentFiscalCheckoutCartIdentity\(\)/);
  // The retained-operation semantics stay tied to the reservation claim only.
  assert.match(src, /paymentOperationId=\{activeV3Reservation\?\.claimId\}/);
});

test('the checkout resolves blockers before the cashier pays', () => {
  const src = pos();
  assert.match(src, /stableCheckoutAttemptId\(cartKey,\(\)=>createUuid\(\)\)/);
  assert.match(src, /if \(!showPaymentModal \|\| !v3Operational\) return;/);
  assert.match(src, /setShowPaymentModal\(false\);\s*\n\s*setErrorToast\(released\.note\)/);
});

test('automatic reconciliation is silent for the cashier', () => {
  const src = pos();
  assert.doesNotMatch(src, /setSuccessToast\(`Almacén de venta actualizado desde el ERP/);
  assert.doesNotMatch(src, /setSuccessToast\('Ticket actualizado al inventario de hoy/);
  assert.match(src, /recordCheckoutTrace\('WAREHOUSE_ALIGNED'/);
  // Only exceptions and money changes may speak.
  assert.match(src, /setErrorToast\(released\.note\)/);
});

test('every preparation step releases a stale attempt through one helper', () => {
  const src = pos();
  assert.match(src, /const releaseStaleFiscalAttempt = async \(options: \{ identity\?: string \} = \{\}\)/);
  // The modal preflight and the re-anchor both delegate to it.
  const releaseCalls = src.match(/await releaseStaleFiscalAttempt\(/g) || [];
  assert.ok(releaseCalls.length >= 2, 'both preparation steps must use the shared helper');
  assert.doesNotMatch(src, /const outcome = await fiscalWorkflowV2Client\.cancelUnreconcilableAttempt\(\{\}\)\.catch/);
});

test('the account only speaks when the preparation could not finish', () => {
  const src = pos();
  assert.match(src, /Revisar antes de cobrar/);
  assert.match(src, /const \[accountHold, setAccountHold\] = useState<\{ note: string \} \| null>\(null\)/);
  assert.match(src, /setAccountHold\(\{ note: released\.note \}\)/);
  // A resolved account clears the warning and keeps the ticket silent.
  assert.match(src, /setAccountHold\(null\);/);
  assert.doesNotMatch(src, /Lista para cobrar/);
});

test('a changed amount is stated in one line before issuing', () => {
  const src = pos();
  assert.match(src, /El total de la cuenta cambió con la configuración de hoy/);
  assert.match(src, /amountChangeNotice=\{amountChangeNotice\}/);
  const modal = source('components/PaymentModal.tsx');
  assert.match(modal, /amountChangeNotice\?: string \| null/);
  assert.match(modal, /\{amountChangeNotice&&<p role="status"/);
});

test('the supervised release distinguishes a wrong PIN from a missing permission', () => {
  const panel = source('components/FiscalDiagnostics.tsx');
  assert.match(panel, /PIN incorrecto\./);
  assert.match(panel, /no tiene permiso de cobro para autorizar el cierre/);
});

test('the silent flow leaves a real, clearable trace', () => {
  const src = pos();
  assert.match(src, /recordCheckoutTrace\('WAREHOUSE_ALIGNED'/);
  assert.match(src, /recordCheckoutTrace\('CART_REANCHORED'/);
  assert.match(src, /recordCheckoutTrace\('ATTEMPT_RELEASED'/);
  assert.match(src, /recordCheckoutTrace\('AMOUNT_CHANGED'/);
  // Nothing of this is shown to the cashier.
  assert.doesNotMatch(src, /setSuccessToast\(`Almacén de venta actualizado/);
  assert.match(source('services/sync/BootReconciliation.ts'), /recordCheckoutTrace\('BOOT_RECONCILED'/);
});

test('el runbook de cierre fiscal describe las mismas salidas que la caja', async () => {
  const { readFileSync } = await import('node:fs');
  const runbook = readFileSync(new URL('../docs/FISCAL_INTENT_CLOSURE_RUNBOOK.md', import.meta.url), 'utf8');
  const panel = source('components/FiscalDiagnostics.tsx');
  // Las etiquetas del diagnóstico que el runbook manda mirar existen en el panel.
  for (const label of ['Cobros ligados al intento', 'Payment intents', 'Comprobantes locales', 'Motivo de la reserva', 'Retiro fiscal en el ERP', 'Intento fiscal guardado']) {
    assert.ok(panel.includes(label), label);
    assert.ok(runbook.includes(label), label);
  }
  // Y las dos salidas supervisadas están nombradas con el mismo criterio.
  assert.match(runbook, /No apareció en el voucher/);
  assert.match(runbook, /Confirmar con el voucher/);
  assert.match(runbook, /POS_FISCAL_WORKFLOW_V2_ENABLED/);
});

test('un segundo cobro en vuelo lo dice en vez de mandar a buscar un motivo inexistente', () => {
  const src = pos();
  assert.match(src, /throw new Error\('PAYMENT_FINALIZATION_IN_FLIGHT'\);/);
  const modal = source('components/PaymentModal.tsx');
  assert.match(modal, /const inFlight = \/PAYMENT_FINALIZATION_IN_FLIGHT\/\.test\(message\);/);
  assert.match(modal, /El cobro anterior todavía se está procesando\. Espera unos segundos/);
});

test('un cobro que no responde no deja la caja sin poder facturar', () => {
  const src = pos();
  // El flag de finalización en curso se libera solo cuando el intento envejece.
  assert.match(src, /const PAYMENT_FINALIZATION_STALE_MS = 45_000;/);
  assert.match(src, /const stale = !startedAt \|\| Date\.now\(\) - startedAt >= PAYMENT_FINALIZATION_STALE_MS;/);
  assert.match(src, /El intento de cobro anterior quedó sin respuesta; se libera para reintentar/);
  assert.match(src, /paymentFinalizationStartedAtRef\.current = Date\.now\(\);/);
  // Cerrar la pantalla de cobro también abandona el intento en curso.
  assert.match(src, /paymentFinalizationInFlightRef\.current = false;\s*\n\s*paymentFinalizationStartedAtRef\.current = 0;\s*\n\s*setReceiptOnlyInitialTransaction/);
  // Y el intento que sí termina limpia ambos.
  assert.match(src, /paymentFinalizationInFlightRef\.current = false;\s*\n\s*paymentFinalizationStartedAtRef\.current = 0;\s*\n\s*\}\s*\n\s*\};/);
});

test('el cobro no compite con la sincronización de fondo por la base', () => {
  const adapter = source('services/db/adapters/CapacitorSQLiteAdapter.ts');
  // Una escritura bloqueada falla y se reintenta; nunca espera para siempre.
  assert.match(adapter, /PRAGMA busy_timeout = 5000;/);
  // PRAGMA devuelve fila: debe ir por query(), no por execute() (que rompe la inicialización).
  assert.doesNotMatch(adapter, /execute\('PRAGMA busy_timeout/);
  assert.ok((adapter.match(/PRAGMA busy_timeout = 5000;/g) || []).length >= 2, 'al abrir y al inicializar el esquema');
  // El rollback no puede quedarse callado: dos intentos y aviso si falla.
  assert.match(adapter, /private async rollbackTransaction\(/);
  assert.match(adapter, /for \(let attempt = 0; attempt < 2; attempt \+= 1\)/);
  assert.match(adapter, /ROLLBACK failed; the connection may still be inside a transaction/);
  assert.doesNotMatch(adapter, /execute\('ROLLBACK;',\s*false\)\.catch\(\(\)\s*=>\s*undefined\)/);
  // La sonda del maestro no escribe mientras hay un cobro o una impresión en curso.
  const candidate = source('services/sync/LargeMasterSyncV3Candidate.ts');
  assert.match(candidate, /if \(isLargeMasterSyncV3OperationalWindowHeld\(\)\) return false;/);
});

test('el catálogo operativo no se reconstruye en cada validación del carrito', () => {
  const catalog = source('services/sync/LargeMasterSyncV3OperationalCatalog.ts');
  // La caché va por instancia de runtime: dos runtimes con la misma versión nunca comparten.
  assert.match(catalog, /const catalogOpenCache = new WeakMap<object, Map<string, Promise<LargeMasterSyncV3OperationalCatalog>>>/);
  assert.match(catalog, /const perRuntime = catalogOpenCache\.get\(ready\.runtime\)/);
  assert.match(catalog, /key = JSON\.stringify\(\[ready\.inventoryVersion, ready\.inventoryCursor, tariffId, warehouseId\.trim\(\)\]\)/);
  // Y se acota para no crecer sin control.
  assert.match(catalog, /while \(perRuntime\.size > 4\)/);
});

test('la pantalla de cobro abre antes de las validaciones fiscales pesadas', () => {
  const src = pos();
  // La confirmación fiscal corre en segundo plano y el cobro no espera por ella.
  assert.match(src, /const fiscalConfirmation = \(async \(\) => \{/);
  assert.match(src, /void fiscalConfirmation\.catch\(async \(error:any\) => \{/);
  // El finalizar vuelve a validar la autoridad antes de emitir.
  assert.match(src, /const assertCheckoutFiscalAuthority = async \(\) => \{/);
  assert.match(src, /await assertCheckoutFiscalAuthority\(\);/);
  // Un artículo con presentación sí espera la preparación antes de abrir.
  assert.match(src, /if \(processedCart\.some\(line => line\.articleFormat\)\) await fiscalConfirmation;/);
});

test('el retiro fiscal en el ERP tiene un plazo propio, más largo que un comando normal', () => {
  const client = source('services/fiscal/FiscalWorkflowV2Client.ts');
  assert.match(client, /const RETIREMENT_TIMEOUT_MS = 30_000;/);
  assert.match(client, /const request=async\(path:string,body\?:Record<string,any>,signal\?:AbortSignal,timeoutMs=8000\)/);
  // Todas las llamadas de retiro usan el plazo largo (2 sitios), sin excepción.
  assert.equal((client.match(/RETIREMENT_TIMEOUT_MS\)/g) || []).length, 2);
});

test('an unmigrated V3 baseline explains itself instead of leaking its code', () => {
  const messages = source('utils/v3ErrorMessages.ts');
  // El cajero no puede hacer nada con el código crudo: los cuatro rechazos del baseline
  // tienen que llegar traducidos, tanto en la nota de crédito como en el cobro.
  assert.match(messages, /SYNC_V3_BASELINE_MIGRATION_REQUIRED:\s*\n\s*'/);
  assert.match(messages, /SYNC_V3_INVENTORY_COVERAGE_REQUIRED:\s*\n\s*'/);
  assert.match(messages, /SYNC_V3_CATALOG_SEMANTICS_CHANGED:\s*\n\s*'/);
  assert.match(messages, /SYNC_V3_STOCK_AUTHORITY_INVALID:\s*\n\s*'/);
  assert.match(source('components/RefundModal.tsx'), /setSubmitError\(describeV3Error\(error\)\)/);
  assert.doesNotMatch(source('components/RefundModal.tsx'), /setSubmitError\(error instanceof Error \? error\.message/);
  assert.match(source('components/TicketHistory.tsx'), /catch\(error\) \{ alert\(describeV3Error\(error\)\); return; \}/);
  assert.match(source('App.tsx'), /Error procesando devolución: \$\{refundDetail\}/);
  assert.doesNotMatch(source('App.tsx'), /Error procesando devolución: \$\{refundError\?\.message/);
});

test('describeV3Error maps the known codes and never hides an unknown one', async () => {
  const { describeV3Error } = await import('../utils/v3ErrorMessages');
  assert.match(describeV3Error(new Error('SYNC_V3_BASELINE_MIGRATION_REQUIRED')), /inventario/);
  assert.equal(describeV3Error(new Error('SYNC_V3_SOMETHING_NEW')), 'SYNC_V3_SOMETHING_NEW');
  assert.match(describeV3Error(new Error('SYNC_V3_STOCK_INSUFFICIENT: detalle del ERP')), /^No hay existencia suficiente/);
  assert.equal(describeV3Error(undefined), 'No se pudo completar la operación.');
});

test('every rejection the refund surface can actually raise is translated', async () => {
  const { describeV3Error } = await import('../utils/v3ErrorMessages');
  // Los códigos que de verdad aparecen en handleProcessRefund -> persistStandaloneRefundTransaction.
  for (const code of ['SYNC_V3_RUNTIME_VERSION_CHANGED', 'SYNC_V3_REFUND_ORIGINAL_CHANGED',
    'SYNC_V3_REFUND_ORIGINAL_NOT_REFUNDABLE', 'SYNC_V3_FROZEN_FISCAL_SOURCE_CHANGED',
    'SYNC_V3_DUPLICATE_TRANSACTION_MISMATCH', 'SYNC_V3_CONFIG_REQUIRED', 'SYNC_V3_CART_MIXED_VERSION']) {
    assert.notEqual(describeV3Error(new Error(code)), code, `${code} debe tener mensaje humano`);
  }
  // El texto no puede prometer que la NC también está bloqueada: se emite con la foto del ticket.
  assert.doesNotMatch(describeV3Error(new Error('SYNC_V3_BASELINE_MIGRATION_REQUIRED')),
    /ni emitir notas de crédito/i);
  // Y no debe mandar a una acción que no existe.
  assert.doesNotMatch(describeV3Error(new Error('SYNC_V3_STOCK_AUTHORITY_INVALID')), /diagnóstico/i);
});

test('refund errors never assert issuance outcome or instruct replacing the original snapshot', async () => {
  const { describeV3Error } = await import('../utils/v3ErrorMessages');
  assert.doesNotMatch(describeV3Error(new Error('SYNC_V3_FROZEN_FISCAL_SOURCE_CHANGED')), /No se emitió ningún documento/i);
  assert.doesNotMatch(describeV3Error(new Error('SYNC_V3_DUPLICATE_TRANSACTION_MISMATCH')), /Ya existe una nota de crédito/i);
  assert.doesNotMatch(describeV3Error(new Error('SYNC_V3_RETAINED_OWNER_REQUIRED')), /inventario de hoy/i);
  assert.doesNotMatch(describeV3Error(new Error('SYNC_V3_BASELINE_MIGRATION_REQUIRED')), /sí se pueden emitir/i);
});

test('la reautorización diferida conserva el motivo accionable en la tarjeta y no muestra "Tokens vigentes"', () => {
  const deferred = {
    ok: false,
    deferred: true,
    pendingPushEvents: 3,
    message: 'No se reautorizó: 3 evento(s) de ventas offline siguen pendientes de empujar al ERP. Se prioriza el outbox y NO se rota la autoridad fiscal para no revocar la reserva que respalda esas ventas; reintenta en cuanto el outbox drene.',
  } as const;
  const deferredHint = reauthorizationHintText(deferred, { required: false, reason: '' });
  assert.equal(deferredHint, deferred.message, 'a deferred run keeps its actionable message');
  assert.match(deferredHint, /NO se rota la autoridad fiscal/);
  assert.doesNotMatch(deferredHint, /Tokens vigentes/);
  // Even with a still-required pairing state, the deferred reason must win over the generic hint.
  assert.equal(reauthorizationHintText(deferred, { required: true, reason: 'Token vencido' }), deferred.message);
  // A successful reauthorization keeps the previous hint contract.
  assert.equal(reauthorizationHintText({ ok: true, message: 'Terminal reautorizada.' }, { required: true, reason: 'Token vencido' }), 'Requerido: Token vencido');
  assert.equal(reauthorizationHintText({ ok: true, message: 'Terminal reautorizada.' }, { required: false, reason: '' }), 'Tokens vigentes · renovar solo si el cobro fiscal falla');
  // The settings handler cannot overwrite the non-ok message in the same tick.
  const settings = source('components/Settings.tsx');
  const start = settings.indexOf('const handleReauthorize = async');
  const end = settings.indexOf('const renderContent =', start);
  assert.ok(start > 0 && end > start, 'reauthorization handler found');
  const handler = settings.slice(start, end);
  assert.match(handler, /setReauthorizationHint\(reauthorizationHintText\(result, needsTerminalReauthorization\(\)\)\)/);
  assert.doesNotMatch(handler, /Tokens vigentes · renovar solo si el cobro fiscal falla/);
  assert.equal((handler.match(/setReauthorizationHint\(/g) || []).length, 1, 'the hint is set exactly once per attempt');
});

test('a fresh Ingenico failure exits to sales after recording and unwinding the attempt', () => {
  const modal = source('components/PaymentModal.tsx');
  const sales = source('components/POSInterface.tsx');
  assert.match(modal, /await paymentIntentService\.markFailed[\s\S]*throw new IngenicoReturnToSales/);
  assert.match(modal, /await releasePaymentFence\?\.\(\)[\s\S]*onIngenicoFailure\(error\.message\)/);
  assert.match(sales, /onIngenicoFailure=\{message => \{[\s\S]*?setShowPaymentModal\(false\);\s*setErrorToast\(message\);/);
});

test('una conciliación de Ingenico devuelve a Ventas con el mismo ticket, incluso tras recuperar el intento', () => {
  const sales = pos();
  const preserveTicket = (handler: string) => {
    assert.doesNotMatch(handler, /(?:onUpdateCart|onSelectCustomer|resetCompletedSaleDiscount|setGlobalDiscount|setRedeemedCoupon|setCouponCode)\(/);
  };
  const detach = sales.match(/const (?:closeParkedIngenicoCart|detachParkedIngenicoCheckout) = ([\s\S]*?)\n\s*const \w+Ref = useRef\(/)?.[1];
  assert.ok(detach, 'ruta común que desvincula el intento sin modificar el ticket');
  assert.match(detach, /fiscalCheckoutRef\.current = null/);
  preserveTicket(detach);

  const park = sales.match(/parkIngenicoPaymentForReview: async \(paymentId: string\) => \{([\s\S]*?)\n\s*\},\n\s*releaseDeclinedAzulPayment:/)?.[1];
  assert.ok(park, 'ruta que aparta un pago incierto desde el cobro');
  assert.match(park, /await fiscalWorkflowV2Client\.parkIngenicoPaymentForReview\(checkout, paymentId\)/);
  assert.match(park, /if \(!parked\) return false/);
  assert.match(park, /detachParkedIngenicoCheckoutRef\.current\(parked\)/);
  assert.match(park, /setParkedIngenicoCarts\(/);
  preserveTicket(park);

  const recovery = sales.match(/const recoverIngenicoReviewOnEntry = ([\s\S]*?)\n\s*const onFiscalAttemptClosed =/)?.[1];
  assert.ok(recovery, 'ruta que vuelve a cargar los intentos durables');
  assert.match(recovery, /await fiscalWorkflowV2Client\.parkIngenicoPaymentForReview\(\)/);
  assert.match(recovery, /detachParkedIngenicoCheckoutRef\.current\(parked\)/);
  assert.match(recovery, /await fiscalWorkflowV2Client\.parkedIngenicoPayments\(\)/);
  preserveTicket(recovery);

  const failure = sales.match(/onIngenicoFailure=\{message => \{([\s\S]*?)\}\} onClose=/)?.[1];
  assert.ok(failure, 'ruta que cierra el modal y devuelve al ticket');
  assert.match(failure, /setShowPaymentModal\(false\)/);
  preserveTicket(failure);
  assert.match(source('components/PaymentModal.tsx'), /El ticket sigue abierto en Ventas\./);
});

test('un ticket con una línea retenida permite un pago manual sin volver a enviar el pago a Ingenico', () => {
  const sales = pos();
  const admissionStart = sales.indexOf('const proceedToCheckout =');
  const firstModal = sales.indexOf('setShowPaymentModal(true)', admissionStart);
  assert.ok(admissionStart >= 0 && firstModal > admissionStart);
  const beforeModal = sales.slice(admissionStart, firstModal);
  assert.match(beforeModal, /await fiscalWorkflowV2Client\.parkedIngenicoPayments\(\)/);
  assert.doesNotMatch(beforeModal, /if\s*\(pending\.some\(hold => parkedIngenicoMatchesCart\(hold\.cartIdentity, cart\)\)\)\s*\{[\s\S]*?return;/);
  assert.match(sales, /ingenicoAlternativePayment=\{Boolean\(parkedIngenicoCarts\?\.some\(hold => parkedIngenicoMatchesCart\(hold\.cartIdentity, cart\)\)\)\}/);
  // Los cambios de cantidad o cliente no convierten el ticket retenido en una venta distinta.
  assert.match(sales, /return currentCart\.some\(line => lineIds\.has\(line\.cartId\)\)/);
  assert.match(sales, /matchingIngenicoHold\.cartIdentity !== alternativeCartIdentity/);
  assert.match(sales, /alternativePayments = localTenderSnapshot\(validated\)/);
  assert.match(sales, /await fiscalWorkflowV2Client\.parkedIngenicoPayments\?\.\(\)/);
  assert.match(sales, /reserveIngenicoAlternativeCheckout\(alternativeHoldId, alternativeCartIdentity, attemptOperationId, alternativePayments\)/);
  const modal = source('components/PaymentModal.tsx');
  assert.match(modal, /if \(!ingenicoAlternativePayment\) return methods;[\s\S]*?method\.definition\?\.integrationMode !== 'INTEGRATED'/);
  const durable = source('services/db/ParkedIngenicoPaymentStore.ts');
  assert.match(durable, /RECONCILIATION_REQUIRED/);
  assert.match(durable, /pos_ingenico_review_checkout_insert_v2[\s\S]*?matchesHeldCart/);
});
