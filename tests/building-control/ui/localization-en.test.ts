import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { controllerStatusLabel, localizeMarkup, plural, t } from '../../../src/building-control/ui/frontend/shared/localization.en.ts';
import { createMutationAccess, responseDetail, syncMutationControls } from '../../../src/building-control/ui/frontend/shared/mutation-access.ts';
import { buildingUnavailableEvent } from '../../../src/shared/frontend/building-selection.ts';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const browser = new JSDOM('', { url: `http://localhost/?buildingId=${buildingId}` });
const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
const eventDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Event');
Object.defineProperty(globalThis, 'window', { configurable: true, value: browser.window });
Object.defineProperty(globalThis, 'Event', { configurable: true, value: browser.window.Event });
after(() => {
  browser.window.close();
  if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
  else Reflect.deleteProperty(globalThis, 'window');
  if (eventDescriptor) Object.defineProperty(globalThis, 'Event', eventDescriptor);
  else Reflect.deleteProperty(globalThis, 'Event');
});

test('looks up English labels and interpolates dynamic values without changing their text', () => {
  assert.equal(t('pageTitle'), 'Building Control (Simulation)');
  assert.equal(t('floorRoomName', { floor: 3, room: 'Collaboration Space' }), 'Floor 3 — Collaboration Space');
  assert.equal(t('requestFailed', { status: 409, body: 'Room sensor has an active fault.' }),
    'Request failed (409): Room sensor has an active fault.');
});

test('uses English singular and plural forms', () => {
  assert.equal(plural('roomCount', 1), '1 room');
  assert.equal(plural('roomCount', 0), '0 rooms');
  assert.equal(plural('roomCount', 2), '2 rooms');
});

test('backs every static markup localization reference with a resource entry', async () => {
  const markup = await readFile(new URL('../../../src/building-control/ui/wwwroot/index.html', import.meta.url), 'utf8');
  const keys = [...markup.matchAll(/\bdata-i18n(?:-aria-label|-title)?="([^"]+)"/g)].map(([, key]) => key);
  assert.ok(keys.length > 0);
  for (const key of keys) assert.equal(typeof t(key), 'string', `missing markup resource: ${key}`);
});

test('startup and no-script fallbacks match the English resources', async () => {
  const markup = await readFile(new URL('../../../src/building-control/ui/wwwroot/index.html', import.meta.url), 'utf8');
  const title = markup.match(/<title[^>]*data-i18n="pageTitle"[^>]*>([^<]+)<\/title>/);
  assert.ok(title, 'missing page title fallback');
  assert.equal(title[1], t('pageTitle'));
  for (const key of ['appInitializing', 'appJavaScriptRequired']) {
    const match = markup.match(new RegExp(`<p[^>]*data-i18n="${key}"[^>]*>([^<]+)</p>`));
    assert.ok(match, `missing ${key} fallback`);
    assert.equal(match[1], t(key));
  }
  assert.match(markup, /<noscript>[\s\S]*data-i18n="appJavaScriptRequired"[\s\S]*<\/noscript>/);
});

test('backs every statically referenced browser message with a resource entry', async () => {
  const sources = await Promise.all([
    readFile(new URL('../../../src/building-control/ui/frontend/SimulatorApp.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../../../src/building-control/ui/frontend/scene/SceneCanvas.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../../../src/building-control/ui/frontend/shared/simulator-model.ts', import.meta.url), 'utf8'),
    readFile(new URL('../../../src/building-control/ui/frontend/editor/BuildingEditor.tsx', import.meta.url), 'utf8')
  ]);
  const keys = sources.flatMap(source => [...source.matchAll(/\bt\('([^']+)'/g)].map(([, key]) => key));
  const values = new Proxy({}, {
    get: () => 'value',
    getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: 'value', writable: true })
  });
  assert.ok(keys.length > 0);
  for (const key of keys) {
    assert.doesNotThrow(() => t(key, values), `missing browser resource: ${key}`);
  }
});

