import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccountBoundary, loginHref, useAccountTheme } from '../../../src/shared/frontend/account';
import type { Account } from '../../../src/shared/frontend/account';
import { BuildingSiteBoundary } from '../../../src/shared/frontend/building-site';
import { signalBuildingUnavailable } from '../../../src/shared/frontend/building-selection';
import { Dashboard } from '../../../src/shell/ui/frontend/dashboard';
import { Users } from '../../../src/shell/ui/frontend/users';
import { SiteHost } from '../../../src/shell/ui/frontend/site-host';
import { createRoot } from 'react-dom/client';
import { text } from '../../../src/shared/frontend/localization.en';
import { useNavigationGuard } from '../../../src/shared/frontend/navigation';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Drawer, Menu, MenuItem, ThemeProvider, createTheme } from '@mui/material';

vi.mock('../../../src/shell/ui/frontend/building-map-cesium.js', () => ({
  createBuildingMap: () => ({
    setBuildings() {}, setLocationPicker() {}, setLocationPreview() {}, getView() {}, resize() {}, destroy() {},
    start(ready: () => void) { ready(); }
  })
}));

interface UserFixture {
  userId: string;
  name: string;
  email: string;
  emailVerified: boolean;
  status: string;
}

interface FetchResponseFixture {
  status: number;
  ok: boolean;
  json?: () => Promise<unknown>;
}

type FetchMock = (url: string, options?: RequestInit) => Promise<FetchResponseFixture>;

const profile: Account = {
  userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
  emailVerified: true, status: 'active', permissions: ['simulator:read', 'accounts:admin']
};
const user: UserFixture = {
  userId: 'user-2', name: 'A User', email: 'user@example.test', emailVerified: false, status: 'active'
};
const overlayTheme = createTheme({ palette: { mode: 'dark' } });
const response = (status: number, data: unknown = {}): FetchResponseFixture => ({
  status, ok: status >= 200 && status < 300, json: async () => data
});
const page = (users: UserFixture[]) => ({ users, offset: 0, limit: 50, total: users.length });

function fetchMock(implementation: FetchMock) {
  return vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png',
        attributionText: 'Example maps contributors', attributionUrl: 'https://tiles.example.test/credits' });
    if (url.startsWith('/api/building-control/invitations?'))
      return response(200, []);
    const result = await implementation(url, options);
    if (url === '/api/building-control/buildings' && options?.method !== 'POST' && result.ok) {
      const body = await result.json?.();
      if (Array.isArray(body)) return response(result.status, body.map(building =>
        building && typeof building === 'object'
          ? { latitude: null, longitude: null, role: 'viewer', detailsRevision: '1', ...building }
          : building));
    }
    return result;
  });
}

function required<T extends Element>(element: T | null): T {
  if (!element) throw new Error('Expected element to exist');
  return element;
}

function input(element: HTMLElement): HTMLInputElement {
  if (!(element instanceof HTMLInputElement)) throw new Error('Expected input control');
  return element;
}

function inputByLabelText(name: string): HTMLInputElement {
  return input(screen.getByLabelText(name));
}

function requiredCall<T extends readonly unknown[]>(call: T | undefined): T {
  if (!call) throw new Error('Expected request call');
  return call;
}

function csrfToken(options: RequestInit): string | null {
  return new Headers(options.headers).get('X-CSRF');
}

function requestBody(options: RequestInit): string {
  if (typeof options.body !== 'string') throw new Error('Expected string request body');
  return options.body;
}

function mockPopup() {
  const replace = vi.fn((_url: string) => {});
  const close = vi.fn(() => {});
  const popup = Object.create(window);
  Object.defineProperty(popup, 'opener', { value: window, writable: true, configurable: true });
  Object.defineProperty(popup, 'closed', { value: false, configurable: true });
  Object.defineProperty(popup, 'location', { value: { replace } });
  Object.defineProperty(popup, 'close', { value: close });
  vi.spyOn(window, 'open').mockReturnValue(popup);
  return { replace, close };
}

function signOutFromMenu() {
  fireEvent.click(screen.getByRole('button', { name: text.accountMenu }));
  fireEvent.click(screen.getByRole('menuitem', { name: text.signOut }));
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  window.localStorage.setItem('devices.map-choice.v1', JSON.stringify({ kind: 'list' }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

it('keeps recovery focus outlines distinguishable against both site backgrounds', () => {
  const css = readFileSync(resolve('src', 'shared', 'frontend', 'building-site.css'), 'utf8');
  const light = css.match(/\.building-selection-state :focus-visible\s*\{\s*outline:\s*3px solid\s*(#[0-9a-f]{6})/i)?.[1];
  const background = css.match(/\.building-selection-state\s*\{[^}]*background:\s*(#[0-9a-f]{6})/i)?.[1];
  const luminance = (color: string) => {
    const components = [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16) / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return components.reduce((total, value, index) => total + value * [0.2126, 0.7152, 0.0722][index]!, 0);
  };
  const contrast = (foreground: string | undefined, background: string | undefined) => {
    if (!foreground || !background) throw new Error('Expected focus and background colors');
    const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (values[0]! + 0.05) / (values[1]! + 0.05);
  };
  expect(contrast(light, background)).toBeGreaterThanOrEqual(3);
});

it('shows loading, then a signed-out sign-in action', async () => {
  let resolve!: (response: FetchResponseFixture) => void;
  const pending = new Promise<FetchResponseFixture>(done => { resolve = done; });
  vi.stubGlobal('fetch', fetchMock(() => pending));
  render(<AccountBoundary>{account => <Dashboard account={account} />}</AccountBoundary>);
  expect(screen.getByRole('status').textContent).toContain('Loading your account');
  await act(async () => { resolve(response(401)); });
  expect(screen.getByText('Sign in to continue.')).toBeTruthy();
  expect(screen.getAllByRole('link', { name: 'Sign in' })[0].getAttribute('href')).toContain('/auth/login?returnUrl=');
  expect(screen.queryByRole('heading', { name: 'Lighting Instrumentation' })).toBeNull();
});

it('keeps popup controls visible when returning focus starts an account refresh', async () => {
  let accountReads = 0;
  let resolveRefresh!: (response: FetchResponseFixture) => void;
  const pendingRefresh = new Promise<FetchResponseFixture>(resolve => { resolveRefresh = resolve; });
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/auth/session') return response(200, { authenticated: false });
    if (url === '/api/accounts/me') {
      accountReads++;
      return accountReads === 1 ? response(401) : pendingRefresh;
    }
    return response(404);
  }));
  mockPopup();
  render(<AccountBoundary signedOutContent={() => <p>Landing content</p>}>
    {account => <Dashboard account={account} />}
  </AccountBoundary>);
  await screen.findByText('Landing content');
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));
  await screen.findByRole('button', { name: text.signInPopupCancel });

  fireEvent.focus(window);
  expect(screen.getByRole('button', { name: text.signInPopupCancel })).toBeTruthy();
  expect(screen.getByRole('button', { name: text.signInPopupReturn })).toBeTruthy();
  await act(async () => { resolveRefresh(response(401)); });
});

it('shows both sites for an authorized building without global site permissions', async () => {
  const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  vi.stubGlobal('fetch', fetchMock(async url => url === '/api/building-control/buildings'
    ? response(200, [{ id: buildingId, name: 'Main building' }])
    : response(200, { ...profile, permissions: ['accounts:admin'] })));
  render(<AccountBoundary>{account => <Dashboard account={account} />}</AccountBoundary>);
  expect((await screen.findByRole('button', { name: text.accountMenu })).textContent).toContain('Taylor');
  fireEvent.click(screen.getByRole('button', { name: text.accountMenu }));
  await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Users & access' }).getAttribute('href'))
    .toBe(`/people?buildingId=${buildingId}`));
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  expect((await screen.findByRole('link', { name: 'Building Control' })).getAttribute('href'))
    .toBe(`/building-control/?buildingId=${buildingId}`);
  expect(screen.getByRole('link', { name: 'Lighting Instrumentation' }).getAttribute('href'))
    .toBe(`/instrumentation/?buildingId=${buildingId}`);
  expect(screen.getByRole('button', { name: 'Select Main building' }).getAttribute('aria-pressed')).toBe('true');
});

it('selects a building and carries its ID to each permitted application', async () => {
  const firstId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  const secondId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
  vi.stubGlobal('fetch', fetchMock(async url => url === '/api/building-control/buildings'
    ? response(200, [{ id: secondId, name: 'West' }, { id: firstId, name: 'East' }])
    : response(200, { ...profile, permissions: ['simulator:read', 'telemetry:read'] })));
  render(<AccountBoundary>{account => <Dashboard account={account} />}</AccountBoundary>);
  await screen.findByRole('button', { name: 'Select East' });
  expect(screen.getByRole('link', { name: 'Building Control' }).getAttribute('href'))
    .toBe(`/building-control/?buildingId=${firstId}`);
  fireEvent.click(screen.getByRole('button', { name: 'Select West' }));
  expect(screen.getByRole('link', { name: 'Building Control' }).getAttribute('href'))
    .toBe(`/building-control/?buildingId=${secondId}`);
  expect(screen.getByRole('link', { name: 'Lighting Instrumentation' }).getAttribute('href'))
    .toBe(`/instrumentation/?buildingId=${secondId}`);
  expect(new URLSearchParams(window.location.search).get('buildingId')).toBe(secondId);
});

it('clears the account Home link when search removes selection without restoring the old building', async () => {
  const id = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/api/accounts/me') return response(200, profile);
    if (url === '/api/building-control/buildings')
      return response(200, [{ id, name: 'North Campus' }]);
    if (url.endsWith('/access')) return response(200, { role: 'viewer' });
    return response(200, []);
  }));
  render(<AccountBoundary>{account => <Dashboard account={account} />}</AccountBoundary>);
  await screen.findByRole('link', { name: text.control });
  expect(screen.getByRole('link', { name: text.home }).getAttribute('href')).toBe(`/?buildingId=${id}`);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'No match' } });
  await waitFor(() => expect(screen.getByRole('link', { name: text.home }).getAttribute('href')).toBe('/?buildingSelection=none'));
  expect(new URLSearchParams(window.location.search).has('buildingId')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  expect(screen.getByRole('button', { name: 'Select North Campus' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByRole('link', { name: text.control })).toBeNull();
  act(() => {
    window.history.replaceState({}, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(screen.getByRole('link', { name: text.home }).getAttribute('href')).toBe('/');
  expect(screen.queryByRole('link', { name: text.control })).toBeNull();
});

it.each([
  [403, 'Your account does not have access to this page.'],
  [503, 'Your account could not be loaded. Please try again.']
])('distinguishes account response %s', async (status, message) => {
  vi.stubGlobal('fetch', fetchMock(async () => response(status)));
  render(<AccountBoundary>{() => <p>Private content</p>}</AccountBoundary>);
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.queryByText('Private content')).toBeNull();
});

it('rejects invalid profiles and required permissions', async () => {
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, { name: 'bad' }))
    .mockResolvedValueOnce(response(200, profile));
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary permission="telemetry:read">{() => <p>Private content</p>}</AccountBoundary>);
  await screen.findByText('Your account could not be loaded. Please try again.');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Your account does not have access to this page.');
  expect(screen.queryByText('Private content')).toBeNull();
});

