import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { cp } from 'node:fs/promises';
import cesium from 'vite-plugin-cesium';

export default defineConfig(({ mode, command }) => {
  const project = mode === 'shell' ? 'shell' : mode === 'simulator' ? 'building-control' : 'instrumentation';
  const siteBase = mode === 'shell' ? '/' : mode === 'simulator' ? '/building-control/' : '/instrumentation/';
  return {
    plugins: mode !== 'shell' ? [] : command !== 'build' ? [cesium({ rebuildCesium: true })] : [{
      name: 'shell-cesium-assets',
      async writeBundle() {
        for (const directory of ['Assets', 'ThirdParty', 'Workers', 'Widgets']) {
          await cp(resolve('node_modules/cesium/Build/Cesium', directory),
            resolve('src/gateway/wwwroot/dist/cesium', directory), { recursive: true });
        }
      }
    }],
    define: mode === 'shell' && command === 'build'
      ? { CESIUM_BASE_URL: JSON.stringify('/dist/cesium/') } : {},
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
          inlineDynamicImports: mode !== 'shell'
        }
      }
    }
  };
});
