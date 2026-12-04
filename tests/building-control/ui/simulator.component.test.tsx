import React from 'react';
import './editor-lock-test-setup';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { fetchWithAuthentication } from '../../../src/building-control/ui/frontend/shared/auth-session.js';
import { AccountBoundary } from '../../../src/shared/frontend/account';
import { BuildingSiteBoundary } from '../../../src/shared/frontend/building-site';
import { setBuildingSelection, signalBuildingUnavailable } from '../../../src/shared/frontend/building-selection';
import { installNavigation, navigate } from '../../../src/shared/frontend/navigation';

// jsdom cannot create the WebGL renderer; the rest of the app runs normally.
vi.mock('../../../src/building-control/ui/frontend/scene/SceneCanvas', () => ({
  SceneCanvas: () => <canvas className="simulator-canvas" role="img"
    aria-label="Interactive 3D view of the building. Use the accessible controls below to select rooms and trigger sensors or faults." />
}));
import { App } from '../../../src/building-control/ui/frontend/SimulatorApp';
import { apiPath } from '../../../src/building-control/ui/frontend/shared/api-path.js';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';

function required<T extends Element>(element: T | null): T {
  if (!element) throw new Error('Expected element to exist');
  return element;
}

function inputByRole(role: string, name: string): HTMLInputElement {
  return asInput(screen.getByRole(role, { name }));
}

function asInput(element: HTMLElement): HTMLInputElement {
  if (!(element instanceof HTMLInputElement)) throw new Error('Expected input control');
  return element;
}

beforeEach(() => window.history.replaceState({}, '', `/building-control/?buildingId=${buildingId}`));

let stopNavigation: (() => void) | null = null;

afterEach(() => {
  stopNavigation?.();
  stopNavigation = null;
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('contains the actual navigation drawer and pauses polls through account loss', async () => {
  let accountChecks = 0;
  const account = { userId: 'one', name: 'User', email: 'user@example.test',
    emailVerified: true, status: 'active', permissions: [] };
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const nativeInterval = window.setInterval.bind(window);
  const interval = vi.fn((callback: Parameters<typeof globalThis.setInterval>[0], delay?: number) =>
    delay === 5000 ? 42 : nativeInterval(callback, delay));
  vi.stubGlobal('setInterval', interval);
  const clear = vi.spyOn(window, 'clearInterval');
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/accounts/me') return ++accountChecks === 2 ? { status: 401, ok: false } : json(account);
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities')) return json({ mutationsAllowed: true, editorAllowed: false });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return { ok: false, status: 503 };
  }));
  render(<AccountBoundary>{() => <App showLegacyAccountNavigation={false} />}</AccountBoundary>);
  fireEvent.click(await screen.findByRole('button', { name: 'Floors & scenarios' }));
  const drawer = await screen.findByRole('dialog', { name: 'Building floors' });
  const protectedRoot = required(drawer.closest<HTMLElement>('[data-protected-content]'));
  expect(protectedRoot).not.toBeNull();
  await waitFor(() => expect(interval.mock.calls.filter(([, delay]) => delay === 5000)).toHaveLength(2));
  fireEvent.focus(window);
  await screen.findByText('Sign in to continue.');
  expect(protectedRoot.hidden).toBe(true);
  expect(screen.queryByRole('dialog', { name: 'Building floors' })).toBeNull();
  expect(clear).toHaveBeenCalledWith(42);
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByRole('dialog', { name: 'Building floors' })).toBe(drawer));
  await waitFor(() => expect(interval.mock.calls.filter(([, delay]) => delay === 5000)).toHaveLength(4));
});

it('keeps viewer reads available without an MFA prompt when editor access is unavailable', async () => {
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetcher = vi.fn(async (url: string) => {
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities'))
      return json({ role: 'editor', mutationsAllowed: true, editorAllowed: false, ownerAllowed: false });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return { ok: false, status: 503 };
  });
  vi.stubGlobal('fetch', fetcher);
  render(<App />);
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url === apiPath('/api/building-view'))).toBe(true));
  expect(fetcher.mock.calls.some(([url]) => url === apiPath('/api/building-view'))).toBe(true);
  expect(screen.queryByRole('link', { name: 'Verify with multi-factor authentication' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit design' })).toBeNull();
  expect(fetcher.mock.calls.every(([url]) => !url.includes('/building-editor'))).toBe(true);
});

it.each([true, false])('renders the control workspace landmark appropriately when embedded=%s', embedded => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 })));
  const view = render(<App embedded={embedded} showLegacyAccountNavigation={false} />);
  expect(view.container.querySelectorAll('main')).toHaveLength(embedded ? 0 : 1);
  if (embedded) expect(screen.getByRole('region', { name: 'Building Control' })).toBeTruthy();
});