test('keeps known controller status labels unchanged', () => {
  assert.equal(t('healthyStatus'), 'Healthy');
  assert.equal(t('faultedStatus'), 'Faulted');
  assert.equal(t('offlineStatus'), 'Offline');
  assert.equal(controllerStatusLabel('Healthy'), 'Healthy');
  assert.equal(controllerStatusLabel('Faulted'), 'Faulted');
  assert.equal(controllerStatusLabel('Offline'), 'Offline');
  assert.equal(controllerStatusLabel('FutureStatus'), 'FutureStatus');
});

test('localizes markup text, accessible labels, and titles without dropping fallbacks', () => {
  const document = new JSDOM('<p data-i18n="pageTitle">fallback</p><button data-i18n-aria-label="buildingFloors"></button><span data-i18n-title="occupancyDemoTitle"></span>').window.document;
  localizeMarkup(document);
  assert.equal(document.querySelector('p')?.textContent, 'Building Control (Simulation)');
  assert.equal(document.querySelector('button')?.getAttribute('aria-label'), 'Building floors');
  assert.equal(document.querySelector('span')?.getAttribute('title'), 'Randomly occupy up to 2 rooms on each floor');
});

test('keeps browser-generated fault descriptions exact while interpolating the unchanged scope', () => {
  assert.equal(t('simulatedSensorFault'), 'Simulated sensor fault');
  assert.equal(t('simulatedScopedFault', { scope: 'light' }), 'Simulated light fault');
});

test('fails explicitly for unknown keys, invalid plural resources and missing values', () => {
  assert.throws(() => t('missingLabel'), /Missing English localization key: missingLabel/);
  assert.throws(() => t('floorName'), /Missing interpolation value "floor"/);
  assert.throws(() => plural('pageTitle', 1), /does not define plural forms/);
  assert.throws(() => plural('roomCount', Number.NaN), /finite number/);
});

test('control access fails closed, distinguishes view-only and editor restrictions, and recovers', async () => {
  let result: { mutationsAllowed: unknown; editorAllowed: boolean } = { mutationsAllowed: false, editorAllowed: false };
  let fail = false;
  const calls: unknown[] = [];
  const access = createMutationAccess(async (url, options) => {
    calls.push({ url, options });
    if (fail) throw new Error('Offline');
    return Response.json(result);
  });
  assert.equal(access.allowed, false);
  assert.match(access.message, /Checking/);
  await assert.rejects(access.request('/api/scenarios/reset', { method: 'POST' }), /disabled/);
  assert.equal(calls.length, 0);
  await access.refresh();
  assert.match(access.message, /account can view.*does not have permission to change/i);
  result = { mutationsAllowed: false, editorAllowed: true };
  await access.refresh();
  assert.equal(access.allowed, false);
  assert.equal(access.editorAllowed, true);
  await access.request('/api/building-editor/save', { method: 'POST' }, true);
  await assert.rejects(access.request('/api/scenarios/reset', { method: 'POST' }), /permission to change simulator state/);
  result = { mutationsAllowed: true, editorAllowed: false };
  await access.refresh();
  assert.equal(access.allowed, true);
  assert.equal(access.editorAllowed, false);
  assert.match(access.message, /account can change simulator state/i);
  assert.match(access.editorMessage, /not currently authorized.*building editor permission/i);
  assert.doesNotMatch(access.editorMessage, /local|deployment|host/i);
  await assert.rejects(access.request('/api/building-editor/save', { method: 'POST' }, true), /building editor permission/i);
  result.editorAllowed = true;
  await access.refresh();
  assert.equal(access.editorAllowed, true);
  fail = true;
  await access.refresh();
  assert.equal(access.allowed, false);
  assert.match(access.message, /permissions could not be verified/i);
  fail = false;
  result = { mutationsAllowed: 'true', editorAllowed: true };
  await access.refresh();
  assert.equal(access.allowed, false);
  result.mutationsAllowed = true;
  await access.refresh();
  assert.equal(access.allowed, true);
});

