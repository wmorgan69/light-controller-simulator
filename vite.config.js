import { build, defineConfig } from 'vite';
import { resolve } from 'node:path';
import { cp } from 'node:fs/promises';
import cesium from 'vite-plugin-cesium';

function scopeSelector(selector, scope) {
  let rest = selector.trim();
  let scoped = scope;
  let matchedRoot = false;
  for (;;) {
    const root = /^(?:html|body|:root)(?=$|[\s.#:[>+~])/i.exec(rest);
    if (!root) break;
    matchedRoot = true;
    rest = rest.slice(root[0].length);
    let depth = 0;
    let quote = '';
    let i = 0;
    for (; i < rest.length; i++) {
      const char = rest[i];
      if (char === '\\') { i++; continue; }
      if (quote) { if (char === quote) quote = ''; continue; }
      if (char === '"' || char === "'") { quote = char; continue; }
      if (char === '(' || char === '[') depth++;
      else if (char === ')' || char === ']') depth--;
      else if (depth === 0 && /[\s>+~]/.test(char)) break;
    }
    scoped += rest.slice(0, i);
    rest = rest.slice(i);
    const separator = /^[\s>]+/.exec(rest);
    if (!separator) break;
    const next = rest.slice(separator[0].length);
    if (!/^(?:html|body|:root)(?=$|[\s.#:[>+~])/i.test(next)) break;
    rest = next;
  }
  if (!matchedRoot) return `${scope} ${rest}`;
  if (/^\s*[+~]/.test(rest)) return ':not(*)';
  return scoped + rest;
}

export function scopeMicrositeStyles(site) {
  const scope = `[data-microsite="${site}"]`;
  return {
    postcssPlugin: 'scope-microsite-styles',
    Once(root) {
      root.walkRules(rule => {
        if (rule.parent?.type === 'atrule' && /keyframes$/i.test(rule.parent.name)) return;
        rule.selectors = rule.selectors.map(selector => scopeSelector(selector, scope));
      });
    }
  };
}

function config({ mode, command }) {
  const moduleBuild = mode.endsWith('-microsite');
  const siteMode = moduleBuild ? mode.slice(0, -'-microsite'.length) : mode;
  const project = siteMode === 'shell' ? 'shell' : siteMode === 'simulator' ? 'building-control' : 'instrumentation';
  const siteBase = siteMode === 'shell' ? (command === 'build' ? '/dist/' : '/') :
    siteMode === 'simulator' ? '/building-control/' : '/instrumentation/';
  const site = siteMode === 'simulator' ? 'control' : 'instrumentation';
  return {
    plugins: moduleBuild ? [] : mode !== 'shell' ? command !== 'build' ? [] : [{
      name: 'build-microsite',
      async closeBundle() {
        await build({
          ...config({ mode: `${mode}-microsite`, command: 'build' }),
          configFile: false,
          mode: `${mode}-microsite`
        });
      }
    }] : command !== 'build' ? [cesium({ rebuildCesium: true })] : [{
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
    css: moduleBuild ? { postcss: { plugins: [scopeMicrositeStyles(site)] } } : undefined,
    base: siteBase,
    build: {
      watch: !moduleBuild && process.env.DEV_VITE_USE_POLLING === '1'
        ? { chokidar: { usePolling: true, interval: 1000 } }
        : null,
      outDir: resolve(siteMode === 'shell' ? 'src/gateway/wwwroot/dist' : `src/${project}/ui/wwwroot/dist`),
      emptyOutDir: !moduleBuild,
      cssCodeSplit: false,
      rollupOptions: {
        preserveEntrySignatures: moduleBuild ? 'exports-only' : false,
        input: resolve(`src/${project}/ui/frontend/${moduleBuild ? 'microsite' : 'main'}.tsx`),
        output: {
          entryFileNames: moduleBuild ? 'microsite.js' : 'app.js',
          assetFileNames: moduleBuild ? 'microsite[extname]' : 'app[extname]',
          inlineDynamicImports: mode !== 'shell'
        }
      }
    }
  };
}

export default defineConfig(config);
