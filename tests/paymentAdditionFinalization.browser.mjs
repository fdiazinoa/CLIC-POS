/** React DOM regression. Run with PLAYWRIGHT_MODULE and CHROMIUM_EXECUTABLE if needed. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const bundle = await build({
   stdin: {
      contents: `
         import React from 'react';
         import { createRoot } from 'react-dom/client';
         import PaymentModal from './components/PaymentModal';

         const root = createRoot(document.getElementById('root'));
         const authority = [];
         let instance = 0;
         let open = true;
         let customerId = 'customer-a';
         let quantity = 1;
         const fixture = window.fixture = {
            confirmCalls: [], fenceCalls: [],
            reset() {
               open = true;
               customerId = 'customer-a';
               quantity = 1;
               this.confirmCalls = [];
               this.fenceCalls = [];
               instance += 1;
               render();
            },
            get waiting() { return authority.length; },
            approve() { authority.shift().resolve(); },
            reject() { authority.shift().reject(new Error('La validación fiscal de prueba fue rechazada.')); },
            changeCustomer() { customerId = 'customer-b'; render(); },
            changeCart() { quantity = 2; render(); },
            close() { open = false; render(); },
         };
         const validatePaymentAuthority = () => new Promise((resolve, reject) => authority.push({ resolve, reject }));
         const beforePaymentEffects = async (ids, methods, tip, validateTenders) => {
            fixture.fenceCalls.push({ ids, methods });
            return await validateTenders() ? () => undefined : null;
         };
         const onConfirm = async (payments) => {
            fixture.confirmCalls.push(payments.map(({ id, method, amount }) => ({ id, method, amount })));
            return null;
         };
         function render() {
            root.render(open ? <PaymentModal key={instance} total={500} currencySymbol="$"
               items={[{id:'article', cartId:'line', price:500, quantity}]}
               customer={{id:customerId, name:'Cliente de prueba'}} users={[]} isMaster themeColor="blue"
               paymentIdNamespace="browser-sale" onClose={() => fixture.close()}
               validatePaymentAuthority={validatePaymentAuthority} beforePaymentEffects={beforePaymentEffects}
               onConfirm={onConfirm} /> : null);
         }
         fixture.reset();
      `,
      loader: 'tsx',
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
   },
   bundle: true,
   write: false,
   platform: 'browser',
   format: 'iife',
   loader: { '.css': 'empty' },
   define: { __POS_DIAGNOSTIC_BUILD__: 'false', __POS_WEBVIEW_PROFILE_BUILD__: 'false', 'import.meta.env': '{}' },
});

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
   const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
   page.setDefaultTimeout(5000);
   const errors = [];
   page.on('pageerror', error => errors.push(error.message));
   await page.route('**/*', route => route.request().url() === 'http://payment-fixture.invalid/'
      ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
   await page.goto('http://payment-fixture.invalid/');
   await page.addScriptTag({ content: bundle.outputFiles[0].text });

   const add = page.getByRole('button', { name: 'Agregar', exact: true });
   const finalize = page.getByRole('button', { name: /^Finalizar venta$/i });
   const status = page.getByRole('status').filter({ hasText: 'Validando pago' });
   const paymentRows = page.getByRole('button', { name: 'Eliminar forma de pago' });
   const denomination = page.locator('.payment-denominations').getByRole('button', { name: 'RD$100', exact: true });
   const start = async () => {
      await add.click();
      await status.waitFor();
      assert.equal(await page.evaluate(() => window.fixture.waiting), 1);
   };
   const review = text => page.getByText(text, { exact: true }).waitFor();
   const counters = () => page.evaluate(() => ({
      fenceCalls: window.fixture.fenceCalls,
      confirmCalls: window.fixture.confirmCalls,
   }));
   const waitForConfirmation = () => page.waitForFunction(() => window.fixture.confirmCalls.length === 1);
   const assertCash = async (amounts, preAppliedCount = amounts.length) => {
      const entries = amounts.map((amount, index) => ({ id: `browser-sale:payment:${index}`, method: 'CASH', amount }));
      const preApplied = entries.slice(0, preAppliedCount);
      assert.deepEqual(await counters(), {
         fenceCalls: [{ ids: preApplied.map(entry => entry.id), methods: preApplied.map(entry => entry.method) }],
         confirmCalls: [entries],
      });
   };
   const reset = async () => {
      await page.evaluate(() => window.fixture.reset());
      await add.waitFor();
      await finalize.waitFor();
   };

   // Issue both rapid clicks in the same JavaScript turn. Confirm must wait for the React commit.
   await add.evaluate(button => {
      button.click();
      button.click();
      const close = document.querySelector('.payment-finalize-button');
      close.click();
      close.click();
   });
   await status.waitFor();
   assert.equal(await page.evaluate(() => window.fixture.waiting), 1);
   assert.deepEqual(await counters(), { fenceCalls: [], confirmCalls: [] });
   await page.evaluate(() => window.fixture.approve());
   await waitForConfirmation();
   await assertCash([500]);

   await reset();
   await start();
   await finalize.click();
   await page.evaluate(() => window.fixture.reject());
   await review('La validación fiscal de prueba fue rechazada.');
   assert.deepEqual(await counters(), { fenceCalls: [], confirmCalls: [] });
   await start();
   await page.evaluate(() => window.fixture.approve());
   await status.waitFor({ state: 'hidden' });
   assert.deepEqual(await counters(), { fenceCalls: [], confirmCalls: [] }, 'failed request must not carry over');
   await finalize.click();
   await waitForConfirmation();
   await assertCash([500]);

   for (const edit of [
      () => page.getByRole('button', { name: '1', exact: true }).click(),
      () => page.getByRole('button', { name: /^Tarjeta$/i }).click(),
      () => page.evaluate(() => window.fixture.changeCustomer()),
      () => page.evaluate(() => window.fixture.changeCart()),
   ]) {
      await reset();
      await start();
      await finalize.click();
      await edit();
      await page.evaluate(() => window.fixture.approve());
      await review('Cambió la venta o el pago mientras se validaba. Revisa los datos antes de finalizar.');
      assert.deepEqual(await counters(), { fenceCalls: [], confirmCalls: [] });
   }

   // React may commit an edit after the authority promise resolves and before the tender append.
   // Preserve earlier tenders with or without a queued confirmation.
   for (const queued of [true, false]) {
      await reset();
      await denomination.click();
      await status.waitFor();
      await page.evaluate(() => window.fixture.approve());
      await status.waitFor({ state: 'hidden' });
      await start();
      if (queued) await finalize.click();
      await page.evaluate(queued => {
         window.fixture.approve();
         if (queued) window.fixture.changeCustomer();
         else window.fixture.changeCart();
      }, queued);
      await review('Cambió la venta o el pago mientras se validaba. Revisa los datos antes de finalizar.');
      assert.equal(await paymentRows.count(), 1);
      assert.deepEqual(await counters(), { fenceCalls: [], confirmCalls: [] });
      await finalize.click();
      await waitForConfirmation();
      await assertCash([100, 400], 1);
   }

   await reset();
   await start();
   await finalize.click();
   await page.getByRole('button', { name: '1', exact: true }).evaluate(button => {
      window.fixture.approve();
      button.click();
   });
   await review('Cambió la venta o el pago mientras se validaba. Revisa los datos antes de finalizar.');
   assert.equal(await page.getByPlaceholder('0.00').inputValue(), '1');
   assert.equal(await paymentRows.count(), 0);
   assert.deepEqual(await counters(), { fenceCalls: [], confirmCalls: [] });

   await reset();
   await denomination.click();
   await finalize.click();
   await page.evaluate(() => window.fixture.approve());
   await review('Falta completar el importe pendiente antes de finalizar.');
   assert.deepEqual(await counters(), { fenceCalls: [], confirmCalls: [] });
   await denomination.click();
   await status.waitFor();
   await page.evaluate(() => window.fixture.approve());
   await status.waitFor({ state: 'hidden' });
   assert.deepEqual(await counters(), { fenceCalls: [], confirmCalls: [] });
   await finalize.click();
   await waitForConfirmation();
   await assertCash([100, 100, 300], 2);

   await reset();
   await page.getByRole('button', { name: 'C', exact: true }).click();
   const incomplete = page.getByRole('button', { name: /^Pago incompleto$/i });
   assert.equal(await incomplete.isDisabled(), true);
   await page.locator('.payment-denominations').getByRole('button', { name: 'RD$500', exact: true }).click();
   await finalize.click();
   await page.evaluate(() => window.fixture.approve());
   await waitForConfirmation();
   await assertCash([500]);

   await reset();
   await start();
   await finalize.click();
   await page.evaluate(() => window.fixture.close());
   await add.waitFor({ state: 'detached' });
   await page.evaluate(() => window.fixture.approve());
   assert.deepEqual(await counters(), { fenceCalls: [], confirmCalls: [] });

   await reset();
   await finalize.click();
   await waitForConfirmation();
   await assertCash([500], 0);
   assert.deepEqual(errors, []);
   console.log('PASS: real React modal, 13 scenarios, synthetic authority and confirmation');
} finally {
   await browser.close();
}