it('does not restore an older profile after a newer account check', async () => {
  let old!: (response: FetchResponseFixture) => void;
  const fetcher = fetchMock(async () => response(401));
  fetcher.mockImplementationOnce(() => new Promise<FetchResponseFixture>(resolve => { old = resolve; }))
    .mockResolvedValueOnce(response(401));
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary>{() => <p>Private content</p>}</AccountBoundary>);
  fireEvent.focus(window);
  await act(async () => { old(response(200, profile)); });
  await screen.findByText('Sign in to continue.');
  expect(screen.queryByText('Private content')).toBeNull();
});

it('coalesces repeated authentication events and rechecks once for newer events', async () => {
  let firstCheck!: (response: FetchResponseFixture) => void;
  let nextCheck!: (response: FetchResponseFixture) => void;
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockImplementationOnce(() => new Promise<FetchResponseFixture>(resolve => { firstCheck = resolve; }))
    .mockImplementationOnce(() => new Promise<FetchResponseFixture>(resolve => { nextCheck = resolve; }));
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary>{() => <label>Draft<input /></label>}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.focus(window);
  for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('devices:authentication-required'));
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(async () => { firstCheck(response(200, profile)); });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  await act(async () => { nextCheck(response(401)); });
  expect(await screen.findByText(text.signedOut)).toBeTruthy();
  expect(required(draft.closest<HTMLElement>('[data-protected-content]')).hidden).toBe(true);
});

it.each(['drawer', 'menu'])('contains the real MUI %s portal while account access is lost', async kind => {
  const fetcher = fetchMock(async () => response(401));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockResolvedValueOnce(response(401)).mockResolvedValueOnce(response(200, profile));
  vi.stubGlobal('fetch', fetcher);
  function PortalExample() {
    const [anchor, setAnchor] = React.useState<HTMLButtonElement | null>(null);
    const [open, setOpen] = React.useState(false);
    const theme = useAccountTheme(overlayTheme);
    return <ThemeProvider theme={theme}>
      <label>Draft<input /></label>
      <button onClick={event => { setAnchor(event.currentTarget); setOpen(true); }}>Open overlay</button>
      {kind === 'drawer'
        ? <Drawer open={open}><button>Private overlay</button></Drawer>
        : <Menu anchorEl={anchor} open={open}><MenuItem>Private overlay</MenuItem></Menu>}
    </ThemeProvider>;
  }
  render(<AccountBoundary>{() => <PortalExample />}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.change(draft, { target: { value: 'unsaved' } });
  fireEvent.click(screen.getByRole('button', { name: 'Open overlay' }));
  const overlay = await screen.findByText('Private overlay');
  expect(required(overlay.closest('[data-protected-content]'))).toBe(draft.closest('[data-protected-content]'));
  overlay.focus();
  fireEvent.focus(window);
  await screen.findByText(text.signedOut);
  expect(required(document.activeElement)).toBe(screen.getByRole('link', { name: text.title }));
  expect(screen.queryByRole(kind === 'drawer' ? 'button' : 'menuitem', { name: 'Private overlay' })).toBeNull();
  expect(required(overlay.closest<HTMLElement>('[data-protected-content]')).hidden).toBe(true);
  expect(required(overlay.closest<HTMLElement>('[data-protected-content]')).hasAttribute('inert')).toBe(true);
  const signIn = screen.getAllByRole('link', { name: text.signIn })[0];
  signIn.focus();
  expect(document.activeElement).toBe(signIn);
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByText('Private overlay')).toBe(overlay));
  expect(document.activeElement).not.toBe(overlay);
  expect(screen.getByLabelText('Draft')).toBe(draft);
  expect(draft.value).toBe('unsaved');
});

it('preserves in-progress work while rechecking an account on focus', async () => {
  let resolve!: (response: FetchResponseFixture) => void;
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockImplementationOnce(() => new Promise<FetchResponseFixture>(done => { resolve = done; }));
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary>{() => <label>Draft<input /></label>}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.change(draft, { target: { value: 'unsaved' } });
  fireEvent.focus(window);
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  expect(required(draft.closest<HTMLElement>('[data-protected-content]')).hidden).toBe(true);
  expect(required(draft.closest<HTMLElement>('[data-protected-content]')).hasAttribute('inert')).toBe(true);
  await act(async () => { resolve(response(200, profile)); });
  expect(screen.getByLabelText('Draft')).toBe(draft);
  expect(draft.value).toBe('unsaved');
});

it('restores focus after a same-account recheck only when focus stayed on the shell', async () => {
  let resolve!: (response: FetchResponseFixture) => void;
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockImplementationOnce(() => new Promise<FetchResponseFixture>(done => { resolve = done; }));
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary>{() => <label>Draft<input /></label>}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  const homeFocus = vi.spyOn(screen.getByRole('link', { name: text.title }), 'focus');
  const draftFocus = vi.spyOn(draft, 'focus');
  draft.focus();
  fireEvent.focus(window);
  expect(document.activeElement).toBe(screen.getByRole('link', { name: text.title }));
  await act(async () => { resolve(response(200, profile)); });
  expect(document.activeElement).toBe(draft);
  expect(homeFocus).toHaveBeenCalledWith({ preventScroll: true });
  expect(draftFocus).toHaveBeenLastCalledWith({ preventScroll: true });
});