it('opens a requested editor directly with a read-only load and no automatic reconciliation', async () => {
  window.history.replaceState({ example: true }, '', `/building-control/?buildingId=${buildingId}&editDesign=1&other=keep#section`);
  window.localStorage.clear();
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const design = { revision: 1, width: 20, depth: 20, floors: [
    { id: 'floor-1', number: 1, controllerId: 'controller-1', controllerX: 0, controllerZ: 0, rooms: [] }
  ] };
  let releaseBuilding!: (value: ReturnType<typeof json>) => void;
  let releaseAccess!: (value: ReturnType<typeof json>) => void;
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === `/api/building-control/buildings/${buildingId}`)
      return new Promise<ReturnType<typeof json>>(resolve => { releaseBuilding = resolve; });
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities'))
      return new Promise<ReturnType<typeof json>>(resolve => { releaseAccess = resolve; });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    if (url.includes('/building-editor')) return new Response(JSON.stringify({
      design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: []
    }), { status: 200 });
    return new Response('Unavailable', { status: 503 });
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingSiteBoundary currentSite="control">{() => <App />}</BuildingSiteBoundary>);
  expect(fetcher.mock.calls.every(([url]) => !url.includes('/building-editor'))).toBe(true);
  await act(async () => { releaseBuilding(json({ id: buildingId, name: 'Selected building' })); });
  const siteHeading = await screen.findByRole('heading', { name: 'Selected building', level: 1 });
  await waitFor(() => expect(releaseAccess).toBeDefined());
  expect(screen.queryByRole('heading', { name: 'Edit building' })).toBeNull();
  await act(async () => { releaseAccess(json({ mutationsAllowed: true, editorAllowed: true })); });
  await screen.findByRole('button', { name: 'Save and activate' });
  expect(screen.queryByRole('link', { name: 'Verify with multi-factor authentication' })).toBeNull();
  expect(screen.getAllByRole('spinbutton').some(control => !asInput(control).disabled)).toBe(true);
  expect(screen.queryByRole('button', { name: 'Open building editor' })).toBeNull();
  expect(window.location.search).toBe(`?buildingId=${buildingId}&editDesign=1&other=keep`);
  expect(window.location.hash).toBe('#section');
  expect(window.history.state).toEqual({ example: true });
  expect(fetcher.mock.calls.some(([url, options]) => url.includes('/building-editor') && (options?.method ?? 'GET') === 'GET')).toBe(true);
  expect(fetcher.mock.calls.some(([url, options]) =>
    url.includes('/building-editor') && (options?.method ?? 'GET') !== 'GET')).toBe(false);
  expect(fetcher.mock.calls.some(([url, options]) =>
    url.endsWith('/building-editor/reconcile') && options?.method === 'POST')).toBe(false);
  expect(screen.queryByRole('button', { name: 'Floors & scenarios' })).toBeNull();
  expect(document.querySelector('.transport-chip')).toBeNull();
  expect(screen.queryByText('Choose a floor; select it again to reset the camera.')).toBeNull();
  expect(screen.queryByText(/Building status details/)).toBeNull();
  fireEvent.change(inputByRole('spinbutton', 'Building width (m)'), { target: { value: '22' } });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const exit = screen.getByRole('button', { name: 'Exit editor' });
  fireEvent.click(exit);
  expect(confirm).toHaveBeenCalledWith('Leave the editor and discard your unsaved changes?');
  expect(screen.getByRole('heading', { name: 'Edit building' })).toBeTruthy();
  expect(screen.queryByRole('main')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Floors & scenarios' })).toBeNull();
  fireEvent.click(exit);
  await waitFor(() => {
    expect(screen.queryByRole('heading', { name: 'Edit building' })).toBeNull();
    expect(screen.getByRole('main').querySelector('.canvas-panel')).not.toBeNull();
    expect(screen.getByRole('img', { name: /Interactive 3D view of the building/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Floors & scenarios' })).toBeTruthy();
    expect(screen.getByText('MQTT connected')).toBeTruthy();
    expect(screen.getByText('Choose a floor; select it again to reset the camera.')).toBeTruthy();
    expect(screen.getByText(/Building status details/)).toBeTruthy();
    expect(document.activeElement).toBe(siteHeading);
  });
  expect(window.location.search).toBe(`?buildingId=${buildingId}&other=keep`);
  expect(fetcher.mock.calls.some(([url, options]) =>
    url.includes('/building-editor') && (options?.method ?? 'GET') !== 'GET')).toBe(false);
});

it('tracks editor entry and exit through same-path SPA navigation and popstate', async () => {
  stopNavigation = installNavigation();
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const design = { revision: 1, width: 20, depth: 20, floors: [
    { id: 'floor-1', number: 1, controllerId: 'controller-1', controllerX: 0, controllerZ: 0, rooms: [] }
  ] };
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `/api/building-control/buildings/${buildingId}`)
      return json({ id: buildingId, name: 'Selected building' });
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities')) return json({ role: 'editor', editorAllowed: true, mutationsAllowed: true });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    if (url === apiPath('/api/building-design-status'))
      return json({ savedRevision: 1, runningRevision: 1, activationStatus: 'active' });
    if (url.includes('/building-editor')) return new Response(JSON.stringify({
      design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: []
    }), { status: 200 });
    return new Response('Unavailable', { status: 503 });
  }));
  render(<BuildingSiteBoundary currentSite="control">{() =>
    <App showLegacyAccountNavigation={false} />}</BuildingSiteBoundary>);
  const siteHeading = await screen.findByRole('heading', { name: 'Selected building', level: 1 });
  expect(screen.getByRole('main').querySelector('.canvas-panel')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Floors & scenarios' }));
  await screen.findByRole('dialog', { name: 'Building floors' });

  expect(navigate(`/building-control/?buildingId=${buildingId}&editDesign=1`)).toBe(true);
  await screen.findByRole('button', { name: 'Save and activate' });
  expect(screen.queryByRole('main')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Floors & scenarios' })).toBeNull();
  expect(document.querySelector('.transport-chip')).toBeNull();
  expect(document.querySelector('.header-details')).toBeNull();
  expect(screen.queryByText(/Building status details/)).toBeNull();
  expect(window.location.search).toBe(`?buildingId=${buildingId}&editDesign=1`);

  expect(navigate(`/building-control/?buildingId=${buildingId}&editDesign=1&step=first`)).toBe(true);
  expect(navigate(`/building-control/?buildingId=${buildingId}&editDesign=1&step=second`)).toBe(true);
  const width = inputByRole('spinbutton', 'Building width (m)');
  fireEvent.change(width, { target: { value: '22' } });
  const confirm = vi.spyOn(window, 'confirm');
  confirm.mockReturnValueOnce(false);
  window.history.back();
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  await waitFor(() => expect(window.location.search).toContain('step=second'));
  expect(screen.getByRole('heading', { name: 'Edit building' })).toBeTruthy();
  expect(width.value).toBe('22');

  confirm.mockReturnValueOnce(true);
  window.history.back();
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(window.location.search).toContain('step=first'));
  confirm.mockReturnValueOnce(false);
  window.history.forward();
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(window.location.search).toContain('step=first'));
  confirm.mockReturnValueOnce(true);
  window.history.forward();
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(4));
  await waitFor(() => expect(window.location.search).toContain('step=second'));
  expect(width.value).toBe('22');

  const viewerUrl = `/building-control/?buildingId=${buildingId}`;
  confirm.mockReturnValueOnce(false).mockReturnValueOnce(true);
  expect(navigate(viewerUrl)).toBe(false);
  expect(window.location.search).toBe(`?buildingId=${buildingId}&editDesign=1&step=second`);
  expect(confirm).toHaveBeenCalledTimes(5);
  expect(screen.getByRole('heading', { name: 'Edit building' })).toBeTruthy();
  expect(screen.queryByRole('main')).toBeNull();
  expect(width.value).toBe('22');
  expect(screen.queryByRole('dialog', { name: 'Building floors' })).toBeNull();

  expect(navigate(viewerUrl)).toBe(true);
  await waitFor(() => {
    expect(screen.getByRole('main').querySelector('.canvas-panel')).not.toBeNull();
    expect(document.activeElement).toBe(siteHeading);
  });
  expect(confirm).toHaveBeenCalledTimes(6);
  expect(screen.queryByRole('dialog', { name: 'Building floors' })).toBeNull();

  const back = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
  window.history.back();
  await back;
  await screen.findByRole('button', { name: 'Save and activate' });
  expect(screen.queryByRole('main')).toBeNull();
  const forward = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
  window.history.forward();
  await forward;
  await waitFor(() => {
    expect(screen.getByRole('main').querySelector('.canvas-panel')).not.toBeNull();
    expect(document.activeElement).toBe(siteHeading);
  });
  await new Promise<void>(resolve => window.setTimeout(resolve, 25));
  expect(window.location.search).toBe(`?buildingId=${buildingId}`);
});

