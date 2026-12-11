import { defineConfig } from 'vite';

// Relative base so the exact same production bundle works from:
// - a static web host / Arena live preview sub-path, and
// - https://appassets.androidplatform.net/index.html inside the Android APK (offline).
export default defineConfig({
  base: './',
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: false,
    allowedHosts: true,
    watch: {
      // Generated artifacts must never trigger full-page reloads during play.
      ignored: ['**/android/app/build/**', '**/dist/**', '**/dist-apk/**', '**/.cache/**', '**/test-results/**'],
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
    allowedHosts: true,
  },
  build: {
    // Android System WebView compatibility: Chrome 61+ syntax (ES modules + ES2017).
    // scripts/check-web-compat.mjs proves every emitted chunk parses as ES2017.
    target: ['chrome61', 'es2017'],
    outDir: 'dist',
    sourcemap: true,
    chunkSizeWarningLimit: 1800,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
        },
      },
    },
  },
});