it.each(['focus', 'visibilitychange'])('restores page and panel scroll after a same-account %s recheck', async event => {
  let resolve!: (response: FetchResponseFixture) => void;
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockImplementationOnce(() => new Promise<FetchResponseFixture>(done => { resolve = done; }));
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('scrollX', 12);
  vi.stubGlobal('scrollY', 850);
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation((options?: ScrollToOptions | number, y?: number) => {
    vi.stubGlobal('scrollX', typeof options === 'number' ? options : options?.left ?? 0);
    vi.stubGlobal('scrollY', typeof options === 'number' ? y ?? 0 : options?.top ?? 0);
  });
  render(<AccountBoundary>{() => <div data-testid="panel"><label>Draft<input /></label></div>}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  const panel = screen.getByTestId('panel');
  panel.scrollTop = 320; panel.scrollLeft = 24;
  if (event === 'focus') fireEvent.focus(window);
  else {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
  }
  expect(required(draft.closest<HTMLElement>('[data-protected-content]')).hidden).toBe(true);
  vi.stubGlobal('scrollX', 0); vi.stubGlobal('scrollY', 0);
  panel.scrollTop = 0; panel.scrollLeft = 0;
  fireEvent.focus(window);
  await act(async () => { resolve(response(200, profile)); });
  expect(scroll).toHaveBeenCalledWith({ left: 12, top: 850, behavior: 'instant' });
  expect(window.scrollY).toBe(850);
  expect(panel.scrollTop).toBe(320);
  expect(panel.scrollLeft).toBe(24);
});

it.each(['account change', 'permission loss', 'other permission change', 'signed out', 'failed check', 'navigation', 'user scroll'])('does not restore stale scroll after %s during an account recheck', async reason => {
  let resolve!: (response: FetchResponseFixture) => void;
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockImplementationOnce(() => new Promise<FetchResponseFixture>(done => { resolve = done; }));
  vi.stubGlobal('fetch', fetcher);
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  render(<AccountBoundary permission="simulator:read">{() => <label>Draft<input /></label>}</AccountBoundary>);
  await screen.findByLabelText('Draft');
  vi.stubGlobal('scrollY', 850);
  fireEvent.focus(window);
  vi.stubGlobal('scrollY', 0);
  if (reason === 'navigation') window.history.replaceState({}, '', '/people');
  else if (reason === 'user scroll') fireEvent.wheel(window, { deltaY: 100 });
  const result = reason === 'account change' ? { ...profile, userId: 'other-user' }
    : reason === 'permission loss' ? { ...profile, permissions: [] }
      : reason === 'other permission change' ? { ...profile, permissions: ['simulator:read'] } : profile;
  await act(async () => { resolve(response(reason === 'signed out' ? 401 : reason === 'failed check' ? 503 : 200, result)); });
  expect(scroll).not.toHaveBeenCalled();
});

it.each([null, 'Tab', 'Enter', 'PageDown'])('restores delayed content unless keyboard navigation takes over (%s)', async key => {
  let resolve!: (response: FetchResponseFixture) => void;
  let setHidden!: (hidden: boolean) => void;
  let nestedHidden = false;
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockImplementationOnce(() => new Promise<FetchResponseFixture>(done => { resolve = done; }));
  vi.stubGlobal('fetch', fetcher);
  vi.spyOn(window, 'scrollTo').mockImplementation((options?: ScrollToOptions | number) => {
    if (!nestedHidden && typeof options === 'object') vi.stubGlobal('scrollY', options.top ?? 0);
  });
  function Content() {
    const [hidden, update] = React.useState(false);
    setHidden = update;
    nestedHidden = hidden;
    return <><label>Keep<input type="checkbox" /></label>
      <div hidden={hidden}><div data-testid="panel"><label>Draft<input /></label></div></div></>;
  }
  render(<AccountBoundary>{() => <Content />}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  const panel = screen.getByTestId('panel');
  draft.focus();
  vi.stubGlobal('scrollY', 850);
  panel.scrollTop = 320;
  fireEvent.focus(window);
  act(() => { setHidden(true); });
  vi.stubGlobal('scrollY', 0);
  panel.scrollTop = 0;
  await act(async () => { resolve(response(200, profile)); });
  const home = screen.getByRole('link', { name: text.title });
  expect(document.activeElement).toBe(home);
  expect(window.scrollY).toBe(0);
  expect(panel.scrollTop).toBe(0);
  const checkbox = screen.getByRole('checkbox', { name: 'Keep' });
  if (key) {
    fireEvent.keyDown(key === 'PageDown' ? checkbox : home, { key });
    checkbox.focus();
    vi.stubGlobal('scrollY', 120);
  }
  act(() => { setHidden(false); });
  await waitFor(() => expect(document.activeElement).toBe(key ? checkbox : draft));
  expect(window.scrollY).toBe(key ? 120 : 850);
  expect(panel.scrollTop).toBe(key ? 0 : 320);
});

it('does not restore delayed focus after the user moves away and back', async () => {
  let resolve!: (response: FetchResponseFixture) => void;
  let setHidden!: (hidden: boolean) => void;
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockImplementationOnce(() => new Promise<FetchResponseFixture>(done => { resolve = done; }));
  vi.stubGlobal('fetch', fetcher);
  function Content() {
    const [hidden, update] = React.useState(false);
    setHidden = update;
    return <div hidden={hidden}><label>Draft<input /></label></div>;
  }
  render(<AccountBoundary>{() => <Content />}</AccountBoundary>);
  input(await screen.findByLabelText('Draft')).focus();
  fireEvent.focus(window);
  act(() => { setHidden(true); });
  await act(async () => { resolve(response(200, profile)); });
  const home = screen.getByRole('link', { name: text.title });
  screen.getByRole('button', { name: 'Account menu' }).focus();
  home.focus();
  await act(async () => { setHidden(false); });
  expect(document.activeElement).toBe(home);
});

it('does not restore focus when the user moves away and back during the account check', async () => {
  let resolve!: (response: FetchResponseFixture) => void;
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockImplementationOnce(() => new Promise<FetchResponseFixture>(done => { resolve = done; }));
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary>{() => <label>Draft<input /></label>}</AccountBoundary>);
  input(await screen.findByLabelText('Draft')).focus();
  fireEvent.focus(window);
  const home = screen.getByRole('link', { name: text.title });
  screen.getByRole('link', { name: text.home }).focus();
  home.focus();
  await act(async () => { resolve(response(200, profile)); });
  expect(document.activeElement).toBe(home);
});

it('hides and retains private content when a focus recheck loses permission', async () => {
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockResolvedValueOnce(response(200, { ...profile, permissions: [] }))
    .mockResolvedValueOnce(response(200, profile));
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary permission="simulator:read">{() => <label>Draft<input /></label>}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.change(draft, { target: { value: 'unsaved' } });
  fireEvent.focus(window);
  await screen.findByText('Your account does not have access to this page.');
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  expect(required(draft.closest<HTMLElement>('[data-protected-content]')).hidden).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.getByLabelText('Draft')).toBe(draft));
  expect(draft.value).toBe('unsaved');
});

it('reports local sign-out when provider logout fails', async () => {
  mockPopup();
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/api/accounts/me') return response(200, profile);
    if (url.startsWith('/auth/logout')) return response(503);
    return response(200, { authenticated: false });
  }));
  render(<AccountBoundary>{() => <p>Private content</p>}</AccountBoundary>);
  await screen.findByRole('button', { name: text.accountMenu });
  signOutFromMenu();
  await screen.findByText('Signed out of this application. Identity provider sign-out could not be completed; sign out there separately.');
  expect(required(screen.queryByText('Private content')?.closest<HTMLElement>('[data-protected-content]') ?? null).hidden).toBe(true);
});

it.each([
  [503, 'Your account could not be loaded. Please try again.'],
  [401, 'Sign in to continue.'],
  [403, 'Your account does not have access to this page.']
])('retains a draft, hidden and inert, through account response %s and recovery', async (status, message) => {
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockResolvedValueOnce(response(status))
    .mockResolvedValueOnce(response(200, profile));
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary permission="simulator:read">{() => <label>Draft<input /></label>}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.change(draft, { target: { value: 'unsaved edit' } });
  fireEvent.focus(window);
  await screen.findByText(message);
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  const protectedContent = required(draft.closest<HTMLElement>('[data-protected-content]'));
  expect(protectedContent.hidden).toBe(true);
  expect(protectedContent.hasAttribute('inert')).toBe(true);
  if (status === 401) {
    const link = screen.getAllByRole('link', { name: 'Sign in' })[0];
    expect(link.getAttribute('target')).toBeNull();
    expect(link.getAttribute('href')).toContain('/auth/login?returnUrl=');
    fireEvent.focus(window);
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  }
  await waitFor(() => expect(screen.getByLabelText('Draft')).toBe(draft));
  expect(draft.value).toBe('unsaved edit');
});

it('never mounts protected content before initial authorization', async () => {
  let resolveInitial!: (response: FetchResponseFixture) => void;
  const pending = new Promise<FetchResponseFixture>(resolve => { resolveInitial = resolve; });
  vi.stubGlobal('fetch', fetchMock(() => pending));
  const renderContent = vi.fn(() => <label>Draft<input /></label>);
  render(<AccountBoundary permission="simulator:read">{renderContent}</AccountBoundary>);
  expect(renderContent).not.toHaveBeenCalled();
  await act(async () => { resolveInitial(response(200, { ...profile, permissions: [] })); });
  expect(renderContent).not.toHaveBeenCalled();
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
});

it('remounts the protected subtree for a different account without exposing the old draft', async () => {
  const fetcher = fetchMock(async () => response(200, profile));
  fetcher.mockResolvedValueOnce(response(200, profile))
    .mockResolvedValueOnce(response(200, { ...profile, userId: 'other-user', name: 'Other User' }));
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary permission="simulator:read">{() => <label>Draft<input /></label>}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.change(draft, { target: { value: 'private draft' } });
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByRole('button', { name: text.accountMenu }).textContent).toContain('Other User'));
  await waitFor(() => expect(screen.getByLabelText('Draft')).not.toBe(draft));
  expect(inputByLabelText('Draft').value).toBe('');
  expect(draft.isConnected).toBe(false);
});

it('signs out through the provider in the same tab without requiring popups', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const replace = vi.fn(() => {
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(false);
  });
  const browserWindow = Object.create(window);
  Object.defineProperty(browserWindow, 'location', { value: {
    href: window.location.href, pathname: '/', search: '', hash: '', origin: window.location.origin, replace
  } });
  vi.stubGlobal('window', browserWindow);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  function Draft() {
    useNavigationGuard('dirty');
    return <label>Draft<input /></label>;
  }
  const loadSite = async () => ({
    contractVersion: 1,
    mount(host: HTMLElement) {
      const root = createRoot(host);
      root.render(<Draft />);
      return {
        ready: Promise.resolve(), failure: new Promise<Error>(() => {}),
        update() {}, unmount() { root.unmount(); }
      };
    }
  });
  vi.stubGlobal('fetch', fetchMock(async url => url.startsWith('/auth/logout')
    ? response(200, { logoutUrl: 'https://identity.example.test/logout' })
    : response(200, profile)));
  render(<AccountBoundary signedOutContent={() => <p>Landing content</p>}>
    {() => <SiteHost site="control" load={loadSite} />}
  </AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.change(draft, { target: { value: 'unsaved' } });
  signOutFromMenu();
  await screen.findByText('Landing content');
  expect(replace).toHaveBeenCalledWith('https://identity.example.test/logout');
  expect(open).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith(text.navigationDiscard);
  expect(draft.isConnected).toBe(false);
  expect(vi.mocked(fetch).mock.calls.some(([url]) =>
    url === '/auth/logout?returnUrl=%2F%3FsignedOut%3D1')).toBe(true);
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  expect(screen.getAllByRole('link', { name: 'Sign in' })[0].getAttribute('target')).toBeNull();
});