it('returns from a failed direct editor load to the live viewer', async () => {
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetcher = vi.fn(async (url: string, _options?: RequestInit) => {
    if (url === `/api/building-control/buildings/${buildingId}`)
      return json({ id: buildingId, name: 'Selected building' });
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities')) return json({ role: 'editor', editorAllowed: true, mutationsAllowed: true });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    if (url === apiPath('/api/building-design-status'))
      return json({ savedRevision: 1, runningRevision: 1, activationStatus: 'active' });
    if (url.includes('/building-editor')) return new Response('Editor unavailable', { status: 503 });
    return new Response('Unavailable', { status: 503 });
  });
  vi.stubGlobal('fetch', fetcher);
  window.history.replaceState({}, '', `/building-control/?buildingId=${buildingId}&editDesign=1`);
  render(<BuildingSiteBoundary currentSite="control">{() =>
    <App showLegacyAccountNavigation={false} />}</BuildingSiteBoundary>);
  const siteHeading = await screen.findByRole('heading', { name: 'Selected building', level: 1 });
  expect(await screen.findByText(/Editor unavailable/)).toBeTruthy();
  expect(fetcher.mock.calls.some(([url, options]) =>
    url.includes('/building-editor') && (options?.method ?? 'GET') === 'GET')).toBe(true);
  const returnToSimulator = await screen.findByRole('button', { name: 'Return to simulator' });
  await waitFor(() => expect(returnToSimulator.matches(':disabled')).toBe(false));
  fireEvent.click(returnToSimulator);
  await waitFor(() => {
    expect(screen.getByRole('main').querySelector('.canvas-panel')).not.toBeNull();
    expect(screen.getByRole('img', { name: /Interactive 3D view of the building/ })).toBeTruthy();
    expect(document.activeElement).toBe(siteHeading);
  });
  expect(fetcher.mock.calls.every(([, options]) => options?.method !== 'POST')).toBe(true);
});

