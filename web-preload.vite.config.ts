import { resolve } from 'node:path';
import { defineConfig } from 'vite';

/**
 * Builds the real preload (src/preload/index.ts) as a browser IIFE.
 * `electron` is aliased to the HTTP/SSE shim so window.desktopApi keeps its shape.
 */
export default defineConfig({
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    'process.env.FRINK_QA_SKIP_WELCOME': JSON.stringify(''),
    'process.env.FRINK_CDP_PORT': JSON.stringify(''),
    'process.env': '{}',
    'process.platform': JSON.stringify('linux'),
    'process.arch': JSON.stringify('x64'),
  },
  resolve: {
    alias: [{ find: /^electron$/, replacement: resolve(__dirname, 'src/preload/webShim/electronShim.ts') }],
  },
  build: {
    target: 'chrome109',
    outDir: 'web-preload-dist',
    emptyOutDir: true,
    minify: true,
    sourcemap: false,
    lib: {
      entry: resolve(__dirname, 'src/preload/index.ts'),
      name: 'FrinkWebPreload',
      formats: ['iife'],
      fileName: () => 'web-preload.js',
    },
  },
});