test('overlapping capability reads are bounded and a stale response cannot undo a mutation denial', async () => {
  let resolveRead: ((response: Response) => void) | undefined, reads = 0;
  const access = createMutationAccess(async url => {
    if (url !== `/api/buildings/${buildingId}/capabilities`) return new Response(null, { status: 403 });
    reads++;
    if (reads === 1) return Response.json({ mutationsAllowed: true, editorAllowed: true });
    return new Promise(resolve => { resolveRead = resolve; });
  });
  await access.refresh();
  const first = access.refresh(), second = access.refresh();
  assert.equal(reads, 2);
  await access.request('/api/scenarios/reset', { method: 'POST' });
  assert.equal(access.allowed, false);
  assert.ok(resolveRead);
  resolveRead(Response.json({ mutationsAllowed: true, editorAllowed: true }));
  await Promise.all([first, second]);
  assert.equal(access.allowed, false);
});

test('MFA prompts follow role capabilities and explicit problem responses without replay', async () => {
  let capabilities: {
    role: string;
    mutationsAllowed: boolean;
    editorAllowed: boolean;
    ownerAllowed: boolean;
    editorMfaRequired?: boolean;
  } = { role: 'viewer', mutationsAllowed: false, editorAllowed: false, ownerAllowed: false };
  let writes = 0;
  let problemType = 'urn:devices:problem:mfa-required';
  const access = createMutationAccess(async (url) => {
    if (url === `/api/buildings/${buildingId}/capabilities`) return Response.json(capabilities);
    writes++;
    return Response.json({ type: problemType }, { status: 403 });
  });
  await access.refresh();
  assert.equal(access.mfaRequired, false);
  capabilities = { role: 'owner', mutationsAllowed: true, editorAllowed: false, ownerAllowed: false };
  await access.refresh();
  assert.equal(access.mfaRequired, true);
  capabilities = { role: 'editor', mutationsAllowed: true, editorAllowed: false, ownerAllowed: false };
  await access.refresh();
  assert.equal(access.mfaRequired, true);
  assert.equal(access.editorAllowed, false);
  capabilities.editorAllowed = true;
  await access.refresh();
  assert.equal(access.mfaRequired, false);
  const response = await access.request('/api/building-editor/save', { method: 'POST' }, true);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).type, 'urn:devices:problem:mfa-required');
  assert.equal(access.mfaRequired, true);
  assert.equal(writes, 1);
  assert.equal(access.editorAllowed, true);
  capabilities.editorMfaRequired = true;
  await access.refresh();
  assert.equal(access.mfaRequired, true);
  assert.equal(access.editorAllowed, true);
  await assert.rejects(access.request('/api/building-editor/save', { method: 'POST' }, true),
    /Multi-factor authentication is required/);
  assert.equal(writes, 1);
  capabilities.editorMfaRequired = false;
  await access.refresh();
  assert.equal(access.editorAllowed, true);
  problemType = 'urn:devices:problem:forbidden';
  await access.request('/api/building-editor/save', { method: 'POST' }, true);
  assert.equal(access.mfaRequired, false);
  assert.equal(writes, 2);
});

test('editor and capability 404s signal building loss but missing individual devices do not', async () => {
  const signals: string[] = [];
  const handler = (event: Event) => {
    if (event instanceof browser.window.CustomEvent) signals.push(event.detail as string);
  };
  window.addEventListener(buildingUnavailableEvent, handler);
  try {
    const access = createMutationAccess(async () => new Response(null, { status: 404 }));
    await access.refresh();
    await access.request('/api/building-editor', {}, true);
    await access.request('/api/controllers/missing');
    assert.deepEqual(signals, [buildingId, buildingId]);
  } finally {
    window.removeEventListener(buildingUnavailableEvent, handler);
  }
});