it.each(['dirty', 'pending'] as const)('does not revoke the session when %s work prevents sign-out', async guard => {
  vi.spyOn(window, 'confirm').mockReturnValue(false);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  const fetcher = fetchMock(async () => response(200, profile));
  vi.stubGlobal('fetch', fetcher);
  function Draft() {
    useNavigationGuard(guard);
    return <label>Draft<input defaultValue="unsaved" /></label>;
  }
  render(<AccountBoundary>{() => <Draft />}</AccountBoundary>);
  const draft = await screen.findByLabelText('Draft');
  signOutFromMenu();
  expect(screen.getByLabelText('Draft')).toBe(draft);
  expect(fetcher.mock.calls.some(([url]) => url.startsWith('/auth/logout'))).toBe(false);
});

it('shows a neutral sign-out confirmation on the landing page and consumes the return marker', async () => {
  window.history.replaceState({}, '', '/?signedOut=1');
  vi.stubGlobal('fetch', fetchMock(async () => response(401)));
  render(<AccountBoundary signedOutContent={() => <p>Landing content</p>}>
    {() => <p>Private content</p>}
  </AccountBoundary>);
  await screen.findByText('Landing content');
  expect(screen.getByRole('status').textContent).toBe(text.signOutComplete);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(window.location.search).toBe('');
  expect(screen.queryByText('Private content')).toBeNull();
});

it('does not redisplay an old sign-out confirmation after reauthentication and later session expiry', async () => {
  window.history.replaceState({}, '', '/?signedOut=1');
  let authenticated = false;
  vi.stubGlobal('fetch', fetchMock(async () => authenticated ? response(200, profile) : response(401)));
  render(<AccountBoundary>{() => <p>Private content</p>}</AccountBoundary>);
  await screen.findByText(text.signOutComplete);
  authenticated = true;
  fireEvent.focus(window);
  await screen.findByRole('button', { name: text.accountMenu });
  authenticated = false;
  fireEvent.focus(window);
  await screen.findByText(text.signedOut);
  expect(screen.queryByText(text.signOutComplete)).toBeNull();
});

it('times out a stalled logout response body and keeps the draft hidden', async () => {
  mockPopup();
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/api/accounts/me') return response(200, profile);
    if (url.startsWith('/auth/logout')) return { ok: true, status: 200, json: () => new Promise<never>(() => {}) };
    return response(200, { authenticated: false });
  }));
  render(<AccountBoundary>{() => <label>Draft<input /></label>}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.change(draft, { target: { value: 'unsaved' } });
  vi.useFakeTimers();
  signOutFromMenu();
  expect(screen.getByRole('status').textContent).toContain(text.signingOut);
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(screen.getByText(text.signedOutLocally)).toBeTruthy();
  expect(draft.value).toBe('unsaved');
});

it('times out a stalled session response body without revealing the draft', async () => {
  mockPopup();
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/api/accounts/me') return response(200, profile);
    if (url.startsWith('/auth/logout')) return response(503);
    return { ok: true, status: 200, json: () => new Promise<never>(() => {}) };
  }));
  render(<AccountBoundary>{() => <label>Draft<input /></label>}</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  vi.useFakeTimers();
  signOutFromMenu();
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(screen.getByText(text.signOutFailed)).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  expect(required(draft.closest<HTMLElement>('[data-protected-content]')).hidden).toBe(true);
});

it('rejects external sign-in return paths and preserves local MFA return paths', () => {
  expect(loginHref('//evil.test')).toBe('/auth/login?returnUrl=%2F');
  expect(loginHref('/users', true)).toBe('/auth/login?returnUrl=%2Fusers&stepUp=mfa');
});

it('keeps shell startup and no-script fallbacks synchronized with localization', () => {
  const html = readFileSync(resolve('src', 'gateway', 'wwwroot', 'index.html'), 'utf8');
  expect(html).toContain(text.loading);
  expect(html).toContain(text.javascriptRequired);
});

it('uses nested heading levels when user management is embedded', async () => {
  vi.stubGlobal('fetch', fetchMock(async () => response(200, page([]))));
  render(<Users embedded />);
  await screen.findByText('No users found.');
  expect(screen.getByRole('heading', { level: 2, name: text.usersTitle })).toBeTruthy();
  expect(screen.getByRole('heading', { level: 3, name: 'Invite to application' })).toBeTruthy();
  expect(screen.getByRole('heading', { level: 3, name: text.peopleUsers })).toBeTruthy();
});

it.each([
  { embedded: false, level: 3 },
  { embedded: true, level: 4 }
])('nests populated user names under the list heading (embedded: $embedded)', async ({ embedded, level }) => {
  vi.stubGlobal('fetch', fetchMock(async () => response(200, page([user]))));
  render(<Users embedded={embedded} />);
  expect(await screen.findByRole('heading', { name: 'A User', level })).toBeTruthy();
});

