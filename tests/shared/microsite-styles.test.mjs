import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';
import { JSDOM } from 'jsdom';
import config, { scopeMicrositeStyles } from '../../vite.config.js';

function source(relativePath) {
  return readFileSync(path.resolve(relativePath), 'utf8');
}

function findRule(css, selector, mediaQuery) {
  let result;
  postcss.parse(css).walkRules(rule => {
    if (rule.selector !== selector) return;
    if (mediaQuery) {
      if (rule.parent.type === 'atrule' && rule.parent.name === 'media' && rule.parent.params === mediaQuery)
        result = rule;
    } else if (rule.parent.type === 'root') result = rule;
  });
  return result;
}

function declaration(rule, property) {
  return rule?.nodes.find(node => node.type === 'decl' && node.prop === property)?.value;
}

function relativeLuminance(color) {
  const [red, green, blue] = color.slice(1).match(/../g).map(channel => {
    const value = Number.parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(firstColor, secondColor) {
  const firstLuminance = relativeLuminance(firstColor);
  const secondLuminance = relativeLuminance(secondColor);
  return (Math.max(firstLuminance, secondLuminance) + 0.05)
    / (Math.min(firstLuminance, secondLuminance) + 0.05);
}

test('shell production assets use the gateway dist path', () => {
  assert.equal(config({ mode: 'shell', command: 'build' }).base, '/dist/');
  assert.equal(config({ mode: 'shell', command: 'serve' }).base, '/');
});

test('microsite builds preserve exports and do not remove standalone assets', () => {
  for (const [mode, project] of [['simulator-microsite', 'building-control'], ['instrumentation-microsite', 'instrumentation']]) {
    const options = config({ mode, command: 'build' });
    assert.equal(options.build.emptyOutDir, false);
    assert.equal(options.build.rollupOptions.preserveEntrySignatures, 'exports-only');
    assert.equal(options.build.rollupOptions.output.entryFileNames, 'microsite.js');
    assert.equal(options.build.rollupOptions.output.assetFileNames, 'microsite[extname]');
    assert.ok(options.build.rollupOptions.input.endsWith(path.join(project, 'ui', 'frontend', 'microsite.tsx')));
  }
});

test('site styles are scoped without changing animation keyframe selectors', async () => {
  const input = ':root { color: red } body { margin: 0 } *, .topbar { color: blue } @media (max-width: 760px) { .topbar { display: block } } @keyframes pulse { from { opacity: 0 } to { opacity: 1 } }';
  const output = (await postcss([scopeMicrositeStyles('control')]).process(input, { from: undefined })).css;
  assert.match(output, /\[data-microsite="control"\] \{ color: red \}/);
  assert.match(output, /\[data-microsite="control"\] \{ margin: 0 \}/);
  assert.match(output, /\[data-microsite="control"\] \*, \[data-microsite="control"\] \.topbar/);
  assert.match(output, /@media[^}]+\[data-microsite="control"\] \.topbar/);
  assert.match(output, /@keyframes pulse \{ from \{ opacity: 0 \} to \{ opacity: 1 \} \}/);
});

test('root and grouped ancestor selectors stay inside the site region', async () => {
  const input = 'html.dark body.ready .child, :root > .direct, body.ready .portal, .item { color: red } body + .shell, html ~ .shell { color: blue }';
  const output = (await postcss([scopeMicrositeStyles('control')]).process(input, { from: undefined })).css;
  assert.match(output, /\[data-microsite="control"\]\.dark\.ready \.child/);
  assert.match(output, /\[data-microsite="control"\] > \.direct/);
  assert.match(output, /\[data-microsite="control"\]\.ready \.portal/);
  assert.match(output, /\[data-microsite="control"\] \.item/);
  assert.match(output, /:not\(\*\), :not\(\*\)/);
  const document = new JSDOM('<div class="item shell"></div><div data-microsite="control" class="dark ready"><div class="child direct item"></div><div class="portal"></div></div>').window.document;
  const rule = postcss.parse(output).nodes[0];
  const matches = [...document.querySelectorAll(rule.selector)];
  assert.equal(matches.length, 2);
  assert.ok(matches.every(element => element.closest('[data-microsite="control"]')));
});

test('standalone and microsite entries load the shared workspace and application styles', () => {
  const entries = [
    ['src/building-control/ui/frontend/main.tsx', /building-site\.css/, /simulator\.css/],
    ['src/building-control/ui/frontend/microsite.tsx', /building-site\.css/, /simulator\.css/],
    ['src/instrumentation/ui/frontend/main.tsx', /building-site\.css/, /base\.css/],
    ['src/instrumentation/ui/frontend/microsite.tsx', /building-site\.css/, /base\.css/]
  ];
  for (const [file, sharedStyle, appStyle] of entries) {
    const text = source(file);
    assert.match(text, sharedStyle, `${file} must load the shared building-site stylesheet`);
    assert.match(text, appStyle, `${file} must load its application stylesheet`);
  }
  assert.match(source('src/shared/frontend/building-site.tsx'), /from '\.\/account\.js'/);
  assert.match(source('src/shared/frontend/account.tsx'), /import '\.\/account\.css'/);
});

test('shared account focus indicators meet the contrast target on adjacent surfaces', () => {
  const css = source('src/shared/frontend/account.css');
  const outline = declaration(
    findRule(css, '.shared-account-header :focus-visible, .account-state :focus-visible'),
    'outline');
  const focusColor = outline?.match(/#[0-9a-f]{6}/i)?.[0];
  assert.ok(focusColor, 'shared account focus indicator must use an explicit hex color');
  for (const background of ['#ffffff', '#f3f6fa', '#fff0f0']) {
    assert.ok(contrastRatio(focusColor, background) >= 3,
      `${focusColor} must have at least 3:1 contrast against ${background}`);
  }
});

test('dashboard workspaces share a positive width, gutter, and status/editor bounds', () => {
  const accountCss = source('src/shared/frontend/account.css');
  const controlCss = source('src/building-control/ui/frontend/simulator.css');
  const instrumentationCss = source('src/instrumentation/ui/frontend/base.css');
  const shellCss = source('src/shell/ui/frontend/shell.css');
  const workspace = findRule(accountCss, ':root');
  const mobileWorkspace = findRule(accountCss, ':root', '(max-width: 760px)');
  assert.equal(declaration(workspace, '--workspace-max-width'), '84rem');
  assert.equal(declaration(workspace, '--workspace-gutter'), '1.5rem');
  assert.equal(declaration(workspace, '--workspace-width'),
    'min(var(--workspace-max-width), calc(100% - 2 * var(--workspace-gutter)))');
  assert.equal(declaration(mobileWorkspace, '--workspace-gutter'), '1rem');
  assert.equal(declaration(findRule(controlCss, '.simulator-app'), 'width'), 'var(--workspace-width)');
  assert.equal(declaration(findRule(instrumentationCss, '.instrumentation-content'), 'width'), 'var(--workspace-width)');
  assert.equal(declaration(findRule(shellCss, '.shell-main.dashboard-page'), 'width'), 'var(--workspace-width)');

  const rootWidth = Number.parseFloat(declaration(workspace, '--workspace-max-width')) * 16;
  const desktopGutter = Number.parseFloat(declaration(workspace, '--workspace-gutter'));
  const mobileGutter = Number.parseFloat(declaration(mobileWorkspace, '--workspace-gutter'));
  for (const viewport of [320, 760, 761, 762]) {
    const gutter = (viewport <= 760 ? mobileGutter : desktopGutter) * 16;
    const width = Math.min(rootWidth, viewport - 2 * gutter);
    assert.ok(width > 0, `${viewport}px workspace must not have a negative or zero width`);
    assert.ok(width + 2 * gutter <= viewport, `${viewport}px gutters must stay within the viewport`);
    if (viewport > 760) assert.ok(width - 260 - 16 > 0, `${viewport}px desktop scene column must remain positive`);
  }

  const simulatorMain = findRule(controlCss, '.simulator-main');
  assert.equal(declaration(simulatorMain, 'grid-template-columns'), '260px minmax(0, 1fr)');
  assert.equal(declaration(findRule(controlCss, '.simulator-main', '(max-width: 760px)'), 'display'), 'block');
  assert.equal(declaration(findRule(controlCss, '.status-panel'), 'grid-column'), '1 / -1');
  assert.equal(declaration(findRule(controlCss, '.status-panel'), 'min-width'), '0');
  assert.equal(declaration(findRule(controlCss, '.status-table-scroll'), 'overflow-x'), 'auto');
  assert.equal(declaration(findRule(controlCss, '.status-table-scroll:focus-visible'), 'outline'), '2px solid #1d4ed8');
  assert.equal(declaration(findRule(controlCss, '.status-panel table'), 'min-width'), '620px');
  assert.match(source('src/building-control/ui/frontend/SimulatorApp.tsx'),
    /className="status-table-scroll" role="region" tabIndex=\{0\} aria-label=\{t\('liveStatus'\)\}/);
  assert.equal(declaration(findRule(controlCss, '.simulator-app .building-editor-content'), 'max-width'), '100%');
  assert.equal(declaration(findRule(controlCss, '.simulator-app .building-editor-content'), 'min-width'), '0');
});

test('edit mode hides only the instrumentation link in the Building Control header', () => {
  const rule = findRule(source('src/shared/frontend/building-site.css'),
    '.building-site-context--control:has(~ .simulator-app--editor) nav > a[href^="/instrumentation/"]');
  assert.equal(declaration(rule, 'display'), 'none');

  const document = new JSDOM(`
    <header class="building-site-context building-site-context--control">
      <nav><a href="/instrumentation/?buildingId=selected">Open Lighting Instrumentation</a>
        <a href="/another/">Other destination</a></nav>
    </header>
    <main class="simulator-app simulator-app--editor"></main>`).window.document;
  const hiddenLinks = [...document.querySelectorAll(rule.selector)];
  assert.equal(hiddenLinks.length, 1);
  assert.equal(hiddenLinks[0].getAttribute('href'), '/instrumentation/?buildingId=selected');
  assert.equal(document.querySelectorAll(
    '.building-site-context--control nav > a[href^="/instrumentation/"]').length, 1);

  const viewer = new JSDOM(`
    <header class="building-site-context building-site-context--control">
      <nav><a href="/instrumentation/">Open Lighting Instrumentation</a></nav>
    </header>
    <main class="simulator-app"></main>`).window.document;
  assert.equal(viewer.querySelectorAll(rule.selector).length, 0);

  const instrumentation = new JSDOM(`
    <header class="building-site-context building-site-context--instrumentation">
      <nav><a href="/building-control/">Open Building Control</a></nav>
    </header>
    <main class="instrumentation-dashboard"></main>`).window.document;
  assert.equal(instrumentation.querySelectorAll(rule.selector).length, 0);
});

test('both building headers present the other site as a text link', () => {
  const dom = new JSDOM(`
    <style>${source('src/shared/frontend/building-site.css')}</style>
    <header class="building-site-context building-site-context--instrumentation">
      <nav><a href="/building-control/?buildingId=selected">Open Building Control</a></nav>
    </header>
    <header class="building-site-context building-site-context--control">
      <nav><a href="/instrumentation/?buildingId=selected">Open Lighting Instrumentation</a></nav>
    </header>`);
  const [controlLink, instrumentationLink] = dom.window.document.querySelectorAll('nav > a');
  const linkStyle = dom.window.getComputedStyle(controlLink);
  const otherStyle = dom.window.getComputedStyle(instrumentationLink);

  assert.equal(controlLink.getAttribute('href'), '/building-control/?buildingId=selected');
  assert.equal(linkStyle.textDecorationLine || linkStyle.textDecoration, 'underline');
  assert.equal(linkStyle.borderTopWidth, '0px');
  assert.equal(instrumentationLink.getAttribute('href'), '/instrumentation/?buildingId=selected');
  assert.equal(otherStyle.textDecorationLine || otherStyle.textDecoration, 'underline');
  assert.equal(otherStyle.borderTopWidth, '0px');
});

test('the Building Control divider follows the title and subtitle, before header actions', () => {
  const css = source('src/shared/frontend/building-site.css');
  const control = findRule(css, '.building-site-context--control');
  const heading = findRule(css, '.building-site-context--control .building-site-heading');
  assert.equal(declaration(control, 'border-bottom'), '0');
  assert.equal(declaration(heading, 'border-bottom'), '1px solid #d5deea');
});

test('other-site links are hidden only while both sites are displayed', () => {
  const dom = new JSDOM(`
    <style>${source('src/shared/frontend/building-site.css')}</style>
    <style>${source('src/shell/ui/frontend/shell.css')}</style>
    <main class="site-workspace">
      <header class="building-site-context building-site-context--control">
        <nav><a class="building-site-switch" href="/instrumentation/">Open Lighting Instrumentation</a></nav>
      </header>
      <header class="building-site-context building-site-context--instrumentation">
        <nav><a class="building-site-switch" href="/building-control/">Open Building Control</a></nav>
      </header>
    </main>`);
  const workspace = dom.window.document.querySelector('main');
  const links = [...workspace.querySelectorAll('nav > a')];
  for (const link of links) assert.notEqual(dom.window.getComputedStyle(link).display, 'none');
  workspace.classList.add('site-workspace--split');
  for (const link of links) assert.equal(dom.window.getComputedStyle(link).display, 'none');
  workspace.classList.remove('site-workspace--split');
  for (const link of links) assert.notEqual(dom.window.getComputedStyle(link).display, 'none');
});

test('the split-view control shares the building header without covering its content', () => {
  const css = source('src/shell/ui/frontend/shell.css');
  assert.equal(declaration(findRule(css, '.site-view-actions--fallback'), 'display'), 'flex');
  assert.equal(declaration(findRule(css, '.site-view-actions button'), 'min-height'), '44px');
  assert.equal(declaration(findRule(css, '.site-view-actions button'), 'min-width'), '44px');
  assert.equal(declaration(findRule(css, '.site-view-actions button'), 'border'), '0');
  assert.equal(declaration(findRule(css, '.site-view-actions button'), 'background'), 'transparent');
  assert.ok(declaration(findRule(css, '.site-view-actions button:focus-visible'), 'outline'));
  const heading = findRule(source('src/shared/frontend/building-site.css'), '.building-site-heading');
  assert.equal(declaration(heading, 'min-width'), '0');
});

test('people-access navigation and building selection fit the existing shell content width', () => {
  const shellCss = source('src/shell/ui/frontend/shell.css');
  assert.equal(declaration(findRule(shellCss, '.shell-main'), 'width'), 'min(70rem, calc(100% - 2rem))');
  assert.equal(declaration(findRule(shellCss, '.people-access-nav a'), 'max-width'), '100%');
  assert.equal(declaration(findRule(shellCss, '.people-access-buildings select'), 'min-width'), '0');
  assert.equal(declaration(findRule(shellCss, '.people-access-buildings select'), 'width'), '100%');
  assert.equal(declaration(findRule(shellCss, '.people-access-nav', '(max-width: 760px)'), 'display'), 'grid');
  assert.equal(declaration(findRule(shellCss, '.people-access-nav a', '(max-width: 760px)'), 'width'), '100%');
});