it('denies a direct editor route to a viewer without editor access', async () => {
  window.history.replaceState({}, '', `/building-control/?buildingId=${buildingId}&editDesign=1`);
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetcher = vi.fn(async (url: string) => {
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities')) return json({ role: 'viewer', mutationsAllowed: true, editorAllowed: false });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return new Response('Unavailable', { status: 503 });
  });
  vi.stubGlobal('fetch', fetcher);
  render(<App />);
  await waitFor(() => expect(document.querySelector('#editor-access-notice')?.textContent).toBeTruthy());
  expect(screen.queryByRole('heading', { name: 'Edit building' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Save and activate' })).toBeNull();
  expect(fetcher.mock.calls.every(([url]) => !url.includes('/building-editor'))).toBe(true);
  expect(screen.queryByRole('main')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Floors & scenarios' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  expect(new URLSearchParams(window.location.search).has('editDesign')).toBe(false);
  expect(screen.getByRole('main').querySelector('.canvas-panel')).not.toBeNull();
  expect(screen.getByRole('img', { name: /Interactive 3D view of the building/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Floors & scenarios' })).toBeTruthy();
  expect(fetcher.mock.calls.every(([url]) => !url.includes('/building-editor'))).toBe(true);
});

it('keeps an unrelated building-state failure visible without an MFA prompt', async () => {
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === apiPath('/api/capabilities')) return json({ role: 'editor', mutationsAllowed: true, editorAllowed: false });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return new Response('Unavailable', { status: 503 });
  }));
  render(<App />);
  await screen.findByText(/Unable to load building state/);
  expect(screen.queryByRole('link', { name: 'Verify with multi-factor authentication' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit design' })).toBeNull();
  expect(await screen.findByText(/Unable to load building state/)).toBeTruthy();
});

it('uses a subordinate site heading in composed mode', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => new Response('Unavailable', { status: 503 })));
  render(<App showLegacyAccountNavigation={false} />);
  expect(screen.getByRole('heading', { name: 'Building Control', level: 2 })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Building Control', level: 1 })).toBeNull();
});

it('places the editor and transport status in the selected building header', async () => {
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `/api/building-control/buildings/${buildingId}`) return json({ id: buildingId, name: 'North Campus' });
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities')) return json({ mutationsAllowed: true, editorAllowed: true });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return new Response('Unavailable', { status: 503 });
  }));
  render(<BuildingSiteBoundary currentSite="control">{() =>
    <App showLegacyAccountNavigation={false} />}</BuildingSiteBoundary>);
  const heading = await screen.findByRole('heading', { name: 'North Campus', level: 1 });
  const header = required(heading.closest('header'));
  expect(within(header).getByText('Building Control · Simulated connection')).toBeTruthy();
  expect(within(header).queryByRole('button', { name: 'Edit design' })).toBeNull();
  expect(within(header).getByRole('link', { name: 'Open Lighting Instrumentation' })).toBeTruthy();
  expect(await within(header).findByText('MQTT connected')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Building Control' })).toBeNull();
});

it('does not transfer a pending edit request to a different selected building', async () => {
  const otherBuilding = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  window.history.replaceState({}, '', `/building-control/?buildingId=${buildingId}&editDesign=1`);
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetcher = vi.fn(async (url: string) => {
    if (url === `/api/building-control/buildings/${buildingId}`) return json({ id: buildingId, name: 'First building' });
    if (url === `/api/building-control/buildings/${otherBuilding}`) return json({ id: otherBuilding, name: 'Other building' });
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities'))
      return json({ mutationsAllowed: true, editorAllowed: url.includes(otherBuilding) });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return { ok: false, status: 503 };
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingSiteBoundary currentSite="control">{() => <App />}</BuildingSiteBoundary>);
  await screen.findByText('First building');
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url.endsWith('/capabilities'))).toBe(true));
  act(() => setBuildingSelection(otherBuilding));
  await screen.findByText('Other building');
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url.includes(otherBuilding) && url.endsWith('/capabilities'))).toBe(true));
  expect(window.location.search).toBe(`?buildingId=${otherBuilding}`);
  expect(screen.queryByRole('heading', { name: 'Edit building' })).toBeNull();
  expect(fetcher.mock.calls.every(([url]) => !url.includes('/building-editor'))).toBe(true);
});