it('invites by name and email with CSRF and reloads authoritative users', async () => {
  const fetcher = fetchMock(async (url, options) => {
    if (url.endsWith('/invitations')) return response(201, {});
    return response(200, page(fetcher.mock.calls.length > 1 ? [user] : []));
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  await screen.findByText('No users found.');
  expect(screen.getByRole('heading', { name: 'Invite to application' })).toBeTruthy();
  expect(screen.getByText(/Access to other buildings is granted by their owners separately/)).toBeTruthy();
  expect((screen.getByRole('checkbox', { name: 'Can create buildings' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'A User' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText('Invitation requested. The user will receive a password-set email.');
  await screen.findByText('user@example.test');
  const [, options] = requiredCall(fetcher.mock.calls.find(([url]) => url.endsWith('/invitations')));
  expect(csrfToken(options ?? {})).toBe('1');
  expect(JSON.parse(requestBody(options ?? {}))).toEqual({
    name: 'A User', email: 'user@example.test', canCreateBuildings: true
  });
});

it('returns to the first users page and reloads after an invitation', async () => {
  let invited = false;
  const firstPage = Array.from({ length: 50 }, (_, index) =>
    ({ ...user, userId: String(index), name: `Person ${index}` }));
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url.endsWith('/invitations')) { invited = true; return response(201, {}); }
    if (url.includes('offset=50')) return response(200, { users: [user], offset: 50, limit: 50, total: 51 });
    return response(200, { users: invited ? [{ ...user, userId: 'new', name: 'New Person' }, ...firstPage.slice(0, 49)] :
      firstPage, offset: 0, limit: 50, total: invited ? 52 : 51 });
  }));
  render(<Users />);
  fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
  await screen.findByText('Users 51–51 of 51');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New Person' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'new@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  expect(await screen.findByText('New Person')).toBeTruthy();
  expect(screen.getByText('Users 1–50 of 52')).toBeTruthy();
});

it('allows an application invite to omit building-creation permission', async () => {
  const fetcher = fetchMock(async (url, options) => {
    if (url.endsWith('/invitations')) return response(201, {});
    return response(200, page([]));
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  await screen.findByText('No users found.');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'A User' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@example.test' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Can create buildings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText('Invitation requested. The user will receive a password-set email.');
  const [, options] = requiredCall(fetcher.mock.calls.find(([url]) => url.endsWith('/invitations')));
  expect(JSON.parse(requestBody(options ?? {}))).toEqual({
    name: 'A User', email: 'user@example.test', canCreateBuildings: false
  });
});

it('preserves invitation input and offers retry after provider failure', async () => {
  vi.stubGlobal('fetch', fetchMock(async url => url.endsWith('/invitations') ? response(502) : response(200, page([]))));
  render(<Users />);
  await screen.findByText('No users found.');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'A User' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'user@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText('The invitation could not be completed. Retry the same email to resume it.');
  expect(inputByLabelText('Email').value).toBe('user@example.test');
});

it('resends a pending application invitation without changing account permissions', async () => {
  const fetcher = fetchMock(async (_url, options) => options?.method === 'POST'
    ? response(202) : response(200, page([{ ...user, status: 'invited' },
      { ...user, userId: 'active-user', name: 'Active User', status: 'active' }])));
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  const resend = await screen.findByRole('button', { name: 'Resend invitation to A User' });
  expect(screen.queryByRole('button', { name: 'Resend invitation to Active User' })).toBeNull();
  resend.focus();
  fireEvent.click(resend);
  const outcome = await screen.findByText('Invitation email requested again. Delivery is not guaranteed.');
  expect(document.activeElement).toBe(outcome);
  const [url, options] = requiredCall(fetcher.mock.calls.find(([, init]) => init?.method === 'POST'));
  expect(url).toBe('/api/accounts/users/user-2/resend-invitation');
  expect(csrfToken(options ?? {})).toBe('1');
  expect(options?.body).toBeUndefined();
});

it.each([
  [429, 'urn:devices:problem:invitation-resend-rate-limited', 'Please wait at least 60 seconds between invitation emails.'],
  [409, 'urn:devices:problem:incomplete-invitation', 'The invitation is incomplete. Retry the original invitation with the same email.'],
  [409, 'urn:devices:problem:invitation-not-pending', 'This account is no longer invited. Refresh users to see its current status.'],
  [404, '', 'This account is no longer invited. Refresh users to see its current status.'],
  [502, '', 'The invitation email could not be confirmed. Wait at least 60 seconds before retrying.']
])('explains invitation resend errors without claiming success (%s)', async (status, type, message) => {
  vi.stubGlobal('fetch', fetchMock(async (_url, options) => options?.method === 'POST'
    ? response(status, { type }) : response(200, page([{ ...user, status: 'invited' }]))));
  render(<Users />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resend invitation to A User' }));
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.queryByText('Invitation email requested again. Delivery is not guaranteed.')).toBeNull();
});

it('blocks repeat resend while the request is pending and focuses the result', async () => {
  let finish!: (value: FetchResponseFixture) => void;
  const fetcher = fetchMock(async (_url, options) => options?.method === 'POST'
    ? new Promise<FetchResponseFixture>(resolve => { finish = resolve; })
    : response(200, page([{ ...user, status: 'invited' }])));
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  const resend = await screen.findByRole('button', { name: 'Resend invitation to A User' });
  fireEvent.click(resend);
  expect((resend as HTMLButtonElement).disabled).toBe(true);
  expect(document.activeElement?.textContent).toBe(text.updatingAccount);
  await act(async () => { finish(response(202)); });
  expect(document.activeElement?.textContent).toBe('Invitation email requested again. Delivery is not guaranteed.');
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
});

it('offers MFA recovery when resending is forbidden without replaying the request', async () => {
  const fetcher = fetchMock(async (_url, options) => options?.method === 'POST'
    ? response(403) : response(200, page([{ ...user, status: 'invited' }])));
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resend invitation to A User' }));
  const stepUp = await screen.findByRole('link', { name: text.stepUp });
  expect(document.activeElement).toBe(stepUp);
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
});

it('confirms disable and reloads after the server accepts revocation', async () => {
  const fetcher = fetchMock(async (url, options) => options?.method === 'POST'
    ? response(202) : response(200, page([fetcher.mock.calls.length > 1 ? { ...user, status: 'disabled' } : user])));
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  fireEvent.click(await screen.findByRole('button', { name: 'Disable A User' }));
  expect(screen.getByText('Disable this account? Its sessions will be revoked.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
  await screen.findByText('Account disabled. Session revocation has been queued.');
  await screen.findByRole('button', { name: 'Enable A User' });
  const [url, options] = requiredCall(fetcher.mock.calls.find(([, options]) => options?.method === 'POST'));
  expect(url).toBe('/api/accounts/users/user-2/disable');
  expect(csrfToken(options ?? {})).toBe('1');
});

it('reports pending revocation when enabling and does not claim success', async () => {
  vi.stubGlobal('fetch', fetchMock(async (_url, options) => options?.method === 'POST'
    ? response(503, { type: 'urn:devices:problem:session-revocation-pending' }) : response(200, page([{ ...user, status: 'disabled' }]))));
  render(<Users />);
  fireEvent.click(await screen.findByRole('button', { name: 'Enable A User' }));
  fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
  await screen.findByText('The account remains disabled while session revocation is pending. Try again later.');
  expect(screen.queryByText('Account enabled.')).toBeNull();
});

it('does not claim pending revocation for an unrelated 503', async () => {
  vi.stubGlobal('fetch', fetchMock(async (_url, options) => options?.method === 'POST'
    ? response(503, { title: 'Account status unavailable' }) : response(200, page([{ ...user, status: 'disabled' }]))));
  render(<Users />);
  fireEvent.click(await screen.findByRole('button', { name: 'Enable A User' }));
  fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
  await screen.findByText(text.actionFailed);
  expect(screen.queryByText(text.revocationPending)).toBeNull();
});

it('explains how to retry an incomplete invitation before disabling', async () => {
  vi.stubGlobal('fetch', fetchMock(async (_url, options) => options?.method === 'POST'
    ? response(409, { type: 'urn:devices:problem:incomplete-invitation' })
    : response(200, page([{ ...user, status: 'invited' }]))));
  render(<Users />);
  fireEvent.click(await screen.findByRole('button', { name: 'Disable A User' }));
  fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
  await screen.findByText(text.incompleteInvitation);
  expect(screen.getByRole('button', { name: text.sendInvite })).toBeTruthy();
  expect(screen.queryByText(text.disabled)).toBeNull();
});

it('reloads authoritative users after enabling', async () => {
  const fetcher = fetchMock(async (_url, options) => options?.method === 'POST'
    ? response(204) : response(200, page([{ ...user, status: fetcher.mock.calls.length > 1 ? 'active' : 'disabled' }])));
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  fireEvent.click(await screen.findByRole('button', { name: 'Enable A User' }));
  fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
  await screen.findByText(text.enabled);
  await screen.findByRole('button', { name: 'Disable A User' });
});

it('moves focus into confirmation and restores it on cancel', async () => {
  vi.stubGlobal('fetch', fetchMock(async () => response(200, page([user]))));
  render(<Users />);
  const trigger = await screen.findByRole('button', { name: 'Disable A User' });
  trigger.focus();
  fireEvent.click(trigger);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disable' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disable A User' }));
});

it.each([202, 503])('moves focus to the outcome after confirming an action (%s)', async status => {
  let finish!: (response: FetchResponseFixture) => void;
  vi.stubGlobal('fetch', fetchMock(async (_url, options) => options?.method === 'POST'
    ? new Promise<FetchResponseFixture>(resolve => { finish = resolve; }) : response(200, page([user]))));
  render(<Users />);
  fireEvent.click(await screen.findByRole('button', { name: 'Disable A User' }));
  fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
  expect(required(document.activeElement).textContent).toBe(text.updatingAccount);
  await act(async () => { finish(response(status)); });
  const outcome = await screen.findByText(status === 202 ? text.disableAccepted : text.actionFailed);
  expect(document.activeElement).toBe(outcome);
});

it('reloads a forbidden users list after MFA in another tab and account recovery', async () => {
  let usersCalls = 0;
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/api/accounts/me') return response(200, profile);
    usersCalls++;
    return usersCalls === 1 ? response(403) : response(200, page([user]));
  }));
  render(<AccountBoundary permission="accounts:admin">{() => <Users />}</AccountBoundary>);
  const stepUp = await screen.findByRole('link', { name: text.stepUp });
  expect(stepUp.getAttribute('target')).toBe('_blank');
  expect(stepUp.getAttribute('href')).toContain('stepUp=mfa');
  fireEvent.focus(window);
  await screen.findByText(user.email);
  expect(screen.queryByText(text.listForbidden)).toBeNull();
});

it('keeps invitations available on list errors but hides them on forbidden', async () => {
  const fetcher = fetchMock(async () => response(503));
  fetcher.mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(403));
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  await screen.findByText(text.listError);
  expect(screen.getByRole('button', { name: text.sendInvite })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: text.retry }));
  await screen.findByText(text.listForbidden);
  expect(screen.queryByRole('button', { name: text.sendInvite })).toBeNull();
});

it.each([
  [503, text.retry],
  [200, text.refresh]
])('focuses MFA recovery when user-initiated list %s becomes forbidden', async (firstStatus, buttonName) => {
  const fetcher = fetchMock(async () => response(firstStatus, page([])));
  fetcher.mockResolvedValueOnce(response(firstStatus, page([])))
    .mockResolvedValueOnce(response(403));
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  const button = await screen.findByRole('button', { name: buttonName });
  button.focus();
  fireEvent.click(button);
  const stepUp = await screen.findByRole('link', { name: text.stepUp });
  expect(required(document.activeElement)).toBe(stepUp);
});

it('focuses MFA recovery when an invitation is forbidden', async () => {
  vi.stubGlobal('fetch', fetchMock(async (_url, options) => options?.method === 'POST'
    ? response(403) : response(200, page([]))));
  render(<Users />);
  await screen.findByText(text.empty);
  fireEvent.change(screen.getByLabelText(text.name), { target: { value: 'A User' } });
  fireEvent.change(screen.getByLabelText(text.email), { target: { value: 'user@example.test' } });
  const invite = screen.getByRole('button', { name: text.sendInvite });
  invite.focus();
  fireEvent.click(invite);
  const stepUp = await screen.findByRole('link', { name: text.stepUp });
  expect(document.activeElement).toBe(stepUp);
});