test('unchanged capability polls do not repeat status announcements, including editor-only changes', async () => {
  let result = { mutationsAllowed: true, editorAllowed: true };
  const access = createMutationAccess(async () => Response.json(result));
  const announcements: string[][] = [];
  access.subscribe(() => announcements.push([access.message, access.editorMessage]));
  await access.refresh();
  await access.refresh();
  await access.refresh();
  assert.equal(announcements.length, 2);
  result.editorAllowed = false;
  await access.refresh();
  assert.equal(announcements.length, 3);
  assert.equal(announcements[1][0], announcements[2][0]);
  assert.notEqual(announcements[1][1], announcements[2][1]);
  await access.refresh();
  assert.equal(announcements.length, 3);
  result.mutationsAllowed = false;
  await access.refresh();
  assert.equal(announcements.length, 4);
  result.editorAllowed = true;
  await access.refresh();
  assert.equal(announcements.length, 5);
  assert.equal(access.allowed, false);
  assert.equal(access.editorAllowed, true);
  access.invalidate();
  access.invalidate();
  assert.equal(announcements.length, 6);
});

test('capability changes and dynamic fault controls stay disabled through busy completion', async () => {
  let enabled = false;
  const access = createMutationAccess(async () => Response.json({ mutationsAllowed: enabled, editorAllowed: enabled }));
  const navigation = { disabled: false };
  const root = new JSDOM('<button data-mutation></button>').window.document;
  const controls = root.querySelectorAll('button');
  access.subscribe(() => syncMutationControls(root, access));
  assert.equal(controls[0].disabled, true);
  enabled = true;
  await access.refresh();
  assert.equal(controls[0].disabled, false);
  syncMutationControls(root, access, true);
  assert.equal(controls[0].disabled, true);
  const added = root.createElement('button');
  added.setAttribute('data-mutation', '');
  root.body.append(added);
  enabled = false;
  await access.refresh();
  syncMutationControls(root, access, false);
  assert.ok(Array.from(root.querySelectorAll('button')).every(control => control.disabled));
  assert.equal(navigation.disabled, false);
  await access.request('/api/building-view');
});

test('unsafe browser API requests carry the BFF CSRF header and preserve caller headers', async () => {
  const requests: Array<RequestInit | undefined> = [];
  const access = createMutationAccess(async (url, options) => {
    requests.push(options);
    return url === `/api/buildings/${buildingId}/capabilities`
      ? Response.json({ mutationsAllowed: true, editorAllowed: true })
      : new Response(null, { status: 200 });
  });
  await access.refresh();
  await access.request('/api/scenarios/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Existing': 'preserved' }
  });
  await access.request('/api/building-view');
  const unsafeHeaders = new Headers(requests[1]?.headers);
  assert.equal(unsafeHeaders.get('X-CSRF'), '1');
  assert.equal(unsafeHeaders.get('X-Existing'), 'preserved');
  assert.equal(new Headers(requests[2]?.headers).has('X-CSRF'), false);
});

test('request errors show problem details, not raw JSON, and tolerate empty or unreadable bodies', async () => {
  const response = (text: string) => new Response(text);
  assert.equal(await responseDetail(response('{"title":"Forbidden","detail":"Changes are disabled."}')), 'Changes are disabled.');
  assert.equal(await responseDetail(response('"Sensor has an active fault."')), 'Sensor has an active fault.');
  assert.equal(await responseDetail(response('{"traceId":"internal"}')), t('requestNoDetail'));
  assert.equal(await responseDetail(response('Plain error')), 'Plain error');
  assert.equal(await responseDetail(response('')), t('requestNoDetail'));
  const unreadable = new Response('body');
  await unreadable.text();
  assert.equal(await responseDetail(unreadable), t('requestNoDetail'));
});

test('mutation HTML starts disabled and access status fallbacks match localized messages', async () => {
  const markup = await readFile(new URL('../../../src/building-control/ui/wwwroot/index.html', import.meta.url), 'utf8');
  for (const [, tag] of markup.matchAll(/<((?:button|select|input)\b[^>]*\bdata-mutation[^>]*)>/g))
    assert.match(tag, /\bdisabled\b/);
  for (const [, fallback] of markup.matchAll(/<p[^>]*data-i18n="mutationAccess_checking"[^>]*>([^<]+)<\/p>/g))
    assert.equal(fallback, t('mutationAccess_checking'));
});