it('preserves a direct editor destination across Back and Forward between buildings', async () => {
  const otherBuilding = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const design = { revision: 1, width: 20, depth: 20, floors: [
    { id: 'floor-1', number: 1, controllerId: 'controller-1', controllerX: 0, controllerZ: 0, rooms: [] }
  ] };
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetcher = vi.fn(async (url: string) => {
    if (url === `/api/building-control/buildings/${buildingId}`)
      return json({ id: buildingId, name: 'First building' });
    if (url === `/api/building-control/buildings/${otherBuilding}`)
      return json({ id: otherBuilding, name: 'Other building' });
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities'))
      return json({ role: 'editor', editorAllowed: true, mutationsAllowed: true });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    if (url === apiPath('/api/building-design-status'))
      return json({ savedRevision: 1, runningRevision: 1, activationStatus: 'active' });
    if (url.includes('/building-editor')) return new Response(JSON.stringify({
      design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: []
    }), { status: 200 });
    return new Response('Unavailable', { status: 503 });
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingSiteBoundary currentSite="control">{() =>
    <App showLegacyAccountNavigation={false} />}</BuildingSiteBoundary>);
  await screen.findByRole('heading', { name: 'First building', level: 1 });
  const editorUrl = `/building-control/?buildingId=${otherBuilding}&editDesign=1`;
  expect(navigate(editorUrl)).toBe(true);
  await screen.findByRole('heading', { name: 'Other building', level: 1 });
  await screen.findByRole('button', { name: 'Save and activate' });
  expect(window.location.search).toBe(`?buildingId=${otherBuilding}&editDesign=1`);

  const back = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
  window.history.back();
  await back;
  await waitFor(() => expect(screen.getByRole('heading', { name: 'First building', level: 1 })).toBeTruthy());
  expect(screen.getByRole('main').querySelector('.canvas-panel')).not.toBeNull();
  expect(screen.queryByRole('button', { name: 'Save and activate' })).toBeNull();
  expect(window.location.search).toBe(`?buildingId=${buildingId}`);

  const forward = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
  window.history.forward();
  await forward;
  await screen.findByRole('heading', { name: 'Other building', level: 1 });
  await screen.findByRole('button', { name: 'Save and activate' });
  expect(window.location.search).toBe(`?buildingId=${otherBuilding}&editDesign=1`);
  expect(fetcher.mock.calls.some(([url]) => url.includes(`/buildings/${buildingId}/building-editor`))).toBe(false);
});

it('does not request the editor for an unavailable building', async () => {
  window.history.replaceState({}, '', `/building-control/?buildingId=${buildingId}&editDesign=1`);
  const fetcher = vi.fn(async () => ({ ok: false, status: 404 }));
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingSiteBoundary currentSite="control">{() => <App />}</BuildingSiteBoundary>);
  await screen.findByText(/This building is unavailable/);
  expect(fetcher.mock.calls).toHaveLength(1);
  expect(window.location.search).toBe(`?buildingId=${buildingId}&editDesign=1`);
});

