import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig(({ mode }) => {
  const project = mode === 'shell' ? 'shell' : mode === 'simulator' ? 'building-control' : 'instrumentation';
  const siteBase = mode === 'shell' ? '/' : mode === 'simulator' ? '/building-control/' : '/instrumentation/';
  return {
    base: siteBase,
    build: {
      watch: process.env.DEV_VITE_USE_POLLING === '1'
        ? { chokidar: { usePolling: true, interval: 1000 } }
        : null,
      outDir: resolve(mode === 'shell' ? 'src/gateway/wwwroot/dist' : `src/${project}/ui/wwwroot/dist`),
      emptyOutDir: true,
      cssCodeSplit: false,
      rollupOptions: {
        input: resolve(`src/${project}/ui/frontend/main.tsx`),
        output: {
          entryFileNames: 'app.js',
          assetFileNames: 'app[extname]',
          inlineDynamicImports: true
        }
      }
    }
  };
});
