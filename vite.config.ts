import path from 'path';
import fs from 'fs';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { temporalDiagnosticsPlugin } from './diagnostics/viteInstrumentation';
import { scannerFocusDiagnosticsPlugin } from './diagnostics/scannerFocusInstrumentation';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const diagnostic = process.env.CLIC_POS_DIAGNOSTICS === 'true';
  const webviewProfileQa = process.env.CLIC_POS_WEBVIEW_PROFILE === 'true';
  // Freeze investigation uses the untransformed functional bundle so V8 frames
  // map directly to TypeScript. The older broad observer remains opt-in.
  const broadDiagnostics = diagnostic && process.env.CLIC_POS_BROAD_DIAGNOSTICS === 'true';
  const scannerFocusDiagnostic = process.env.CLIC_POS_SCANNER_FOCUS_DIAGNOSTICS === 'true';
  if (diagnostic && scannerFocusDiagnostic) throw new Error('Scanner attribution cannot use broad temporal diagnostics');

  // Read certificates if they exist
  // Read certificates if they exist and USE_HTTPS is true
  const useHttps = process.env.USE_HTTPS === 'true';
  const httpsConfig = useHttps && fs.existsSync('./cert.pem') && fs.existsSync('./key.pem')
    ? {
      key: fs.readFileSync('./key.pem'),
      cert: fs.readFileSync('./cert.pem'),
    }
    : undefined;

  console.log(`🔒 Vite HTTP Mode: ${httpsConfig ? 'HTTPS' : 'HTTP'}`);


  return {
    server: {
      port: 3000,
      strictPort: true,
      host: '0.0.0.0',
      https: httpsConfig,
      proxy: {
        '/api': {
          target: 'http://localhost:3001',
          changeOrigin: true,
          secure: false, // Don't verify self-signed certs for proxy
          xfwd: true
        },
        '/smtp': {
          target: 'http://localhost:3001',
          changeOrigin: true,
          secure: false,
          xfwd: true
        }
      }
    },
    plugins: [scannerFocusDiagnosticsPlugin(scannerFocusDiagnostic), temporalDiagnosticsPlugin(broadDiagnostics), react()],
    define: {
      __POS_DIAGNOSTIC_BUILD__: JSON.stringify(diagnostic),
      __POS_WEBVIEW_PROFILE_BUILD__: JSON.stringify(webviewProfileQa),
      'process.env.API_KEY': JSON.stringify(env.GEMINI_API_KEY),
      'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY)
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
        // Selective diagnostics use the normal React renderer; no profiling build.
      }
    },
    esbuild: diagnostic ? { keepNames: true, ...(broadDiagnostics ? { supported: { 'async-await': false } } : {}) } : undefined,
    build: {
      target: diagnostic ? 'es2020' : mode === 'web' ? 'modules' : 'chrome83',
      sourcemap: diagnostic || webviewProfileQa,
      chunkSizeWarningLimit: 700,
      rollupOptions: {
        output: {
          manualChunks(id) {
            // Keep diagnostics bootstrap independent of React so the profiling hook
            // exists before the renderer module initializes.
            if (diagnostic && (id.includes('preload-helper') || id.includes('commonjsHelpers'))) return 'pos-diagnostics-support';
            if (diagnostic && id.includes('/diagnostics/runtime.ts')) return 'pos-diagnostics';
            if (diagnostic && id.includes('/zone.js/')) return 'pos-diagnostics-zone';
            // Keep the entry's dynamic import helper independent of feature chunks.
            if (id === '\0vite/preload-helper.js') return 'vite-preload';
            // Keep the conditional polyfills separate from each other and from POS vendors.
            if (id.includes('/core-js/modules/')) return undefined;
            if (id.includes('/core-js/internals/')) return 'vendor-core-js';
            // The UUID fallback is shared by fiscal recovery and the entry.
            if (id.endsWith('/services/recovery/RecoveryUuid.ts')) return 'recovery-uuid';
            if (id.includes('node_modules')) {
              if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) {
                return 'vendor-react';
              }
              if (id.includes('/framer-motion/')) {
                return 'vendor-motion';
              }
              if (id.includes('/lucide-react/')) {
                return 'vendor-icons';
              }
              if (id.includes('/html5-qrcode/')) {
                return 'vendor-scanner';
              }
              if (
                id.includes('/@google/genai/') ||
                id.includes('/papaparse/') ||
                id.includes('/xlsx/')
              ) {
                return 'vendor-data';
              }
              if (id.includes('/sql.js/')) {
                return 'vendor-sql';
              }
              return 'vendor-misc';
            }

            // The root error boundary is eager even when an optional screen uses it.
            if (id.includes('/components/POSInterface.tsx') || id.includes('/components/ErrorBoundary.tsx')) {
              return 'pos-shell';
            }
            if (id.includes('/components/TableMap.tsx') || id.includes('/components/TableLayoutDesigner.tsx')) {
              return 'tables-suite';
            }
            if (id.includes('/components/kds/') || id.includes('/components/ProductionAreaManager.tsx')) {
              return 'kds-suite';
            }
            if (id.includes('/components/price-checker/')) {
              return 'price-checker-suite';
            }
            if (
              id.includes('/components/inventory/') ||
              id.includes('/components/InventoryTracking.tsx') ||
              id.includes('/components/InventoryAudit.tsx') ||
              id.includes('/components/InventoryOptimizer.tsx')
            ) {
              return 'inventory-suite';
            }
            if (
              id.includes('/components/Settings.tsx') ||
              id.includes('/components/SettingsOperational.tsx') ||
              id.includes('/components/SyncSettings.tsx') ||
              id.includes('/components/TerminalSettings.tsx') ||
              id.includes('/components/DocumentSettings.tsx') ||
              id.includes('/components/HardwareSettings.tsx') ||
              id.includes('/components/PaymentSettings.tsx') ||
              id.includes('/components/TipsSettings.tsx') ||
              id.includes('/components/CurrencySettings.tsx')
            ) {
              return 'settings-suite';
            }
            if (
              id.includes('/components/FinanceDashboard.tsx') ||
              id.includes('/components/ReportDashboard.tsx') ||
              id.includes('/components/ReportViewer.tsx') ||
              id.includes('/components/ZReportDashboard.tsx') ||
              id.includes('/components/ZReportHistory.tsx') ||
              id.includes('/components/TicketHistory.tsx')
            ) {
              return 'reporting-suite';
            }
            if (
              id.includes('/components/SupplyChainManager.tsx') ||
              id.includes('/components/WarehouseManager.tsx') ||
              id.includes('/components/SmartReplenishment.tsx') ||
              id.includes('/components/SourcingIntelligence.tsx')
            ) {
              return 'supply-suite';
            }

            return undefined;
          }
        }
      }
    }
  };
});