it.each(['', '&editDesign=0', '&editDesign=true'])('keeps the viewer route out of the editor without editDesign=1 (%s)', async query => {
  window.history.replaceState({}, '', `/building-control/?buildingId=${buildingId}${query}`);
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetcher = vi.fn(async (url: string) => {
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities')) return json({ mutationsAllowed: true, editorAllowed: true });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return { ok: false, status: 503 };
  });
  vi.stubGlobal('fetch', fetcher);
  render(<App />);
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url === apiPath('/api/building-view'))).toBe(true));
  expect(screen.queryByRole('button', { name: 'Edit design' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Edit building' })).toBeNull();
  expect(fetcher.mock.calls.every(([url]) => !url.includes('/building-editor'))).toBe(true);
});

it('retains a stale snapshot on transient errors but hides it on building access loss', async () => {
  const controller = { id: 'private-controller', floor: 1, status: 'Healthy', lastSeen: '', revision: 1, rooms: [], faults: [] };
  let status = 200;
  const polls: Array<() => void> = [];
  vi.stubGlobal('setInterval', (callback: () => void, delay: number) => {
    if (delay === 5000) polls.push(callback);
    return polls.length;
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `/api/building-control/buildings/${buildingId}`)
      return { ok: true, status: 200, json: async () => ({ id: buildingId, name: 'Private building' }) };
    if (url === apiPath('/api/building-view'))
      return { ok: status === 200, status, json: async () => ({ design: null, controllers: [controller] }) };
    if (url === apiPath('/api/capabilities'))
      return { ok: true, status: 200, json: async () => ({ mutationsAllowed: true, editorAllowed: false }) };
    if (url === apiPath('/api/status'))
      return { ok: true, status: 200, json: async () => ({ mqttConnected: true }) };
    return { ok: false, status: 503 };
  }));
  render(<BuildingSiteBoundary currentSite="control">{() => <App />}</BuildingSiteBoundary>);
  await screen.findByText('0/0 rooms occupied');
  const root = required(screen.getByRole('heading', { name: 'Private building' }).closest<HTMLElement>('[data-protected-content]'));
  status = 503;
  await act(async () => { polls[0]?.(); });
  expect(await screen.findByText(/Showing the last full snapshot/)).toBeTruthy();
  expect(root.hidden).toBe(false);
  status = 404;
  await act(async () => { polls[0]?.(); });
  expect(await screen.findByText(/This building is unavailable/)).toBeTruthy();
  expect(root.hidden).toBe(true);
  expect(screen.queryByRole('heading', { name: 'Private building' })).toBeNull();
});

it('refreshes capabilities after building recovery without exposing viewer editor controls', async () => {
  let capabilities = 0;
  let release!: (value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void;
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetcher = vi.fn(async (url: string) => {
    if (url === `/api/building-control/buildings/${buildingId}`)
      return { ok: true, status: 200, json: async () => ({ id: buildingId, name: 'Private building' }) };
    if (url === apiPath('/api/building-view'))
      return { ok: true, status: 200, json: async () => ({ design: null, controllers: [] }) };
    if (url === apiPath('/api/capabilities')) {
      if (++capabilities === 1)
        return { ok: true, status: 200, json: async () => ({ mutationsAllowed: true, editorAllowed: true }) };
      return new Promise(resolve => { release = resolve; });
    }
    if (url === apiPath('/api/status'))
      return { ok: true, status: 200, json: async () => ({ mqttConnected: true }) };
    return { ok: false, status: 503 };
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingSiteBoundary currentSite="control">{() => <App />}</BuildingSiteBoundary>);
  await screen.findByText('Private building');
  act(() => signalBuildingUnavailable(buildingId));
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(capabilities).toBe(2));
  expect(screen.queryByRole('button', { name: 'Edit design' })).toBeNull();
  await act(async () => { release({ ok: true, status: 200, json: async () => ({ mutationsAllowed: false, editorAllowed: false }) }); });
  expect(screen.queryByRole('button', { name: 'Edit design' })).toBeNull();
  expect(fetcher.mock.calls.every(([url]) => !url.includes('/building-editor'))).toBe(true);
});

it('shows a concise building status with expandable diagnostics', async () => {
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities')) return json({ mutationsAllowed: true, editorAllowed: false });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    if (url === apiPath('/api/building-design-status')) return json({
      savedRevision: 2, runningRevision: 2, activationStatus: 'active',
      pendingCleanup: 0, failedCleanup: 1, completedCleanup: 0
    });
    return { ok: false, status: 503 };
  }));
  render(<App />);
  expect(screen.getByRole('link', { name: 'Buildings' }).getAttribute('href')).toBe('/');
  expect(await screen.findByText('Building active · controller cleanup needs attention')).toBeTruthy();
  const details = required(screen.getByText(/Building status details/).closest<HTMLDetailsElement>('details'));
  expect(details.open).toBe(false);
  expect(within(details).getByText(/saved revision 2/)).toBeTruthy();
  fireEvent.click(screen.getByText(/Building status details/));
  expect(details.open).toBe(true);
});