it('preserves invitation MFA focus intent across an in-flight account recheck', async () => {
  let releaseAccount!: (response: FetchResponseFixture) => void;
  let releaseInvite!: (response: FetchResponseFixture) => void;
  let accountChecks = 0, listChecks = 0;
  vi.stubGlobal('fetch', fetchMock(url => {
    if (url === '/api/accounts/me') {
      accountChecks++;
      return accountChecks === 1 ? Promise.resolve(response(200, profile))
        : new Promise<FetchResponseFixture>(resolve => { releaseAccount = resolve; });
    }
    if (url.endsWith('/invitations')) return new Promise<FetchResponseFixture>(resolve => { releaseInvite = resolve; });
    listChecks++;
    return Promise.resolve(listChecks === 1 ? response(200, page([])) : response(403));
  }));
  render(<AccountBoundary permission="accounts:admin">{() => <Users />}</AccountBoundary>);
  await screen.findByText(text.empty);
  fireEvent.change(screen.getByLabelText(text.name), { target: { value: 'A User' } });
  fireEvent.change(screen.getByLabelText(text.email), { target: { value: 'user@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: text.sendInvite }));
  fireEvent.focus(window);
  await act(async () => { releaseInvite(response(403)); });
  await act(async () => { releaseAccount(response(200, profile)); });
  const stepUp = await screen.findByRole('link', { name: text.stepUp });
  await waitFor(() => expect(document.activeElement).toBe(stepUp));
});

it.each([200, 503, 403])('defers denied invitation focus until recovery list reload settles (%s)', async status => {
  let releaseAccount!: (response: FetchResponseFixture) => void;
  let releaseInvite!: (response: FetchResponseFixture) => void;
  let releaseList!: (response: FetchResponseFixture) => void;
  let accountChecks = 0, listChecks = 0;
  vi.stubGlobal('fetch', fetchMock(url => {
    if (url === '/api/accounts/me') {
      accountChecks++;
      return accountChecks === 1 ? Promise.resolve(response(200, profile))
        : new Promise<FetchResponseFixture>(resolve => { releaseAccount = resolve; });
    }
    if (url.endsWith('/invitations')) return new Promise<FetchResponseFixture>(resolve => { releaseInvite = resolve; });
    listChecks++;
    return listChecks === 1 ? Promise.resolve(response(200, page([])))
      : new Promise<FetchResponseFixture>(resolve => { releaseList = resolve; });
  }));
  render(<AccountBoundary permission="accounts:admin">{() => <Users />}</AccountBoundary>);
  await screen.findByText(text.empty);
  fireEvent.change(screen.getByLabelText(text.name), { target: { value: 'A User' } });
  fireEvent.change(screen.getByLabelText(text.email), { target: { value: 'user@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: text.sendInvite }));
  fireEvent.focus(window);
  await act(async () => { releaseInvite(response(403)); });
  const oldLink = required(document.querySelector<HTMLAnchorElement>('a[href*="stepUp=mfa"]'));
  const oldLinkFocus = vi.spyOn(oldLink, 'focus');
  await act(async () => { releaseAccount(response(200, profile)); });
  await screen.findByText(text.listLoading);
  expect(document.activeElement).not.toBe(oldLink);
  expect(oldLinkFocus).not.toHaveBeenCalled();
  await act(async () => { releaseList(response(status, page([]))); });
  if (status === 403) {
    const link = await screen.findByRole('link', { name: text.stepUp });
    expect(document.activeElement).toBe(link);
    expect(screen.getByText('The invitation was not sent. Verify access before trying again.')).toBeTruthy();
  } else {
    const outcome = await screen.findByText('The invitation was not sent. Verify access before trying again.');
    expect(document.activeElement).toBe(outcome);
    if (status === 503) expect(screen.getByText(text.listError)).toBeTruthy();
  }
});

it.each([
  ['Disable', 'active', 200], ['Disable', 'active', 503], ['Disable', 'active', 403],
  ['Enable', 'disabled', 200], ['Enable', 'disabled', 503], ['Enable', 'disabled', 403]
])('retains denied %s outcome after account recovery reload (%s, %s)', async (action, initialStatus, status) => {
  let releaseAccount!: (response: FetchResponseFixture) => void;
  let releaseAction!: (response: FetchResponseFixture) => void;
  let releaseList!: (response: FetchResponseFixture) => void;
  let accountChecks = 0, listChecks = 0;
  vi.stubGlobal('fetch', fetchMock((url, options) => {
    if (url === '/api/accounts/me') {
      accountChecks++;
      return accountChecks === 1 ? Promise.resolve(response(200, profile))
        : new Promise<FetchResponseFixture>(resolve => { releaseAccount = resolve; });
    }
    if (options?.method === 'POST') return new Promise<FetchResponseFixture>(resolve => { releaseAction = resolve; });
    listChecks++;
    return listChecks === 1 ? Promise.resolve(response(200, page([{ ...user, status: initialStatus }])))
      : new Promise<FetchResponseFixture>(resolve => { releaseList = resolve; });
  }));
  render(<AccountBoundary permission="accounts:admin">{() => <Users />}</AccountBoundary>);
  fireEvent.click(await screen.findByRole('button', { name: `${action} A User` }));
  fireEvent.click(screen.getByRole('button', { name: action }));
  fireEvent.focus(window);
  await act(async () => { releaseAction(response(403)); });
  const oldLink = required(document.querySelector<HTMLAnchorElement>('a[href*="stepUp=mfa"]'));
  const oldLinkFocus = vi.spyOn(oldLink, 'focus');
  await act(async () => { releaseAccount(response(200, profile)); });
  await screen.findByText(text.listLoading);
  expect(oldLinkFocus).not.toHaveBeenCalled();
  await act(async () => { releaseList(response(status, page([{ ...user, status: initialStatus }]))); });
  const outcome = await screen.findByText('The account update was not permitted. Verify access before trying again.');
  if (status === 403) expect(document.activeElement).toBe(screen.getByRole('link', { name: text.stepUp }));
  else expect(document.activeElement).toBe(outcome);
  if (status === 503) expect(screen.getByText(text.listError)).toBeTruthy();
});

it('preserves list retry MFA focus intent when an account recheck aborts the request', async () => {
  let releaseAccount!: (response: FetchResponseFixture) => void;
  let releaseRetry!: (response: FetchResponseFixture) => void;
  let accountChecks = 0, listChecks = 0;
  vi.stubGlobal('fetch', fetchMock(url => {
    if (url === '/api/accounts/me') {
      accountChecks++;
      return accountChecks === 1 ? Promise.resolve(response(200, profile))
        : new Promise<FetchResponseFixture>(resolve => { releaseAccount = resolve; });
    }
    listChecks++;
    if (listChecks === 1) return Promise.resolve(response(503));
    if (listChecks === 2) return new Promise<FetchResponseFixture>(resolve => { releaseRetry = resolve; });
    return Promise.resolve(response(403));
  }));
  render(<AccountBoundary permission="accounts:admin">{() => <Users />}</AccountBoundary>);
  fireEvent.click(await screen.findByRole('button', { name: text.retry }));
  fireEvent.focus(window);
  await act(async () => { releaseRetry(response(403)); releaseAccount(response(200, profile)); });
  const stepUp = await screen.findByRole('link', { name: text.stepUp });
  await waitFor(() => expect(document.activeElement).toBe(stepUp));
});

it('does not steal focus on an initially forbidden user list', async () => {
  vi.stubGlobal('fetch', fetchMock(async () => response(403)));
  render(<><button>Outside</button><Users /></>);
  const outside = screen.getByRole('button', { name: 'Outside' });
  outside.focus();
  await screen.findByRole('link', { name: text.stepUp });
  expect(document.activeElement).toBe(outside);
});

it('shows MFA recovery when the users endpoint forbids access', async () => {
  vi.stubGlobal('fetch', fetchMock(async () => response(403)));
  render(<Users />);
  const alert = await screen.findByRole('alert');
  expect(within(alert).getByText('User management requires administrator permission and multi-factor authentication.')).toBeTruthy();
  expect(within(alert).getByRole('link', { name: 'Verify with multi-factor authentication' }).getAttribute('href')).toContain('stepUp=mfa');
});

it('pages using the bounded Accounts API offset', async () => {
  const fetcher = fetchMock(async url => url.includes('offset=50')
    ? response(200, { users: [user], offset: 50, limit: 50, total: 51 })
    : response(200, { users: Array.from({ length: 50 }, (_, index) => ({ ...user, userId: String(index), name: `Person ${index}` })), offset: 0, limit: 50, total: 51 }));
  vi.stubGlobal('fetch', fetcher);
  render(<Users />);
  const previous = await screen.findByRole('button', { name: 'Previous' });
  const next = screen.getByRole('button', { name: 'Next' });
  expect(previous.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  expect(next.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  fireEvent.click(next);
  await screen.findByText('Users 51–51 of 51');
  expect(fetcher.mock.calls.some(([url]) => url.includes('offset=50&limit=50'))).toBe(true);
});

it('adds building selections to history and restores selection on popstate', async () => {
  const firstId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  const secondId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
  vi.stubGlobal('fetch', fetchMock(async url => url === '/api/building-control/buildings'
    ? response(200, [{ id: firstId, name: 'East' }, { id: secondId, name: 'West' }])
    : response(200, { ...profile, permissions: ['simulator:read', 'telemetry:read'] })));
  render(<AccountBoundary>{account => <Dashboard account={account} />}</AccountBoundary>);
  await screen.findByRole('button', { name: 'Select East' });
  const historyLength = window.history.length;
  fireEvent.click(screen.getByRole('button', { name: 'Select West' }));
  expect(window.history.length).toBe(historyLength + 1);
  expect(new URLSearchParams(window.location.search).get('buildingId')).toBe(secondId);

  window.history.replaceState(window.history.state, '', `/?buildingId=${firstId}`);
  fireEvent.popState(window);
  expect(screen.getByRole('button', { name: 'Select East' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('link', { name: 'Building Control' }).getAttribute('href'))
    .toBe(`/building-control/?buildingId=${firstId}`);
});

it('does not silently replace an unavailable selected building', async () => {
  const missingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const listedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  window.history.replaceState({}, '', `/?buildingId=${missingId}`);
  vi.stubGlobal('fetch', fetchMock(async url => url === '/api/building-control/buildings'
    ? response(200, [{ id: listedId, name: 'Available building' }])
    : response(200, { ...profile, permissions: ['simulator:read', 'telemetry:read'] })));
  render(<AccountBoundary>{account => <Dashboard account={account} />}</AccountBoundary>);

  expect((await screen.findByRole('alert')).textContent).toContain(text.selectedBuildingUnavailable);
  expect(screen.getByRole('button', { name: 'Select Available building' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByRole('link', { name: text.control })).toBeNull();
  expect(new URLSearchParams(window.location.search).get('buildingId')).toBe(missingId);
});

it('rechecks the authorized building list after account recovery', async () => {
  const buildingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let lists = 0;
  vi.stubGlobal('fetch', fetchMock(async url => url === '/api/accounts/me'
    ? response(200, { ...profile, permissions: [] })
    : response(200, ++lists === 1 ? [{ id: buildingId, name: 'Former building' }] : [])));
  render(<AccountBoundary>{account => <Dashboard account={account} />}</AccountBoundary>);
  expect(await screen.findByRole('link', { name: text.control })).toBeTruthy();
  fireEvent.focus(window);
  expect(await screen.findByText(text.selectedBuildingUnavailable)).toBeTruthy();
  expect(screen.queryByRole('link', { name: text.control })).toBeNull();
  expect(screen.queryByText('Former building')).toBeNull();
});

it('creates a building for callers with the global create permission', async () => {
  const existingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const createdId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const created = { id: createdId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  let committed = false;
  const fetcher = fetchMock(async (url, options) => {
    if (url === '/api/accounts/me')
      return response(200, { ...profile, permissions: ['simulator:read', 'buildings:create'] });
    if (url === '/api/building-control/buildings' && options?.method === 'POST') {
      committed = true;
      return response(201, created);
    }
    return response(200, [
      { id: existingId, name: 'Existing building' },
      ...(committed ? [{ ...created, role: 'owner', floorCount: 3 }] : [])
    ]);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary>{account => <Dashboard account={account} />}</AccountBoundary>);
  await screen.findByRole('button', { name: 'Select Existing building' });
  fireEvent.click(screen.getByRole('button', { name: text.addBuilding }));
  fireEvent.change(screen.getByLabelText(text.newBuildingName), { target: { value: 'New building' } });
  fireEvent.submit(screen.getByRole('form', { name: text.addBuilding }));

  expect((await screen.findByRole('button', { name: 'Select New building' })).getAttribute('aria-pressed')).toBe('true');
  expect(new URLSearchParams(window.location.search).get('buildingId')).toBe(createdId);
  expect(screen.getByRole('link', { name: 'Building Control' }).getAttribute('href'))
    .toBe(`/building-control/?buildingId=${createdId}`);
  const posts = fetcher.mock.calls.filter(([, request]) => request?.method === 'POST');
  expect(posts).toHaveLength(1);
  const [, options] = requiredCall(posts[0]);
  expect(JSON.parse(requestBody(options ?? {}))).toEqual({ name: 'New building', latitude: null, longitude: null });
  expect(csrfToken(options ?? {})).toBe('1');
});

it('shows the deployment limit response without losing the current selection', async () => {
  const buildingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  vi.stubGlobal('fetch', fetchMock(async (url, options) => {
    if (url === '/api/accounts/me')
      return response(200, { ...profile, permissions: ['simulator:read', 'buildings:create'] });
    if (url.endsWith('/access')) return response(200, { role: 'viewer' });
    if (options?.method === 'POST')
      return response(409, { type: 'urn:devices:problem:building-limit-reached' });
    return response(200, [{ id: buildingId, name: 'Existing building' }]);
  }));
  render(<AccountBoundary>{account => <Dashboard account={account} />}</AccountBoundary>);
  await screen.findByRole('button', { name: 'Select Existing building' });
  fireEvent.click(screen.getByRole('button', { name: text.addBuilding }));
  fireEvent.change(screen.getByLabelText(text.newBuildingName), { target: { value: 'Over limit' } });
  fireEvent.submit(screen.getByRole('form', { name: text.addBuilding }));

  expect((await screen.findByRole('alert')).textContent).toContain(text.buildingLimitReached);
  expect(screen.getByRole('button', { name: 'Select Existing building' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('link', { name: 'Building Control' }).getAttribute('href'))
    .toBe(`/building-control/?buildingId=${buildingId}`);
});

it('disables building creation until a failed catalog load is retried successfully', async () => {
  const buildingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let firstList = true;
  const fetcher = fetchMock(async url => {
    if (url.endsWith('/access')) return response(200, { role: 'viewer' });
    if (firstList) { firstList = false; return response(503); }
    return response(200, [{ id: buildingId, name: 'Existing building' }]);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={{ ...profile, permissions: ['buildings:create'] }} />);

  await screen.findByText(text.buildingsUnavailable);
  expect((screen.getByRole('button', { name: text.addBuilding }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: text.retry }));
  await screen.findByRole('button', { name: 'Select Existing building' });
  expect((screen.getByRole('button', { name: text.addBuilding }) as HTMLButtonElement).disabled).toBe(false);
});

it('requires a catalog refresh after an uncertain creation result', async () => {
  const existingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const createdId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let listRequests = 0;
  vi.stubGlobal('fetch', fetchMock(async (url, options) => {
    if (url.endsWith('/access')) return response(200, { role: 'viewer' });
    if (options?.method === 'POST') return response(503);
    listRequests++;
    return response(200, listRequests === 1
      ? [{ id: existingId, name: 'Existing building' }]
      : [{ id: existingId, name: 'Existing building' }, { id: createdId, name: 'New building' }]);
  }));
  render(<Dashboard account={{ ...profile, permissions: ['buildings:create'] }} />);
  await screen.findByRole('button', { name: 'Select Existing building' });
  fireEvent.click(screen.getByRole('button', { name: text.addBuilding }));
  fireEvent.change(screen.getByLabelText(text.newBuildingName), { target: { value: 'New building' } });
  fireEvent.submit(screen.getByRole('form', { name: text.addBuilding }));

  expect((await screen.findByRole('alert')).textContent).toContain(text.buildingCreationUnavailable);
  expect((screen.getByRole('button', { name: text.addBuilding }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: text.retry }));
  await screen.findByRole('button', { name: 'Select New building' });
  expect((screen.getByRole('button', { name: text.addBuilding }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByRole('alert').textContent).toContain(text.buildingCreationCheckList);
});

it('shows the complete selected building name outside the selector', async () => {
  const name = 'Long building name '.repeat(10);
  vi.stubGlobal('fetch', fetchMock(async () => response(200, [
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name }
  ])));
  render(<Dashboard account={profile} />);
  await screen.findByRole('button', { name: `Select ${name.trim()}` });
  expect(screen.getByRole('button', { name: `Select ${name.trim()}` }).textContent).toContain(name.trim());
});

it.each(['list', 'details'])('times out a stalled %s response body and offers retry', async target => {
  const buildingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let releaseBody!: (body: unknown) => void;
  const pendingBody = new Promise<unknown>(resolve => { releaseBody = resolve; });
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock(async () => ({
    status: 200, ok: true, json: () => pendingBody
  })));
  if (target === 'list') {
    render(<Dashboard account={profile} />);
  } else {
    render(<BuildingSiteBoundary currentSite="control">{() => <p>Site</p>}</BuildingSiteBoundary>);
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(screen.getByRole('alert').textContent)
    .toContain(target === 'list' ? text.buildingsUnavailable : text.buildingDetailsUnavailable);
  expect(screen.getByRole('button', { name: text.retry })).toBeTruthy();
  await act(async () => {
    releaseBody(target === 'list' ? [{ id: buildingId, name: 'Late building' }] : { id: buildingId, name: 'Late building' });
  });
  expect(screen.queryByText('Late building')).toBeNull();
  expect(screen.getByRole('alert')).toBeTruthy();
});

it('aborts the selected-building request when its boundary unmounts', () => {
  const buildingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  const fetcher = fetchMock(() => new Promise<FetchResponseFixture>(() => {}));
  vi.stubGlobal('fetch', fetcher);
  const { unmount } = render(<BuildingSiteBoundary currentSite="control">{() => <p>Site</p>}</BuildingSiteBoundary>);
  const [, options] = requiredCall(fetcher.mock.calls[0]);
  expect(options?.signal?.aborted).toBe(false);
  unmount();
  expect(options?.signal?.aborted).toBe(true);
});

it.each([true, false])('renders selected-building recovery without a nested main when embedded=%s', embedded => {
  window.history.replaceState({}, '', '/instrumentation/');
  const view = render(<BuildingSiteBoundary currentSite="instrumentation" embedded={embedded}>{() => <p>Site</p>}</BuildingSiteBoundary>);
  expect(screen.getByRole('alert').textContent).toContain(text.buildingSelectionRequired);
  expect(view.container.querySelectorAll('main')).toHaveLength(embedded ? 0 : 1);
});

it('shows the selected building heading and links to the other site', async () => {
  const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  vi.stubGlobal('fetch', vi.fn(async () => response(200, { id: buildingId, name: 'North Campus' })));
  render(<BuildingSiteBoundary currentSite="instrumentation">{() => <p>Site content</p>}</BuildingSiteBoundary>);

  expect(await screen.findByRole('heading', { name: 'North Campus', level: 1 })).toBeTruthy();
  expect(screen.getByRole('link', { name: text.openControl }).getAttribute('href'))
    .toBe(`/building-control/?buildingId=${buildingId}`);
  expect(screen.queryByRole('link', { name: text.openInstrumentation })).toBeNull();
  expect(screen.queryByRole('link', { name: text.backToBuildings })).toBeNull();
  expect(screen.getByText('Site content')).toBeTruthy();
});

it('provides the shell action slot only while the selected building is available', async () => {
  const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  vi.stubGlobal('fetch', vi.fn(async () => response(200, { id: buildingId, name: 'North Campus' })));
  const onHeaderSlot = vi.fn();
  render(<BuildingSiteBoundary currentSite="instrumentation" onHeaderSlot={onHeaderSlot}>{() => <p>Site</p>}</BuildingSiteBoundary>);
  await screen.findByRole('heading', { name: 'North Campus' });
  const slot = screen.getByRole('link', { name: text.openControl }).nextElementSibling;
  expect(onHeaderSlot).toHaveBeenLastCalledWith(slot);
  act(() => window.dispatchEvent(new CustomEvent('devices:building-unavailable', { detail: buildingId })));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(onHeaderSlot.mock.lastCall?.[0]).toBeNull();
});

it('hides the previous building while the selection changes and keeps the applications link current', async () => {
  const first = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  const second = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
  let releaseSecond!: (value: FetchResponseFixture) => void;
  const pendingSecond = new Promise<FetchResponseFixture>(resolve => { releaseSecond = resolve; });
  window.history.replaceState({}, '', `/?buildingId=${first}`);
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/api/accounts/me') return response(200, profile);
    if (url.endsWith(first)) return response(200, { id: first, name: 'First building' });
    if (url.endsWith(second)) return pendingSecond;
    throw new Error(`Unexpected request: ${url}`);
  }));
  render(<AccountBoundary>{() =>
    <BuildingSiteBoundary currentSite="control">{building => <p>Site for {building.name}</p>}</BuildingSiteBoundary>
  }</AccountBoundary>);

  await screen.findByText('Site for First building');
  act(() => {
    window.history.replaceState({}, '', `/?buildingId=${second}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(screen.getByText(text.buildingDetailsLoading)).toBeTruthy();
  expect(screen.queryByText('Site for First building')).toBeNull();
  expect(screen.queryByText('First building')).toBeNull();
  expect(screen.getByRole('link', { name: text.home }).getAttribute('href')).toBe(`/?buildingId=${second}`);

  act(() => {
    window.history.replaceState({}, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(screen.getByText(text.buildingSelectionRequired)).toBeTruthy();
  expect(screen.getByRole('link', { name: text.home }).getAttribute('href')).toBe('/');
  await act(async () => { releaseSecond(response(200, { id: second, name: 'Second building' })); });
  expect(screen.queryByText('Site for Second building')).toBeNull();

  act(() => {
    window.history.replaceState({}, '', `/?buildingId=${second}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(await screen.findByText('Site for Second building')).toBeTruthy();
  expect(screen.getByRole('link', { name: text.home }).getAttribute('href')).toBe(`/?buildingId=${second}`);
});

it('provides shell recovery for a valid but unavailable building ID', async () => {
  const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  vi.stubGlobal('fetch', vi.fn(async () => response(404)));
  render(<BuildingSiteBoundary currentSite="control">{() => <p>Private site</p>}</BuildingSiteBoundary>);

  expect((await screen.findByRole('alert')).textContent).toContain(text.buildingDetailsUnavailable);
  expect(screen.getByRole('link', { name: text.applicationsHome }).getAttribute('href'))
    .toBe(`/?buildingId=${buildingId}`);
  expect(screen.queryByText('Private site')).toBeNull();
  expect(screen.queryByRole('link', { name: text.control })).toBeNull();
  expect(screen.queryByRole('link', { name: text.instrumentation })).toBeNull();
});

it.each([200, 404])('retains keyboard focus across a building retry returning %s', async status => {
  const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
  let release!: (value: FetchResponseFixture) => void;
  const pending = new Promise<FetchResponseFixture>(resolve => { release = resolve; });
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  const fetcher = fetchMock(async () => response(404));
  fetcher.mockResolvedValueOnce(response(404)).mockReturnValueOnce(pending);
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingSiteBoundary currentSite="control">{() => <p>Site</p>}</BuildingSiteBoundary>);
  const retry = await screen.findByRole('button', { name: text.retry });
  retry.focus();
  fireEvent.click(retry);
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: text.buildingSelectionTitle }));
  await act(async () => { release(response(status, { id: buildingId, name: 'North Campus' })); });
  expect(document.activeElement).toBe(status === 200
    ? screen.getByRole('heading', { name: 'North Campus' })
    : screen.getByRole('button', { name: text.retry }));
});

it.each([200, 404])('does not reclaim focus after the user moves away during a retry returning %s', async status => {
  const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
  let release!: (value: FetchResponseFixture) => void;
  const pending = new Promise<FetchResponseFixture>(resolve => { release = resolve; });
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  const fetcher = fetchMock(async () => response(404));
  fetcher.mockResolvedValueOnce(response(404)).mockReturnValueOnce(pending);
  vi.stubGlobal('fetch', fetcher);
  render(<><button type="button">Elsewhere</button>
    <BuildingSiteBoundary currentSite="control">{() => <p>Site</p>}</BuildingSiteBoundary></>);
  const retry = await screen.findByRole('button', { name: text.retry });
  retry.focus();
  fireEvent.click(retry);
  const heading = screen.getByRole('heading', { name: text.buildingSelectionTitle });
  screen.getByRole('button', { name: 'Elsewhere' }).focus();
  heading.focus();
  await act(async () => { release(response(status, { id: buildingId, name: 'North Campus' })); });
  expect(document.activeElement).not.toBe(status === 200
    ? screen.getByRole('heading', { name: 'North Campus' })
    : screen.getByRole('button', { name: text.retry }));
});

it('hides retained work on denial and revalidates before restoring it', async () => {
  const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
  let release!: (value: FetchResponseFixture) => void;
  let requests = 0;
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  vi.stubGlobal('fetch', fetchMock(async () => ++requests === 1
    ? response(200, { id: buildingId, name: 'Private building' })
    : new Promise<FetchResponseFixture>(resolve => { release = resolve; })));
  render(<BuildingSiteBoundary currentSite="control">{() =>
    <label>Draft<input /></label>
  }</BuildingSiteBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.change(draft, { target: { value: 'Unsaved work' } });
  draft.focus();
  act(() => signalBuildingUnavailable('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'));
  expect(screen.getByLabelText('Draft')).toBe(draft);
  act(() => signalBuildingUnavailable(buildingId));
  const protectedRoot = required(draft.closest<HTMLElement>('[data-protected-content]'));
  expect(protectedRoot.hidden).toBe(true);
  expect(screen.queryByRole('link', { name: text.control })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: text.retry }));
  fireEvent.click(screen.getByRole('button', { name: text.retry }));
  expect(protectedRoot.hidden).toBe(true);
  act(() => signalBuildingUnavailable(buildingId));
  await act(async () => { release(response(200, { id: buildingId, name: 'Private building' })); });
  expect(protectedRoot.hidden).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: text.retry }));
  await act(async () => { release(response(200, { id: buildingId, name: 'Private building' })); });
  expect(screen.getByLabelText('Draft')).toBe(draft);
  expect(draft.value).toBe('Unsaved work');
  expect(protectedRoot.hidden).toBe(false);
});

it('revalidates building access after account recovery before revealing retained work', async () => {
  const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
  let details = 0;
  let release!: (value: FetchResponseFixture) => void;
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/api/accounts/me') return response(200, profile);
    if (++details === 1) return response(200, { id: buildingId, name: 'Private building' });
    return new Promise<FetchResponseFixture>(resolve => { release = resolve; });
  }));
  render(<AccountBoundary>{() =>
    <BuildingSiteBoundary currentSite="control">{() => <label>Draft<input /></label>}</BuildingSiteBoundary>
  }</AccountBoundary>);
  const draft = input(await screen.findByLabelText('Draft'));
  fireEvent.change(draft, { target: { value: 'Keep me' } });
  fireEvent.focus(window);
  await waitFor(() => expect(details).toBe(2));
  expect(required(draft.closest<HTMLElement>('[data-protected-content]')).hidden).toBe(true);
  await act(async () => { release(response(404)); });
  expect(await screen.findByText(text.buildingDetailsUnavailable)).toBeTruthy();
  expect(required(draft.closest<HTMLElement>('[data-protected-content]')).hidden).toBe(true);
  expect(draft.value).toBe('Keep me');
});

it('shows an explicit selection state when a site has no valid building ID', async () => {
  vi.stubGlobal('fetch', vi.fn());
  render(<BuildingSiteBoundary currentSite="control">{() => <p>Private site</p>}</BuildingSiteBoundary>);

  expect((await screen.findByRole('alert')).textContent).toContain(text.buildingSelectionRequired);
  expect(screen.getByRole('link', { name: text.applicationsHome }).getAttribute('href')).toBe('/');
  expect(fetch).not.toHaveBeenCalled();
});