it('distinguishes initial loading from an unavailable building state', async () => {
  let rejectBuilding!: (reason: unknown) => void;
  const building = new Promise<never>((_, reject) => { rejectBuilding = reject; });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === apiPath('/api/building-view')) return building;
    if (url === apiPath('/api/capabilities')) return Promise.resolve({ ok: true, json: async () => ({ mutationsAllowed: true, editorAllowed: false }) });
    if (url === apiPath('/api/status')) return Promise.resolve({ ok: true, json: async () => ({ mqttConnected: false }) });
    return Promise.resolve({ ok: false, status: 503 });
  }));
  render(<App />);
  expect(screen.queryByRole('button', { name: 'Edit design' })).toBeNull();
  expect(screen.getByRole('navigation', { name: 'Building floors' })).toBeTruthy();
  expect(screen.getByRole('group', { name: 'Scenarios' })).toBeTruthy();
  expect(screen.getAllByText('Loading floors...').length).toBeGreaterThan(0);
  await act(async () => { rejectBuilding(new Error('Network unavailable')); });
  expect(await screen.findByText('Unable to load building state: Network unavailable')).toBeTruthy();
  expect(screen.queryByText('Loading floors...')).toBeNull();
  expect(screen.getAllByText(/floor.*unavailable/i).length).toBeGreaterThan(0);
});

it('distinguishes an expired sign-in from an unavailable Building Control API', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/auth/session') return { ok: true, json: async () => ({ authenticated: false }) };
    if (url.startsWith('/api/')) return { ok: false, status: 401 };
    return { ok: false, status: 503 };
  }));

  render(<App />);

  await waitFor(() => expect(required(document.querySelector<HTMLElement>('.transport-chip')).textContent)
    .toContain('Your sign-in is required or has expired.'));
  expect(required(document.querySelector<HTMLElement>('.authentication-required')).textContent)
    .toContain('Your sign-in is required or has expired.');
  expect(screen.getAllByRole('link', { name: 'Sign in' }).length).toBeGreaterThan(0);
  expect(screen.queryByText(/Unable to load building state:/)).toBeNull();
});

it('clears the expired-session notice when a protected request recovers in another tab', async () => {
  let signedIn = false;
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/auth/session')
      return { ok: true, status: 200, json: async () => ({ authenticated: signedIn }) };
    if (url === '/api/recovered' && signedIn) return { ok: true, status: 200 };
    if (url.startsWith('/api/')) return { ok: false, status: 401 };
    return { ok: false, status: 503 };
  }));
  render(<App />);

  await waitFor(() => expect(document.querySelector<HTMLElement>('.authentication-required')?.textContent)
    .toContain('Your sign-in is required or has expired.'));
  signedIn = true;
  await act(async () => { await fetchWithAuthentication('/api/recovered'); });

  await waitFor(() => expect(document.querySelector('.authentication-required')).toBeNull());
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
});

it('opens navigation, selects a floor, and restores focus when dismissed', async () => {
  const controller = {
    id: 'controller-1', floor: 1, status: 'Healthy', lastSeen: '2026-01-01T00:00:00Z',
    revision: 1, rooms: [], faults: []
  };
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  let desktopChange!: () => void;
  const desktop = {
    matches: false,
    addEventListener(_type: string, listener: () => void) { desktopChange = listener; },
    removeEventListener() {}
  };
  vi.stubGlobal('matchMedia', (query: string) => query.includes('min-width')
    ? desktop : { matches: false, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [controller] });
    if (url === apiPath('/api/capabilities')) return json({ mutationsAllowed: true, editorAllowed: false });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return { ok: false, status: 503 };
  }));
  render(<App />);
  await screen.findByText('0/0 rooms occupied');
  const trigger = screen.getByRole('button', { name: 'Floors & scenarios' });
  trigger.focus();
  fireEvent.click(trigger);
  const drawer = await screen.findByRole('dialog', { name: 'Building floors' });
  fireEvent.click(within(drawer).getByRole('button', { name: 'All floors' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Building floors' })).toBeNull());
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);
  expect(screen.getByRole('button', { name: 'All floors' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(trigger);
  await screen.findByRole('dialog', { name: 'Building floors' });
  trigger.style.display = 'none';
  desktop.matches = true;
  act(() => desktopChange());
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Building floors' })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'All floors' })));
});

it('keeps the viewer header free of editor actions while retaining the viewer page', async () => {
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities')) return json({ mutationsAllowed: true, editorAllowed: true });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return { ok: false, status: 503 };
  }));
  render(<App />);
  const heading = screen.getByRole('heading', { name: 'Building Control' });
  expect(within(required(heading.parentElement)).getByText('Connection: Simulated')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit design' })).toBeNull();
  expect(screen.getByRole('main')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Edit building' })).toBeNull();
});

it('focuses desktop navigation after resizing when no floors are available', async () => {
  let desktopChange!: () => void;
  const desktop = {
    matches: false,
    addEventListener(_type: string, listener: () => void) { desktopChange = listener; },
    removeEventListener() {}
  };
  vi.stubGlobal('matchMedia', (query: string) => query.includes('min-width')
    ? desktop : { matches: false, addEventListener() {}, removeEventListener() {} });
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [] });
    if (url === apiPath('/api/capabilities')) return json({ mutationsAllowed: true, editorAllowed: false });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return { ok: false, status: 503 };
  }));
  render(<App />);
  const trigger = screen.getByRole('button', { name: 'Floors & scenarios' });
  fireEvent.click(trigger);
  await screen.findByRole('dialog', { name: 'Building floors' });
  trigger.style.display = 'none';
  desktop.matches = true;
  act(() => desktopChange());
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Building floors' })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('navigation', { name: 'Building floors' }).parentElement));
});

it('retains the authoritative room state after a failed mutation and applies the successful retry', async () => {
  const room = {
    id: 'floor-1-office', name: 'Office', controllerId: 'controller-1', sensorId: 'sensor-1',
    sensorTriggered: false, presence: false, lightStrips: []
  };
  const controller = {
    id: 'controller-1', floor: 1, status: 'Healthy', lastSeen: '2026-01-01T00:00:00Z',
    revision: 1, rooms: [room], faults: []
  };
  const updated = { ...controller, revision: 2, rooms: [{ ...room, presence: true, sensorTriggered: true }] };
  let attempts = 0;
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const fetcher = vi.fn(async (url: string) => {
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [controller] });
    if (url === apiPath('/api/capabilities')) return json({ mutationsAllowed: true, editorAllowed: false });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    if (url === apiPath('/api/rooms/floor-1-office/sensor/trigger')) {
      attempts++;
      return attempts === 1
        ? { ok: false, status: 503, text: async () => 'Sensor unavailable' }
        : json(updated);
    }
    return { ok: false, status: 503 };
  });

  vi.stubGlobal('fetch', fetcher);
  render(<App />);
  const inspector = await screen.findByRole('region', { name: 'Room controls' });
  const presence = asInput(within(inspector).getByRole('checkbox', { name: 'Presence' }));
  await act(async () => {});
  expect(presence.disabled).toBe(false);
  fireEvent.click(presence);
  expect(await within(inspector).findByText(/Sensor unavailable/)).toBeTruthy();
  expect(presence.checked).toBe(false);
  fireEvent.click(presence);
  await screen.findByText('1/1 rooms occupied');
  expect(presence.checked).toBe(true);
  expect(within(inspector).queryByText(/Sensor unavailable/)).toBeNull();
  expect(fetcher.mock.calls.filter(([url]) => url === apiPath('/api/building-view'))).toHaveLength(1);
});

it('distinguishes sensor faults with duplicate room names and preserves unknown target IDs', async () => {
  const rooms = ['Office', 'Office'].map((name, index) => ({
    id: `floor-1-room-${index}`, name, controllerId: 'controller-1', sensorId: `sensor-${index}`,
    sensorTriggered: false, presence: false, lightStrips: []
  }));
  const controller = {
    id: 'controller-1', floor: 1, status: 'Faulted', lastSeen: '2026-01-01T00:00:00Z', revision: 1, rooms,
    faults: [
      { id: 'fault-1', scope: 'sensor', targetId: 'sensor-0', description: 'Simulated sensor fault' },
      { id: 'fault-2', scope: 'sensor', targetId: 'sensor-1', description: 'Simulated sensor fault' },
      { id: 'fault-3', scope: 'sensor', targetId: 'unknown-sensor', description: 'Unknown sensor' }
    ]
  };
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === apiPath('/api/building-view')) return json({ design: null, controllers: [controller] });
    if (url === apiPath('/api/capabilities')) return json({ mutationsAllowed: true, editorAllowed: false });
    if (url === apiPath('/api/status')) return json({ mqttConnected: true });
    return { ok: false, status: 503 };
  }));
  render(<App />);
  fireEvent.click(screen.getByText('Accessible controls'));
  expect(await screen.findByRole('button', { name: 'Clear fault fault-1 for Floor 1 — Office sensor (sensor-0)' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Clear fault fault-2 for Floor 1 — Office sensor (sensor-1)' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Clear fault fault-3 for unknown-sensor' })).toBeTruthy();
});
