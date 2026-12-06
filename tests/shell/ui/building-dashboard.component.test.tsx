import React, { useRef, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Account } from '../../../src/shared/frontend/account';
import { AccountBoundary, ProtectedContent } from '../../../src/shared/frontend/account';
import { installNavigation, useNavigationGuard } from '../../../src/shared/frontend/navigation';
import { installSessionBinding } from '../../../src/shared/frontend/session-binding';
import { Dashboard } from '../../../src/shell/ui/frontend/dashboard';
import { BuildingMembers } from '../../../src/shell/ui/frontend/building-members';
import { PeopleAccess } from '../../../src/shell/ui/frontend/people-access';
import { BuildingMap as ControlledBuildingMap, parseTileConfig } from '../../../src/shell/ui/frontend/building-map';
import type { BuildingMapProps } from '../../../src/shell/ui/frontend/building-map';
import { PendingBuildingAttempts } from '../../../src/shell/ui/frontend/pending-building-attempts';
import type { MapBuilding } from '../../../src/shell/ui/frontend/building-map';

const engine = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  setLocationPicker: vi.fn(),
  setLocationPreview: vi.fn(),
  destroy: vi.fn(),
  getView: vi.fn()
}));
vi.mock('../../../src/shell/ui/frontend/building-map-cesium.js', () => ({
  createBuildingMap: engine.create
}));

const account: Account = {
  userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
  emailVerified: true, status: 'active', permissions: []
};
const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const secondBuildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
const north: MapBuilding & { detailsRevision: string } = {
  id: buildingId, name: 'North Campus', latitude: 0, longitude: 0, role: 'editor', detailsRevision: '1'
};
const south: MapBuilding & { detailsRevision: string } = {
  id: secondBuildingId, name: 'South Annex', latitude: null, longitude: null, role: 'viewer', detailsRevision: '1'
};
interface ResponseFixture {
  status: number; ok: boolean; json: () => Promise<unknown>; text: () => Promise<string>;
  clone: () => ResponseFixture; headers: Headers;
}
const response = (status: number, body: unknown = {}): ResponseFixture => {
  const resolvedBody = body && typeof body === 'object' && 'role' in body && 'editorAllowed' in body &&
      (body.role === 'editor' || body.role === 'owner') && body.editorAllowed === true &&
      !('editorMfaRequired' in body)
    ? { ...body, editorMfaRequired: false } : body;
  return { status, ok: status >= 200 && status < 300, json: async () => resolvedBody,
    headers: new Headers({ 'X-Total-Count': String(Array.isArray(resolvedBody) ? resolvedBody.length : 0) }),
    text: async () => JSON.stringify(resolvedBody), clone: () => response(status, resolvedBody) };
};
const telemetryController = (id: string, status: string) => ({
  id, floor: 1, status, lastSeen: '2026-12-02T00:00:00Z', rooms: [], faults: [], revision: 1
});
const availableTransport = { mqttConnected: true, httpAvailable: true, buildingSnapshotAvailable: true };
const actions = () => <a href="/building-control/">Open building</a>;
const attribution = { attributionText: 'Example maps contributors', attributionUrl: 'https://tiles.example.test/credits' };
const testMapConfig = parseTileConfig({ ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
function BuildingMap(props: Omit<BuildingMapProps<MapBuilding>, 'config' | 'mapEnabled' | 'onMapPrivacy'> &
  { mapEnabled?: boolean; onMapPrivacy?: (trigger: HTMLElement) => void }): React.JSX.Element {
  return <ControlledBuildingMap {...props} config={testMapConfig} mapEnabled={props.mapEnabled ?? true}
    onMapPrivacy={props.onMapPrivacy ?? (() => {})} />;
}
const preferMap = (): void => {
  window.localStorage.setItem('devices.map-choice.v1', JSON.stringify({ kind: 'map', origin: testMapConfig.origin }));
};
const shellStyles = readFileSync(resolve('src', 'shell', 'ui', 'frontend', 'shell.css'), 'utf8');
let uninstallNavigation: (() => void) | null = null;
let uninstallSessionBinding: (() => void) | null = null;
let injectedShellStyles: HTMLStyleElement | null = null;
const injectShellStyles = (): void => {
  injectedShellStyles = document.createElement('style');
  injectedShellStyles.textContent = shellStyles;
  document.head.append(injectedShellStyles);
};
const openBuildingMore = async (): Promise<void> => {
  const more = await screen.findByRole('button', { name: /More actions for/ });
  if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more);
};
const capabilityMocks = new WeakSet<object>();
const installDefaultCapability = (): void => {
  const fetchMock = vi.mocked(fetch);
  if (capabilityMocks.has(fetchMock)) return;
  const implementation = fetchMock.getMockImplementation();
  if (!implementation) throw new Error('Expected a fetch mock');
  fetchMock.mockImplementation((input, init) => {
    if (typeof input === 'string' && input.endsWith('/capabilities'))
      return Promise.resolve(response(200, { role: 'editor', editorAllowed: true }) as Response);
    return implementation(input, init);
  });
  capabilityMocks.add(fetchMock);
};
const findReadyEdit = async (): Promise<HTMLButtonElement> => {
  const edit = await screen.findByRole('button', { name: 'Edit details' }) as HTMLButtonElement;
  await waitFor(() => expect(edit.disabled).toBe(false));
  return edit;
};
const openDetails = async (defaultCapability = true): Promise<void> => {
  if (defaultCapability) installDefaultCapability();
  await openBuildingMore();
  fireEvent.click(await findReadyEdit());
  if (defaultCapability)
    await waitFor(() => expect((screen.getByLabelText('Building name') as HTMLInputElement).disabled).toBe(false));
};
const openAddBuildingForm = async (): Promise<void> => {
  const trigger = await screen.findByRole('button', { name: 'Add building' });
  await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(trigger);
};
const renderBoundDashboard = (): void => {
  const fetcher = vi.mocked(fetch);
  const implementation = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((input, init) => {
    if (input === '/api/accounts/me') return Promise.resolve(response(200, account) as Response);
    if (input === '/auth/mfa/popup')
      return Promise.resolve(response(200, { authorizationUrl: 'https://identity.example.test/authorize' }) as Response);
    if (input === '/auth/mfa/popup/status')
      return Promise.resolve(response(200, { status: 'pending' }) as Response);
    return implementation(input, init);
  });
  render(<AccountBoundary>{current => <Dashboard account={current} />}</AccountBoundary>);
};
const completeVerification = async (): Promise<void> => {
  const fetcher = vi.mocked(fetch);
  const implementation = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((input, init) => input === '/auth/mfa/popup/status'
    ? Promise.resolve(response(200, { status: 'completed' }) as Response)
    : implementation(input, init));
  const popup = { location: { replace: vi.fn() }, close: vi.fn(), focus: vi.fn(), closed: false };
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() => expect(popup.location.replace).toHaveBeenCalledOnce());
};

function RecheckDashboard({ members = false }: { members?: boolean }): React.JSX.Element {
  const [active, setActive] = useState(true);
  const root = useRef<HTMLDivElement | null>(null);
  return <>
    <button type="button" onClick={() => setActive(value => !value)}>Toggle account recheck</button>
    <ProtectedContent active={active} rootRef={root}>{members
      ? <BuildingMembers buildingId={buildingId} accountId={account.userId} onMembershipChanged={() => {}} />
      : <Dashboard account={account} />}</ProtectedContent>
  </>;
}

beforeEach(() => {
  window.localStorage.setItem('devices.map-choice.v1', JSON.stringify({ kind: 'list' }));
  vi.stubGlobal('crypto', webcrypto);
  engine.create.mockResolvedValue({
    setBuildings: engine.update, setLocationPicker: engine.setLocationPicker,
    setLocationPreview: engine.setLocationPreview, getView: engine.getView, resize: vi.fn(), destroy: engine.destroy,
    start: (ready: () => void) => ready()
  });
});

afterEach(() => {
  cleanup();
  uninstallSessionBinding?.();
  uninstallSessionBinding = null;
  uninstallNavigation?.();
  uninstallNavigation = null;
  injectedShellStyles?.remove();
  injectedShellStyles = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
  window.innerWidth = 1024;
  window.dispatchEvent(new Event('resize'));
});

it('retains the details draft through a same-account recheck', async () => {
  let releaseList: (() => void) | undefined;
  let lists = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') {
      lists++;
      if (lists > 1) await new Promise<void>(resolve => { releaseList = resolve; });
      return response(200, [{ ...north, role: 'owner' }]);
    }
    if (url.endsWith('/access')) return response(200, { role: 'owner' });
    if (url.includes('/members?')) return response(200, [{ userAccountId: secondBuildingId, role: 'viewer' }]);
    if (url === '/map/config') return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    return response(200, []);
  }));
  render(<RecheckDashboard />);
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Draft building' } });
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  await waitFor(() => expect(releaseList).toBeTypeOf('function'));
  expect(screen.queryByRole('textbox', { name: 'Building name' })).toBeNull();
  await act(async () => { releaseList?.(); });
  expect((await screen.findByLabelText('Building name') as HTMLInputElement).value).toBe('Draft building');
});

it('opens editable details without loading access management or showing MFA', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/access')) return response(200, { role: 'owner' });
    if (url.endsWith('/capabilities')) return response(200, { role: 'owner', editorAllowed: true });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  const more = await screen.findByRole('button', { name: 'More actions for North Campus' });
  expect(more.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(more);
  expect(more.getAttribute('aria-expanded')).toBe('true');
  await openDetails(false);
  await waitFor(() => expect((screen.getByLabelText('Building name') as HTMLInputElement).disabled).toBe(false));
  expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Building name')));
  const fetcher = vi.mocked(fetch);
  expect(fetcher.mock.calls.some(([url]) => typeof url === 'string' &&
    (url.includes('/access') || url.includes('/members?')))).toBe(false);
  expect(screen.getByRole('link', { name: 'Manage access' }).getAttribute('href')).toBe(`/people?buildingId=${buildingId}`);
  expect(screen.queryByRole('region', { name: 'Building access' })).toBeNull();
});

it.each([0, 11, 1.5, null, '2'])('rejects invalid authorized-building floor counts: %j', async floorCount => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/building-control/buildings'
    ? response(200, [{ ...north, floorCount }]) : response(200, [])));
  render(<Dashboard account={account} />);
  await screen.findByText('Buildings could not be loaded. Please try again.');
  expect(screen.queryByRole('link', { name: 'Lighting Instrumentation' })).toBeNull();
});

it.each([undefined, 1, 10])('accepts legacy and bounded authorized-building floor counts: %j', async floorCount => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/building-control/buildings'
    ? response(200, [{ ...north, floorCount }]) : response(200, [])));
  render(<Dashboard account={account} />);
  expect(await screen.findByRole('link', { name: 'Lighting Instrumentation' })).toBeTruthy();
});

it.each([
  {
    controllers: [
      telemetryController('controller-1', 'Healthy'),
      telemetryController('controller-2', 'Faulted'),
      telemetryController('controller-3', 'Offline')
    ],
    badge: 'Fault',
    details: ['1 controller requires attention', '1 controller offline']
  },
  {
    controllers: [telemetryController('controller-1', 'Offline')],
    badge: 'Offline',
    details: ['1 controller offline']
  },
  {
    controllers: [],
    badge: 'Waiting',
    details: ['Waiting for telemetry.']
  }
])('shows the building status from instrumentation telemetry: $badge', async ({ controllers, badge, details }) => {
  const telemetryPath = `/api/instrumentation/buildings/${buildingId}/telemetry`;
  const transportPath = `/api/instrumentation/buildings/${buildingId}/status`;
  const fetcher = vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url === telemetryPath) return response(200, controllers);
    if (url === transportPath) return response(200, availableTransport);
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);

  for (const detail of details) expect(await screen.findByText(detail)).toBeTruthy();
  expect(screen.getByText(badge, { exact: true })).toBeTruthy();
  expect(fetcher).toHaveBeenCalledWith(telemetryPath, expect.objectContaining({
    cache: 'no-store', credentials: 'same-origin'
  }));
  expect(fetcher).toHaveBeenCalledWith(transportPath, expect.objectContaining({
    cache: 'no-store', credentials: 'same-origin'
  }));
});

it.each([
  { description: 'failed telemetry request', status: 503, body: [] },
  { description: 'invalid telemetry status', status: 200, body: [telemetryController('controller-1', 'unknown')] },
  { description: 'invalid controller shape', status: 200, body: [{ status: 'Healthy' }] }
])('shows unavailable telemetry instead of implying a healthy building after a $description', async ({ status, body }) => {
  const telemetryPath = `/api/instrumentation/buildings/${buildingId}/telemetry`;
  const transportPath = `/api/instrumentation/buildings/${buildingId}/status`;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url === telemetryPath) return response(status, body);
    if (url === transportPath) return response(200, availableTransport);
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  expect(await screen.findByText('Live telemetry unavailable; retrying automatically.')).toBeTruthy();
  expect(screen.getByText('Unavailable', { exact: true })).toBeTruthy();
});

it('marks a building unavailable when all telemetry transports are down', async () => {
  const telemetryPath = `/api/instrumentation/buildings/${buildingId}/telemetry`;
  const transportPath = `/api/instrumentation/buildings/${buildingId}/status`;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url === telemetryPath) return response(200, [telemetryController('controller-1', 'Healthy')]);
    if (url === transportPath) return response(200, {
      mqttConnected: false, httpAvailable: false, buildingSnapshotAvailable: false
    });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  expect(await screen.findByText('Live telemetry unavailable; retrying automatically.')).toBeTruthy();
  expect(screen.getByText('Unavailable', { exact: true })).toBeTruthy();
});

it('shows healthy status after current telemetry arrives', async () => {
  const telemetryPath = `/api/instrumentation/buildings/${buildingId}/telemetry`;
  const transportPath = `/api/instrumentation/buildings/${buildingId}/status`;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url === telemetryPath) return response(200, [telemetryController('controller-1', 'Healthy')]);
    if (url === transportPath) return response(200, availableTransport);
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  expect(await screen.findByText('Operational', { exact: true })).toBeTruthy();
  expect(document.querySelector('.building-status-detail')).toBeNull();
});

it('clearly marks a building when status access is denied', () => {
  render(<ControlledBuildingMap buildings={[north]} selectedId={null} onSelectionChange={vi.fn()}
    renderBuildingActions={actions} statusByBuilding={{ [buildingId]: { kind: 'access-denied' } }}
    mapEnabled={false} config={testMapConfig} onMapPrivacy={() => {}} />);

  expect(screen.getByText('Access unavailable', { exact: true })).toBeTruthy();
  expect(screen.getByText(/Access may have changed/)).toBeTruthy();
  expect(screen.queryByText(/retrying automatically/)).toBeNull();
});

it('announces status changes after the initial snapshot', async () => {
  const statusByBuilding = { [buildingId]: { kind: 'healthy' as const } };
  const props: BuildingMapProps<MapBuilding> = {
    buildings: [north], selectedId: null, onSelectionChange: vi.fn(),
    renderBuildingActions: actions, statusByBuilding, mapEnabled: false,
    config: testMapConfig, onMapPrivacy: () => {}
  };
  const { rerender } = render(<ControlledBuildingMap {...props} />);
  expect(screen.getByRole('status', { name: 'Building status updates' }).textContent).not.toContain('North Campus');
  rerender(<ControlledBuildingMap {...props}
    statusByBuilding={{ [buildingId]: { kind: 'faulted', count: 1, offlineCount: 0 } }} />);

  expect(await screen.findByText('North Campus: Fault. 1 controller requires attention')).toBeTruthy();
});

it('opens verification only from Save when proof is missing, preserves the draft and never replays it', async () => {
  let proof = false;
  let popupStatus: 'pending' | 'completed' = 'pending';
  let expectedSession = 'A'.repeat(43);
  const popup = { location: { replace: vi.fn() }, close: vi.fn(), focus: vi.fn(), closed: false };
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/auth/session-context')
      return response(200, { accountId: account.userId, expectedSession });
    if (url === '/api/accounts/me') {
      const requestSession = new Headers(init?.headers).get('X-Expected-Session');
      return requestSession === expectedSession ? response(200, account)
        : response(409, { code: 'session_context_mismatch' });
    }
    if (url === '/auth/mfa/popup') return response(200, { authorizationUrl: 'https://identity.example.test/authorize' });
    if (url === '/auth/mfa/popup/status') {
      if (popupStatus === 'completed') expectedSession = 'B'.repeat(43);
      return response(200, { status: popupStatus });
    }
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) return response(200, {
      role: 'editor', editorAllowed: true, editorMfaRequired: !proof
    });
    if (init?.method === 'PUT') return response(200, north);
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  uninstallSessionBinding = installSessionBinding();
  render(<AccountBoundary>{current => <Dashboard account={current} />}</AccountBoundary>);
  await openBuildingMore();
  fireEvent.click(await findReadyEdit());
  const name = await screen.findByLabelText('Building name') as HTMLInputElement;
  expect(name.value).toBe(north.name);
  expect(window.open).not.toHaveBeenCalled();
  fireEvent.change(name, { target: { value: 'Save-time draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  // Synchronous: the window must open inside the explicit Save gesture.
  expect(window.open).toHaveBeenCalledOnce();
  expect(await screen.findByText(/Complete verification in the secure sign-in window/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Save-time draft');
  await waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith('https://identity.example.test/authorize'));
  proof = true;
  popupStatus = 'completed';
  await screen.findByText(/Verification succeeded\. Review your draft, then select Save again/);
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Save-time draft');
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  expect(window.open).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls.filter(([url, init]) => url.includes('/api/building-control/') &&
    init?.method && init.method !== 'GET')).toHaveLength(0);
});

it('opens the editor directly without a verification window when current proof is valid', async () => {
  vi.spyOn(window, 'open');
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) return response(200, { role: 'editor', editorAllowed: true });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  renderBoundDashboard();
  await openBuildingMore();
  fireEvent.click(await findReadyEdit());
  expect(screen.getByLabelText('Building name')).toBeTruthy();
  expect(window.open).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  expect(screen.queryByText(/secure sign-in window/)).toBeNull();
  expect(fetcher.mock.calls.filter(([, init]) => init?.method !== undefined && init.method !== 'GET')).toHaveLength(0);
});

it('keeps the edit draft when a Save-time verification popup is blocked', async () => {
  let allowed = false;
  let status: 'completed' | 'failed' = 'failed';
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/api/accounts/me') return response(200, account);
    if (url === '/auth/mfa/popup') return response(200, { authorizationUrl: 'https://identity.example.test/authorize' });
    if (url === '/auth/mfa/popup/status') return response(200, { status });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) return response(200, {
      role: 'editor', editorAllowed: true, editorMfaRequired: !allowed
    });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary>{current => <Dashboard account={current} />}</AccountBoundary>);
  await openBuildingMore();
  fireEvent.click(await findReadyEdit());
  const name = await screen.findByLabelText('Building name') as HTMLInputElement;
  fireEvent.change(name, { target: { value: 'Draft after verification' } });
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(open).toHaveBeenCalledOnce();
  expect(await screen.findByText(/verification window was blocked/)).toBeTruthy();
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Draft after verification');
  expect(screen.queryByRole('button', { name: 'Verify' })).toBeTruthy();
  expect(fetcher.mock.calls.filter(([url, init]) => url.includes('/api/building-control/') &&
    init?.method && init.method !== 'GET')).toHaveLength(0);
  void status;
  void allowed;
});

it('opens editable details while checking permissions but waits to enable Save', async () => {
  let release!: (value: ReturnType<typeof response>) => void;
  vi.spyOn(window, 'open');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities'))
      return new Promise<ReturnType<typeof response>>(resolve => { release = resolve; });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  await openBuildingMore();
  const edit = await screen.findByRole('button', { name: 'Edit details' }) as HTMLButtonElement;
  expect(edit.disabled).toBe(false);
  expect(screen.getByText(/^Checking editing access/).getAttribute('role')).toBe('status');
  fireEvent.click(edit);
  expect(window.open).not.toHaveBeenCalled();
  expect(screen.getByRole('form', { name: 'Edit building details: North Campus' })).toBeTruthy();
  expect((screen.getByLabelText('Building name') as HTMLInputElement).disabled).toBe(false);
  expect(screen.queryByRole('button', { name: 'Save details' })).toBeNull();
  await waitFor(() => expect(release).toBeTypeOf('function'));
  await act(async () => release(response(200, { role: 'editor', editorAllowed: true, editorMfaRequired: false })));
  expect(await screen.findByRole('button', { name: 'Save details' })).toBeTruthy();
  expect(screen.queryByText(/^Checking editing access/)).toBeNull();
  expect(window.open).not.toHaveBeenCalled();
});

it('keeps details editable while capability proof is rechecked after an account refresh', async () => {
  let checks = 0;
  vi.spyOn(window, 'open');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) {
      checks++;
      return checks === 1 ? response(200, { role: 'editor', editorAllowed: true, editorMfaRequired: true })
        : new Promise<ReturnType<typeof response>>(() => {});
    }
    return response(200, []);
  }));
  render(<RecheckDashboard />);
  await openBuildingMore();
  await findReadyEdit();
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  await waitFor(() => expect(checks).toBe(2));
  const edit = screen.getByRole('button', { name: 'Edit details' }) as HTMLButtonElement;
  fireEvent.click(edit);
  expect(window.open).not.toHaveBeenCalled();
  expect(screen.getByRole('form', { name: 'Edit building details: North Campus' })).toBeTruthy();
  expect(screen.getByLabelText('Building name')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save details' })).toBeNull();
});

it('preserves the details draft through verification cancellation and successful recheck', async () => {
  let allowed = true;
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/capabilities')) return response(200, {
      role: 'owner', editorAllowed: true, editorMfaRequired: !allowed
    });
    if (url.endsWith('/access')) return allowed
      ? response(200, { role: 'owner' }) : response(403, { type: 'urn:devices:problem:mfa-required' });
    if (url.includes('/members?')) return response(200, [{ userAccountId: secondBuildingId, role: 'viewer' }]);
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  renderBoundDashboard();
  await openDetails(false);
  const name = await screen.findByLabelText('Building name');
  fireEvent.change(name, { target: { value: 'Keep my building draft' } });
  allowed = false;
  act(() => window.dispatchEvent(new Event('devices:authentication-required')));
  fireEvent.click(await screen.findByRole('button', { name: 'Save details' }));
  await screen.findByRole('button', { name: 'Verify' });
  expect(screen.getAllByRole('button', { name: 'Verify' })).toHaveLength(1);
  const popup = { location: { replace: vi.fn() }, close: vi.fn(), focus: vi.fn(), closed: false };
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  await waitFor(() => expect(popup.location.replace).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: 'Cancel verification' }));
  expect(screen.getByText(/Verification cancelled/)).toBeTruthy();
  allowed = true;
  await completeVerification();
  expect((await screen.findByLabelText('Building name') as HTMLInputElement).value).toBe('Keep my building draft');
  expect(fetcher.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')).toHaveLength(0);
});

it.each(['failed', 'access'] as const)(
  'does not mount access management when the open editor capability is %s', async result => {
    let rechecking = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
      if (url.endsWith('/capabilities')) return !rechecking
        ? response(200, { role: 'owner', editorAllowed: true })
        : result === 'failed' ? response(503) : response(403);
      if (url.endsWith('/access')) return rechecking
        ? response(403, { type: 'urn:devices:problem:mfa-required' }) : response(200, { role: 'owner' });
      return response(200, []);
    }));
    render(<RecheckDashboard />);
    await openDetails(false);
    rechecking = true;
    fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
    fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
    await screen.findByText(result === 'failed' ? /Could not check editing access/ : /Building access changed/);
    expect(screen.queryByRole('region', { name: 'Building access' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  });

it('reports missing MFA proof after verification without automatically looping the challenge', async () => {
  const popup = { location: { replace: vi.fn() }, close: vi.fn(), focus: vi.fn(), closed: false };
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/capabilities'))
      return response(200, { role: 'editor', editorAllowed: true, editorMfaRequired: true });
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url === '/auth/mfa/popup') return response(200, { authorizationUrl: 'https://identity.example.test/authorize' });
    if (url === '/auth/mfa/popup/status') return response(200, { status: 'completed' });
    return response(200, []);
  }));
  renderBoundDashboard();
  const fetcher = vi.mocked(fetch);
  const implementation = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((input, init) => input === '/auth/mfa/popup/status'
    ? Promise.resolve(response(200, { status: 'completed' }) as Response)
    : implementation(input, init));
  await openBuildingMore();
  fireEvent.click(await findReadyEdit());
  expect(screen.getByLabelText('Building name')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/Editing could not be verified/);
  expect(window.open).toHaveBeenCalledOnce();
  expect(screen.getByLabelText('Building name')).toBeTruthy();
  expect(vi.mocked(fetch).mock.calls.filter(([url, init]) => typeof url === 'string' &&
    url.includes('/api/building-control/') && init?.method && init.method !== 'GET')).toHaveLength(0);
});

it.each([response(503), response(200, { role: 'viewer', editorAllowed: true }), response(200, {})])(
  'keeps editing blocked on failed or malformed capability responses and permits retry', async invalid => {
    let result = invalid;
    vi.spyOn(window, 'open');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/building-control/buildings') return response(200, [north]);
      if (url.endsWith('/access')) return response(200, { role: 'editor' });
      if (url.endsWith('/capabilities')) return result;
      return response(200, []);
    }));
    render(<Dashboard account={account} />);
    await openBuildingMore();
    await screen.findByText(/Could not check editing access/);
    const edit = screen.getByRole('button', { name: 'Edit details' }) as HTMLButtonElement;
    expect(edit.disabled).toBe(true);
    fireEvent.click(edit);
    expect(screen.queryByLabelText('Building name')).toBeNull();
    result = response(200, { role: 'editor', editorAllowed: true });
    fireEvent.click(screen.getByRole('button', { name: 'Retry editing access' }));
    fireEvent.click(await findReadyEdit());
    await waitFor(() => expect((screen.getByLabelText('Building name') as HTMLInputElement).disabled).toBe(false));
    expect(window.open).not.toHaveBeenCalled();
  }
);

it('ignores a cancelled capability response from an earlier account', async () => {
  let first!: (value: ReturnType<typeof response>) => void;
  let checks = 0;
  vi.spyOn(window, 'open');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) {
      checks++;
      if (checks === 1) return new Promise<ReturnType<typeof response>>(resolve => { first = resolve; });
      return new Promise<ReturnType<typeof response>>(() => {});
    }
    return response(200, []);
  }));
  const { rerender } = render(<Dashboard account={account} />);
  await openBuildingMore();
  await waitFor(() => expect(first).toBeTypeOf('function'));
  rerender(<Dashboard account={{ ...account, userId: 'user-2' }} />);
  await openBuildingMore();
  await waitFor(() => expect(checks).toBeGreaterThanOrEqual(2));
  await act(async () => first(response(200, { role: 'editor', editorAllowed: true })));
  const edit = screen.getByRole('button', { name: 'Edit details' }) as HTMLButtonElement;
  expect(edit.disabled).toBe(false);
  fireEvent.click(edit);
  expect(screen.getByLabelText('Building name')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save details' })).toBeNull();
  expect(window.open).not.toHaveBeenCalled();
});

it('does not unlock another building when a cancelled capability check completes', async () => {
  let first!: (value: ReturnType<typeof response>) => void;
  vi.spyOn(window, 'open');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north, { ...south, role: 'editor' }]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith(`/buildings/${north.id}/capabilities`))
      return new Promise<ReturnType<typeof response>>(resolve => { first = resolve; });
    if (url.endsWith('/capabilities')) return new Promise<ReturnType<typeof response>>(() => {});
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  await openBuildingMore();
  await waitFor(() => expect(first).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('button', { name: 'Select South Annex' }));
  await openBuildingMore();
  await screen.findByText(/^Checking editing access/);
  await act(async () => first(response(200, { role: 'editor', editorAllowed: true })));
  const edit = screen.getByRole('button', { name: 'Edit details' }) as HTMLButtonElement;
  expect(edit.disabled).toBe(false);
  fireEvent.click(edit);
  expect(screen.getByLabelText('Building name')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save details' })).toBeNull();
  expect(window.open).not.toHaveBeenCalled();
});

it('retains an invitation draft while owner access needs MFA and recovers', async () => {
  let deny = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/access')) return deny
      ? response(403, { type: 'urn:devices:problem:mfa-required' }) : response(200, { role: 'owner' });
    if (url.includes('/members?')) return response(200, []);
    return response(200, []);
  }));
  render(<RecheckDashboard members />);
  fireEvent.click(await screen.findByRole('tab', { name: 'Invitations' }));
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'invite@example.test' } });
  deny = true;
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  await screen.findByRole('button', { name: 'Verify' });
  expect(screen.queryByRole('textbox', { name: 'Email address' })).toBeNull();
  deny = false;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh access' }));
  expect((await screen.findByLabelText('Email address') as HTMLInputElement).value).toBe('invite@example.test');
});

it('retains an owner role draft through MFA recovery after a rejected update', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/access')) return response(200, { role: 'owner' });
    if (url.includes('/members?')) return response(200, [{ userAccountId: secondBuildingId, role: 'viewer' }]);
    if (url.endsWith(`/members/${secondBuildingId}`) && init?.method === 'PUT')
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId={account.userId} onMembershipChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: `Modify member ${secondBuildingId}` }));
  fireEvent.change(await screen.findByLabelText(`Change role for ${secondBuildingId}`), { target: { value: 'editor' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change role' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await screen.findByRole('button', { name: 'Verify' });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh access' }));
  expect((await screen.findByLabelText(`Change role for ${secondBuildingId}`) as HTMLSelectElement).value).toBe('editor');
});

it.each(['editor', 'denied'])('discards owner drafts after definitive access loss: %s', async loss => {
  let access = 'owner';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/access')) return access === 'denied'
      ? response(403) : response(200, { role: access });
    if (url.includes('/members?')) return response(200, [{ userAccountId: secondBuildingId, role: 'viewer' }]);
    return response(200, []);
  }));
  render(<RecheckDashboard members />);
  fireEvent.click(await screen.findByRole('button', { name: `Modify member ${secondBuildingId}` }));
  fireEvent.change(await screen.findByLabelText(`Change role for ${secondBuildingId}`), { target: { value: 'editor' } });
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(screen.getByRole('tab', { name: 'Invitations' }));
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'invite@example.test' } });
  access = loss;
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  if (loss === 'denied') await screen.findByText('Building access is unavailable or no longer permitted.');
  else await screen.findByText('Role: Editor');
  access = 'owner';
  if (loss === 'denied') fireEvent.click(screen.getByRole('button', { name: 'Refresh access' }));
  else {
    fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
    fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  }
  expect((await screen.findByLabelText('Email address') as HTMLInputElement).value).toBe('');
  fireEvent.click(screen.getByRole('tab', { name: 'Members' }));
  fireEvent.click(await screen.findByRole('button', { name: `Modify member ${secondBuildingId}` }));
  expect((await screen.findByLabelText(`Change role for ${secondBuildingId}`) as HTMLSelectElement).value).toBe('viewer');
});

it('preserves an in-flight invitation marker when owner access is lost', async () => {
  let access = 'owner';
  let finish!: (value: ReturnType<typeof response>) => void;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/access')) return response(200, { role: access });
    if (url.includes('/members?')) return response(200, []);
    if (url.endsWith('/invitations') && init?.method === 'POST')
      return new Promise<ReturnType<typeof response>>(resolve => { finish = resolve; });
    if (url.includes('/attempts/') && url.endsWith('/reconcile')) return response(200, { status: 'completed' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<RecheckDashboard members />);
  fireEvent.click(await screen.findByRole('tab', { name: 'Invitations' }));
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'invite@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  access = 'editor';
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  await screen.findByText('Role: Editor');
  expect(screen.getByText('An invitation update still needs checking by an owner on this browser. You can leave this page.')).toBeTruthy();
  await act(async () => { finish(response(202)); });
  access = 'owner';
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  await screen.findByText(/invitation update needs to be checked/i);
  expect((screen.getByLabelText('Email address') as HTMLInputElement).value).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Check invitation update' }));
  await screen.findByText(/invitation update was checked/i);
  expect(fetcher.mock.calls.filter(([url, init]) => url.endsWith('/invitations') && init?.method === 'POST')).toHaveLength(1);
});

it.each(['editor', 'denied'])('shows a retained invitation warning after reopening as %s', async access => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'invitation');
  store.add();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'editor' }]);
    if (url.endsWith('/access')) return access === 'denied' ? response(403) : response(200, { role: access });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId={account.userId} onMembershipChanged={() => {}} />);
  await screen.findByText('An invitation update still needs checking by an owner on this browser. You can leave this page.');
});

it('moves focus out of owner controls when invitation reconciliation loses access', async () => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'invitation');
  store.add();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/access')) return response(200, { role: 'owner' });
    if (url.includes('/attempts/')) return response(403);
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId={account.userId} onMembershipChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('tab', { name: 'Invitations' }));
  const check = await screen.findByRole('button', { name: 'Check invitation update' });
  check.focus();
  fireEvent.click(check);
  await screen.findByText('Building access is unavailable or no longer permitted.');
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Building access' }));
});

it.each([false, true])('handles focus after account recheck denies owner access (user moved: %s)', async moved => {
  let release!: (value: ReturnType<typeof response>) => void;
  let accessReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/accounts/me') return response(200, account);
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/access')) return ++accessReads === 1 ? response(200, { role: 'owner' }) :
      new Promise<ReturnType<typeof response>>(resolve => { release = resolve; });
    if (url.includes('/members?')) return response(200, [{ userAccountId: secondBuildingId, role: 'viewer' }]);
    return response(200, []);
  }));
  render(<AccountBoundary>{value => <BuildingMembers buildingId={buildingId} accountId={value.userId}
    onMembershipChanged={() => {}} />}</AccountBoundary>);
  fireEvent.click(await screen.findByRole('button', { name: `Modify member ${secondBuildingId}` }));
  const role = await screen.findByLabelText(`Change role for ${secondBuildingId}`);
  await waitFor(() => expect((role as HTMLSelectElement).disabled).toBe(false));
  role.focus();
  fireEvent.focus(window);
  const home = screen.getByRole('link', { name: 'Building systems' });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  if (moved) {
    screen.getByRole('button', { name: 'Account menu' }).focus();
    home.focus();
  }
  await act(async () => { release(response(403)); });
  await screen.findByText('Building access is unavailable or no longer permitted.');
  expect(document.activeElement).toBe(moved ? home : screen.getByRole('heading', { name: 'Building access' }));
});

it.each([false, true])('waits for the building list before restoring access-loss focus (user moved: %s)', async moved => {
  let releaseList!: (value: ReturnType<typeof response>) => void;
  let lists = 0;
  let accesses = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/accounts/me') return response(200, account);
    if (url === '/api/building-control/buildings') return ++lists === 1 ? response(200, [{ ...north, role: 'owner' }]) :
      new Promise<ReturnType<typeof response>>(resolve => { releaseList = resolve; });
    if (url.endsWith('/access')) return ++accesses === 1 ? response(200, { role: 'owner' }) : response(403);
    if (url.includes('/members?')) return response(200, [{ userAccountId: secondBuildingId, role: 'viewer' }]);
    return response(200, []);
  }));
  render(<AccountBoundary>{value => <PeopleAccess account={value} />}</AccountBoundary>);
  fireEvent.click(await screen.findByRole('button', { name: `Modify member ${secondBuildingId}` }));
  const role = await screen.findByLabelText(`Change role for ${secondBuildingId}`);
  await waitFor(() => expect((role as HTMLSelectElement).disabled).toBe(false));
  role.focus();
  fireEvent.focus(window);
  const home = screen.getByRole('link', { name: 'Building systems' });
  await waitFor(() => expect(releaseList).toBeTypeOf('function'));
  expect(screen.queryByRole('button', { name: 'Change role' })).toBeNull();
  if (moved) {
    screen.getByRole('button', { name: 'Account menu' }).focus();
    home.focus();
  }
  await act(async () => { releaseList(response(200, [{ ...north, role: 'owner' }])); });
  await screen.findByText('Building access is unavailable or no longer permitted.');
  await waitFor(() => expect(document.activeElement)
    .toBe(moved ? home : screen.getByRole('heading', { name: 'Building access' })));
});

it('lets a non-owner retry checking unavailable invitation recovery storage', async () => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'invitation');
  store.add();
  const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage unavailable'); });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'editor' }]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId={account.userId} onMembershipChanged={() => {}} />);
  await screen.findByText(/invitation recovery is unavailable/i);
  read.mockRestore();
  const retry = screen.getByRole('button', { name: 'Try again' });
  retry.focus();
  fireEvent.click(retry);
  await screen.findByText(/an invitation update still needs checking by an owner on this browser/i);
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Building access' }));
});

it('allows leaving an uncertain membership update after access loss and requires an owner check', async () => {
  let access = 'owner';
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/access')) return access === 'denied' ? response(403) : response(200, { role: access });
    if (url.includes('/members?')) return response(200, [{ userAccountId: secondBuildingId, role: 'viewer' }]);
    if (url.endsWith(`/members/${secondBuildingId}`) && init?.method === 'PUT') {
      expect(new Headers(init.headers).get('X-Membership-Attempt')).toMatch(/^[a-f0-9-]{36}$/);
      return response(503);
    }
    if (url.includes('/membership/attempts/')) return response(200, { status: 'fenced' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<RecheckDashboard members />);
  fireEvent.click(await screen.findByRole('button', { name: `Modify member ${secondBuildingId}` }));
  const role = await screen.findByLabelText(`Change role for ${secondBuildingId}`);
  await waitFor(() => expect((role as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(role, { target: { value: 'editor' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change role' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await screen.findByText(/membership update could not be confirmed/i);
  expect(JSON.stringify(window.localStorage)).not.toContain(secondBuildingId);
  access = 'denied';
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  await screen.findByText('Building access is unavailable or no longer permitted.');
  await screen.findByText(/membership update needs checking before further membership changes/i);
  access = 'owner';
  fireEvent.click(screen.getByRole('button', { name: 'Refresh access' }));
  const check = await screen.findByRole('button', { name: 'Check membership update' });
  check.focus();
  fireEvent.click(check);
  await screen.findByText(/membership update was checked/i);
  expect(fetcher.mock.calls.filter(([url, init]) => url.endsWith(`/members/${secondBuildingId}`) && init?.method === 'PUT')).toHaveLength(1);
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/membership/attempts/'))).toHaveLength(1);
  await waitFor(() => expect(window.localStorage.length).toBe(1));
});

it('keeps a membership marker and disables mutations when reconciliation is capacity limited', async () => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership');
  store.add();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role: 'owner' }]);
    if (url.endsWith('/access')) return response(200, { role: 'owner' });
    if (url.includes('/membership/attempts/')) return response(429, { type: 'urn:devices:problem:membership-attempt-limit' });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId={account.userId} onMembershipChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check membership update' }));
  await screen.findByText(/membership recovery capacity was reached/i);
  expect(window.localStorage.length).toBe(2);
  expect((screen.getByRole('button', { name: 'Leave building' }) as HTMLButtonElement).disabled).toBe(true);
});

it.each(['fenced', 'completed'])('recovers a signed-in user leave after the building disappears (%s)', async status => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', account.userId);
  const attempt = store.add(true);
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/building-control/buildings') return response(200, []);
    if (url === `/api/building-control/membership-attempts/${buildingId}/${attempt}/reconcile` &&
        init?.method === 'POST') return response(200, { status });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  const check = await screen.findByRole('button', { name: 'Check pending leave' });
  expect(screen.queryByText(buildingId)).toBeNull();
  check.focus();
  fireEvent.click(check);
  const outcome = await screen.findByText(/building leave was checked/i);
  await waitFor(() => expect(document.activeElement).toBe(outcome));
  expect(window.localStorage.length).toBe(1);
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/membership-attempts/'))).toHaveLength(1);
});

it('does not expose another account pending leave after an account switch', async () => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', 'another-account');
  store.add(true);
  vi.stubGlobal('fetch', vi.fn(async () => response(200, [])));
  render(<Dashboard account={account} />);
  await screen.findByText('No buildings are available.');
  expect(screen.queryByRole('button', { name: 'Check pending leave' })).toBeNull();
  expect(window.localStorage.length).toBe(2);
});

it('discards the add-building draft when the form is closed', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  uninstallNavigation = installNavigation();
  const confirm = vi.spyOn(window, 'confirm');
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'Draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('link', { name: 'Building Control' }));
  expect(confirm).not.toHaveBeenCalled();
  expect(window.location.pathname).toBe('/building-control/');
});

it('blocks leaving building access while a membership update is pending', async () => {
  let release!: (value: ReturnType<typeof response>) => void;
  vi.stubGlobal('alert', vi.fn());
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/membership') && init?.method === 'DELETE')
      return new Promise<ReturnType<typeof response>>(resolve => { release = resolve; });
    return response(200, []);
  }));
  uninstallNavigation = installNavigation();
  render(<><a href="/people">Users & access</a>
    <BuildingMembers buildingId={buildingId} accountId={account.userId} onMembershipChanged={() => {}} /></>);
  fireEvent.click(await screen.findByRole('button', { name: 'Leave building' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('link', { name: 'Users & access' }));
  expect(window.location.pathname).toBe('/');
  expect(vi.mocked(window.alert)).toHaveBeenCalledOnce();
  await act(async () => { release(response(409, { type: 'urn:devices:problem:last-building-owner' })); });
  expect(await screen.findByText(/retain at least one owner/i)).toBeTruthy();
});

it('allows More to close when unrelated work is pending', async () => {
  window.history.replaceState({}, '', `/?buildingId=${buildingId}`);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  function PendingElsewhere() {
    useNavigationGuard('pending');
    return <Dashboard account={account} />;
  }
  render(<PendingElsewhere />);
  await openBuildingMore();
  const more = screen.getByRole('button', { name: 'More actions for North Campus' });
  fireEvent.click(more);
  expect(more.getAttribute('aria-expanded')).toBe('false');
});

it('uses the injected map configuration and retains privacy controls and attribution', async () => {
  const fetcher = vi.fn(async (_url: string) => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  }));
  vi.stubGlobal('fetch', fetcher);
  engine.create.mockResolvedValue({
    setBuildings: engine.update, setLocationPicker: engine.setLocationPicker,
    setLocationPreview: engine.setLocationPreview, getView: engine.getView, resize: vi.fn(), destroy: engine.destroy,
    start: (ready: () => void) => ready()
  });
  render(<BuildingMap buildings={[north]} selectedId={null} onSelectionChange={vi.fn()}
    renderBuildingActions={actions} />);

  expect(fetcher).not.toHaveBeenCalled();
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  const mapPanel = screen.getByRole('region', { name: 'Building map' });
  const mapFooter = mapPanel.querySelector<HTMLElement>('.building-map-footer');
  expect(mapFooter).not.toBeNull();
  expect(within(mapFooter!).queryByRole('button', { name: 'Stop loading map' })).toBeNull();
  expect(within(mapFooter!).getByRole('button', { name: 'Map privacy' })).toBeTruthy();
  expect(within(mapFooter!).getByRole('link', { name: attribution.attributionText }).getAttribute('href'))
    .toBe(attribution.attributionUrl);
  expect(screen.getAllByRole('link', { name: attribution.attributionText })).toHaveLength(1);
  expect(screen.queryByRole('link', { name: 'OpenStreetMap' })).toBeNull();
  expect(engine.create.mock.calls[0]?.[1]).toBe('https://tiles.example.test/{z}/{x}/{y}.png');
});

it('suspends map imagery during access rechecks and restores the current selection afterward', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  })));
  const { rerender } = render(<BuildingMap buildings={[north]} selectedId={north.id}
    onSelectionChange={vi.fn()} renderBuildingActions={actions} active />);
  await waitFor(() => expect(engine.update).toHaveBeenLastCalledWith([north], north.id, [north]));
  rerender(<BuildingMap buildings={[north]} selectedId={north.id}
    onSelectionChange={vi.fn()} renderBuildingActions={actions} active={false} />);
  expect(engine.destroy).toHaveBeenCalledOnce();
  rerender(<BuildingMap buildings={[north]} selectedId={north.id}
    onSelectionChange={vi.fn()} renderBuildingActions={actions} active />);
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(engine.update).toHaveBeenCalledTimes(2));
  expect(engine.update).toHaveBeenLastCalledWith([north], north.id, [north]);
});

it('places dashboard invitations between the introduction and map workspace', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  const { container } = render(<Dashboard account={account} />);
  const workspace = await screen.findByRole('region', { name: 'Building map' });
  const invitations = container.querySelector('.dashboard-invitations');
  expect(invitations).not.toBeNull();
  const intro = container.querySelector('.dashboard-intro');
  expect(intro).not.toBeNull();
  expect(intro!.compareDocumentPosition(invitations!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(invitations!.compareDocumentPosition(workspace) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Map privacy' })).toHaveLength(1);
  expect(within(workspace).getByRole('button', { name: 'Map privacy' })).toBeTruthy();
});

it.each([false, true])('suspends dashboard imagery through a failed recheck and preserves list-only=%s', async listOnly => {
  preferMap();
  let listRequests = 0;
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings')
      return ++listRequests === 2 ? response(503) : response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<RecheckDashboard />);
  await waitFor(() => expect(engine.update).toHaveBeenCalled());
  if (listOnly) {
    fireEvent.click(screen.getAllByRole('button', { name: 'Map privacy' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Turn off map' }));
  }
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  expect(engine.destroy).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  const alert = await screen.findByText(/buildings could not be loaded/i);
  expect(engine.create).toHaveBeenCalledOnce();
  fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Select North Campus' });
  if (listOnly) {
    expect(screen.getByText(/map is not loaded/i)).toBeTruthy();
    expect(engine.create).toHaveBeenCalledOnce();
  } else {
    await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  }
});

it('keeps the collapsed More actions group hidden in the rendered layout', async () => {
  injectShellStyles();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  const more = await screen.findByRole('button', { name: 'More actions for North Campus' });
  const panel = document.getElementById(more.getAttribute('aria-controls')!);
  expect(panel?.hidden).toBe(true);
  expect(getComputedStyle(panel!).display).toBe('none');

  fireEvent.click(more);
  expect(panel?.hidden).toBe(false);
  expect(getComputedStyle(panel!).display).toBe('grid');
  fireEvent.keyDown(panel!, { key: 'Escape' });
  expect(panel?.hidden).toBe(true);
  expect(getComputedStyle(panel!).display).toBe('none');
  expect(document.activeElement).toBe(more);
});

it('compacts the empty invitation state without hiding recovery or invite actions', async () => {
  injectShellStyles();
  let invitationRequests = 0;
  const invitation = {
    id: '0195b7d0-96d1-7b11-9d8a-7744b0d1c518',
    buildingId: north.id,
    buildingName: north.name,
    email: 'invitee@example.test',
    role: 'editor',
    expiresAt: '2025-03-01T12:00:00Z'
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.startsWith('/api/building-control/invitations?')) {
      invitationRequests++;
      return invitationRequests === 1 ? response(503) : response(200, [invitation]);
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  const panel = await screen.findByRole('region', { name: 'Your building invitations' });
  expect(await screen.findByRole('button', { name: 'Refresh invitations' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh invitations' }));
  const accept = await screen.findByRole('button', { name: /Accept invitation/ });
  expect(accept).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Previous invitations' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Next invitations' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Refresh invitations' })).toBeTruthy();

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.startsWith('/api/building-control/invitations?')) return response(200, []);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh invitations' }));
  expect(await screen.findByText('No pending invitations.')).toBeTruthy();
  const pagination = panel.querySelector<HTMLElement>('.pagination');
  expect(pagination).not.toBeNull();
  expect(getComputedStyle(pagination!).display).toBe('none');
  expect(screen.queryByRole('button', { name: 'Previous invitations' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Next invitations' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Refresh invitations' })).toBeNull();
});

it('navigates map markers to instrumentation without replacing accessible list selection', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  })));
  engine.create.mockResolvedValue({
    setBuildings: engine.update, setLocationPicker: engine.setLocationPicker,
    setLocationPreview: engine.setLocationPreview, getView: engine.getView, resize: vi.fn(), destroy: engine.destroy,
    start: (ready: () => void) => ready()
  });
  const selected = vi.fn();
  render(<BuildingMap buildings={[north, south]} selectedId={null} onSelectionChange={selected}
    renderBuildingActions={actions} />);
  await waitFor(() => expect(engine.update).toHaveBeenCalled());

  const markerSelected = engine.create.mock.calls[0]?.[2] as ((id: string | null) => void) | undefined;
  expect(markerSelected).toBeTypeOf('function');
  uninstallNavigation = installNavigation();
  act(() => markerSelected?.(north.id));
  expect(window.location.pathname).toBe('/instrumentation/');
  expect(window.location.search).toBe(`?buildingId=${north.id}`);
  expect(selected).not.toHaveBeenCalled();
});

it('restores a filtered-out selected row when clearing it is rejected', async () => {
  const changes = vi.fn((id: string | null) => id !== null);
  render(<BuildingMap buildings={[north, south]} selectedId={north.id} onSelectionChange={changes}
    renderBuildingActions={actions} />);

  fireEvent.change(screen.getByRole('searchbox', { name: 'Search buildings' }), { target: { value: 'South' } });

  expect(changes).toHaveBeenCalledWith(null);
  expect(screen.getByRole('button', { name: 'Select North Campus' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Open building' })).toBeTruthy();
  expect((screen.getByRole('searchbox', { name: 'Search buildings' }) as HTMLInputElement).value).toBe('');
});

it('warns for dirty details and keeps their selected row available when the warning is declined', async () => {
  uninstallNavigation = installNavigation();
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north, south]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Uncommitted name' } });
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search buildings' }), { target: { value: 'South' } });

  expect(confirm).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Select North Campus' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'More actions for North Campus' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Lighting Instrumentation' })).toBeTruthy();
  expect((screen.getByRole('searchbox', { name: 'Search buildings' }) as HTMLInputElement).value).toBe('');
});

it('warns before navigating away from a dirty creation draft', async () => {
  uninstallNavigation = installNavigation();
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'Uncommitted building' } });

  fireEvent.click(screen.getByRole('link', { name: 'Lighting Instrumentation' }));

  expect(confirm).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe('/');
});

it('blocks navigation during creation and opens the new building editor after success', async () => {
  uninstallNavigation = installNavigation();
  const alert = vi.fn();
  vi.stubGlobal('alert', alert);
  let finishCreate!: (result: ReturnType<typeof response>) => void;
  const created = {
    id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1'
  };
  let listRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings')
      return options?.method === 'POST'
        ? new Promise<ReturnType<typeof response>>(resolve => { finishCreate = resolve; })
        : response(200, listRequests++ === 0 ? [north] : [north, { ...created, role: 'owner' }]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await waitFor(() => expect(finishCreate).toBeTypeOf('function'));

  fireEvent.click(screen.getByRole('link', { name: 'Lighting Instrumentation' }));
  expect(alert).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe('/');

  await act(async () => finishCreate(response(201, created)));
  await waitFor(() => expect(window.location.pathname).toBe('/building-control/'));
  expect(window.location.search).toBe(`?editDesign=1&returnTo=dashboard&buildingId=${secondBuildingId}`);
  expect(alert).toHaveBeenCalledOnce();
});

it('preserves another dirty draft and offers the new editor when automatic navigation is declined', async () => {
  uninstallNavigation = installNavigation();
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  const created = { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  let createdOnServer = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') {
      if (options?.method === 'POST') {
        createdOnServer = true;
        return response(201, created);
      }
      return response(200, createdOnServer ? [north, { ...created, role: 'owner' }] : [north]);
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Uncommitted details' } });
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));

  const message = await screen.findByText(/Building created\. Finish or discard/);
  expect(confirm).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe('/');
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Uncommitted details');
  const editorLink = within(message).getByRole('link', { name: 'Edit design' });
  expect(editorLink.getAttribute('href')).toBe(`/building-control/?editDesign=1&returnTo=dashboard&buildingId=${secondBuildingId}`);
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  fireEvent.click(editorLink);
  expect(window.location.pathname).toBe('/building-control/');
  expect(window.location.search).toBe(`?editDesign=1&returnTo=dashboard&buildingId=${secondBuildingId}`);
});

it.each([200, 503])('refreshes authoritative floor counts after creation (catalog status: %s)', async status => {
  preferMap();
  const created = {
    id: secondBuildingId, name: 'New building', latitude: 0, longitude: 0, detailsRevision: '1'
  };
  const authorized = { ...created, role: 'owner', floorCount: 1 };
  let createdOnServer = false;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') {
      if (init?.method === 'POST') {
        createdOnServer = true;
        return response(201, created);
      }
      return createdOnServer ? response(status, [north, authorized]) : response(200, [north]);
    }
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '0' } });
  fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '0' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  if (status === 200) {
    await screen.findByRole('button', { name: 'Select New building' });
    await screen.findByText('1 floor');
    await waitFor(() => expect(engine.update).toHaveBeenLastCalledWith(
      expect.arrayContaining([authorized]), expect.anything(), expect.arrayContaining([authorized])
    ));
  } else {
    await screen.findByText('Buildings could not be loaded. Please try again.');
    expect(screen.queryByRole('link', { name: 'Lighting Instrumentation' })).toBeNull();
    expect(screen.getByText('Building created.')).toBeTruthy();
  }
  expect(fetcher.mock.calls.filter(([url, init]) =>
    url === '/api/building-control/buildings' && init?.method === 'POST')).toHaveLength(1);
  expect(fetcher.mock.calls.filter(([url, init]) =>
    url === '/api/building-control/buildings' && init?.method !== 'POST')).toHaveLength(2);
  expect(window.location.pathname).toBe('/building-control/');
  expect(window.location.search).toBe(`?editDesign=1&returnTo=dashboard&buildingId=${secondBuildingId}`);
});

it('blocks navigation while details are uncertain and until reconciliation succeeds', async () => {
  uninstallNavigation = installNavigation();
  const alert = vi.fn();
  vi.stubGlobal('alert', alert);
  let finishCheck!: (result: ReturnType<typeof response>) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(503);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`)
      return new Promise<ReturnType<typeof response>>(resolve => { finishCheck = resolve; });
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Draft name' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();

  fireEvent.click(screen.getByRole('link', { name: 'Lighting Instrumentation' }));
  expect(alert).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe('/');

  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(finishCheck).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('link', { name: 'Lighting Instrumentation' }));
  expect(alert).toHaveBeenCalledTimes(2);
  expect(window.location.pathname).toBe('/');

  await act(async () => finishCheck(response(200, {
    id: north.id, name: north.name, latitude: north.latitude, longitude: north.longitude, detailsRevision: '2'
  })));
  await screen.findByText('Current building details loaded. Review them before saving.');
  fireEvent.click(screen.getByRole('link', { name: 'Lighting Instrumentation' }));
  expect(window.location.pathname).toBe('/instrumentation/');
});

it('applies current selection and filters after initialization without recreating the map', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  })));
  let complete!: (handle: {
    setBuildings: typeof engine.update; setLocationPicker: typeof engine.setLocationPicker;
    setLocationPreview: typeof engine.setLocationPreview; getView: typeof engine.getView;
    resize: () => void; destroy: typeof engine.destroy; start: (ready: () => void) => void;
  }) => void;
  engine.create.mockReturnValue(new Promise(resolve => { complete = resolve; }));
  function Fixture(): React.JSX.Element {
    const [selectedId, setSelectedId] = useState<string | null>(north.id);
    return <BuildingMap buildings={[north, south]} selectedId={selectedId}
      onSelectionChange={setSelectedId} renderBuildingActions={actions} />;
  }
  render(<Fixture />);
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  const selectedBadge = screen.getByRole('status', { name: 'Selected: North Campus' });
  expect(selectedBadge.textContent).toBe('Selected');
  expect(selectedBadge.parentElement).toBe(screen.getByRole('button', { name: 'Select North Campus' }).parentElement);
  expect(screen.queryByText('Selected: North Campus')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Select South Annex' }));
  expect(screen.queryByRole('status', { name: 'Selected: North Campus' })).toBeNull();
  expect(screen.getByRole('status', { name: 'Selected: South Annex' }).textContent).toBe('Selected');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'South' } });
  await act(async () => {
    complete({
      setBuildings: engine.update, setLocationPicker: engine.setLocationPicker,
      setLocationPreview: engine.setLocationPreview, getView: engine.getView,
      resize: vi.fn(), destroy: engine.destroy, start: (ready: () => void) => ready()
    });
  });
  expect(engine.update).toHaveBeenLastCalledWith([south], south.id, [north, south]);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'North' } });
  await waitFor(() => expect(engine.update).toHaveBeenLastCalledWith([north], null, [north, south]));
  expect(engine.create).toHaveBeenCalledOnce();
  expect(engine.destroy).not.toHaveBeenCalled();
});

it('supports explicit list-only choice and keeps selection and search synchronized', async () => {
  injectShellStyles();
  window.innerWidth = 390;
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('fetch', vi.fn(async () => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  })));
  const changes = vi.fn();
  function Fixture(): React.JSX.Element {
    const [selectedId, setSelectedId] = useState<string | null>(north.id);
    const [enabled, setEnabled] = useState(true);
    return <><button type="button" onClick={() => setEnabled(value => !value)}>
      {enabled ? 'Turn off map' : 'Load map'}</button>
      <BuildingMap mapEnabled={enabled} buildings={[north, south]} selectedId={selectedId} onSelectionChange={id => {
      changes(id);
      setSelectedId(id);
    }} renderBuildingActions={actions} /></>;
  }
  engine.create.mockResolvedValue({
    setBuildings: engine.update, setLocationPicker: engine.setLocationPicker,
    setLocationPreview: engine.setLocationPreview, getView: engine.getView, resize: vi.fn(), destroy: engine.destroy,
    start: (ready: () => void) => ready()
  });
  render(<Fixture />);
  await waitFor(() => expect(engine.update).toHaveBeenCalled());
  expect(screen.getByRole('button', { name: 'Hide map' }).getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('link', { name: attribution.attributionText })).toBeTruthy();
  const mapPanel = screen.getByRole('region', { name: 'Building map' });
  fireEvent.click(screen.getByRole('button', { name: 'Hide map' }));
  expect(mapPanel.classList.contains('building-map-panel--expanded')).toBe(false);
  expect(shellStyles).toContain('.building-map-panel:not(.building-map-panel--expanded) > :not(.building-map-footer):not(.building-map-feedback) { display: none; }');
  expect(shellStyles).toContain('.building-map-panel:not(.building-map-panel--expanded) .building-map-credit { display: none; }');
  expect(screen.getByRole('button', { name: 'Turn off map' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Show map' }));
  expect(screen.getByRole('link', { name: attribution.attributionText })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Turn off map' }));
  expect(screen.queryByRole('link', { name: attribution.attributionText })).toBeNull();
  expect(screen.getByText(/map is not loaded/i)).toBeTruthy();
  expect(within(mapPanel).getByText(/Map imagery is off/)).toBeTruthy();
  expect(within(mapPanel).queryByText(/Select a building marker/)).toBeNull();
  expect(engine.destroy).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Load map' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  expect(within(mapPanel).getByText(/Select a building marker/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Turn off map' }));
  expect(screen.queryByRole('link', { name: attribution.attributionText })).toBeNull();
  expect(screen.getByRole('button', { name: 'Select North Campus' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('Location not set')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Select South Annex' }));
  expect(changes).toHaveBeenCalledWith(south.id);
  expect(screen.getByRole('button', { name: 'Select South Annex' }).getAttribute('aria-pressed')).toBe('true');

  fireEvent.change(screen.getByRole('searchbox', { name: 'Search buildings' }), { target: { value: 'North' } });
  expect(changes).toHaveBeenLastCalledWith(null);
  expect(screen.getByRole('button', { name: 'Select North Campus' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByRole('button', { name: 'Select South Annex' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  expect(screen.getByRole('button', { name: 'Select North Campus' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByRole('button', { name: 'Select South Annex' }).getAttribute('aria-pressed')).toBe('false');
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search buildings' }), { target: { value: south.id.toUpperCase() } });
  expect(screen.getByRole('button', { name: 'Select South Annex' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Select North Campus' })).toBeNull();
});

it('switches selected building and direct actions through the dashboard without map coordinates', async () => {
  uninstallNavigation = installNavigation();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north, south]);
    if (url.endsWith('/access')) return response(200, { role: 'viewer' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  const first = await screen.findByRole('button', { name: 'Select North Campus' });
  expect(first.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('link', { name: 'Edit design' }).getAttribute('href'))
    .toBe(`/building-control/?editDesign=1&returnTo=dashboard&buildingId=${north.id}`);
  fireEvent.click(screen.getByRole('button', { name: 'Select South Annex' }));
  expect(screen.getByRole('button', { name: 'Select South Annex' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('link', { name: 'Building Control' }).getAttribute('href'))
    .toBe(`/building-control/?buildingId=${south.id}`);
  expect(screen.queryByRole('link', { name: 'Edit design' })).toBeNull();
  expect(new URLSearchParams(window.location.search).get('buildingId')).toBe(south.id);
});

it('reports map settings and renderer failures with retry while preserving the list', async () => {
  let configRequests = 0;
  const fetcher = vi.fn(async (url: string) => {
    if (url === '/map/config') return ++configRequests === 1 ? response(503) :
      response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north, south]);
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  engine.create.mockRejectedValueOnce(new Error('WebGL unavailable'))
    .mockResolvedValueOnce({
      setBuildings: engine.update, setLocationPicker: engine.setLocationPicker,
      setLocationPreview: engine.setLocationPreview, getView: engine.getView, resize: vi.fn(), destroy: engine.destroy,
      start: (ready: () => void) => ready()
    });
  render(<Dashboard account={account} />);
  expect((await screen.findByText(/Map settings could not be loaded/)).textContent).toContain('Map settings');
  expect(screen.queryByRole('link', { name: attribution.attributionText })).toBeNull();
  await screen.findByRole('button', { name: 'Select North Campus' });
  fireEvent.click(screen.getByRole('button', { name: 'Retry map settings' }));
  fireEvent.click(screen.getAllByRole('button', { name: 'Map privacy' })[0]);
  await screen.findByText('tiles.example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Load map' }));
  expect((await screen.findByText(/map could not be loaded/i)).textContent).toContain('list');
  expect(screen.queryByRole('link', { name: attribution.attributionText })).toBeNull();
  expect(screen.getByRole('button', { name: 'Select South Annex' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Try loading the map again' }));
  expect(document.activeElement).toBe(within(screen.getByRole('region', { name: 'Building map' }))
    .getByRole('button', { name: 'Map privacy' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(engine.update).toHaveBeenCalled());
});

it('displays authorized roles, exposes edit only to editors, and handles MFA step-up and server state', async () => {
  let updateRequests = 0;
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings')
      return response(200, [{ ...north, name: updateRequests > 1 ? 'Updated Campus' : north.name }]);
    if (options?.method === 'PUT') {
      updateRequests++;
      return updateRequests === 1
        ? response(403, { type: 'urn:devices:problem:mfa-required' })
        : response(200, {
          id: north.id, name: 'Updated Campus', latitude: 45, longitude: -122, detailsRevision: '2'
        });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  renderBoundDashboard();
  installDefaultCapability();

  await openBuildingMore();
  expect(await screen.findByRole('button', { name: 'Edit details' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Edit design' }).getAttribute('href'))
    .toBe(`/building-control/?editDesign=1&returnTo=dashboard&buildingId=${north.id}`);
  await openDetails();
  const form = screen.getByRole('form', { name: 'Edit building details: North Campus' });
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Updated Campus' } });
  fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '91' } });
  fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '-122' } });
  fireEvent.submit(form);
  expect(await screen.findByText(/latitude from -90 to 90/i)).toBeTruthy();
  expect(updateRequests).toBe(0);

  fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '45' } });
  fireEvent.submit(form);
  await screen.findByRole('button', { name: 'Verify' });
  expect(screen.getByLabelText('Building name')).toBeTruthy();
  const [updateUrl, updateOptions] = fetcher.mock.calls.find(([, options]) => options?.method === 'PUT') ?? [];
  expect(updateUrl).toBe(`/api/building-control/buildings/${north.id}`);
  expect(new Headers(updateOptions?.headers).get('X-CSRF')).toBe('1');
  expect(JSON.parse(String(updateOptions?.body))).toEqual({
    name: 'Updated Campus', latitude: 45, longitude: -122, detailsRevision: '1'
  });
  expect(screen.getByRole('button', { name: 'Save details' })).toBeTruthy();
  expect(updateRequests).toBe(1);
  await completeVerification();
  await screen.findByLabelText('Building name');
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Updated Campus');
  expect((screen.getByLabelText('Latitude') as HTMLInputElement).value).toBe('45');
  expect((screen.getByLabelText('Longitude') as HTMLInputElement).value).toBe('-122');
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  expect(updateRequests).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText('Building details updated.')).toBeTruthy();
});

it('uses map picking to update the edit draft without saving and keeps the marker preview in sync', async () => {
  preferMap();
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  installDefaultCapability();
  await openDetails();

  const chooseOnMap = await screen.findByRole('button', { name: 'Choose on map' }) as HTMLButtonElement;
  await waitFor(() => expect(chooseOnMap.disabled).toBe(false));
  fireEvent.click(chooseOnMap);
  expect(chooseOnMap.getAttribute('aria-pressed')).toBe('true');
  const pickerInstruction = await screen.findByText(
    'Click a point on the map to set the coordinates, or enter them manually.'
  );
  await waitFor(() => expect(document.activeElement).toBe(pickerInstruction));
  expect(screen.getByRole('img', { name: 'Map for choosing a building location.' })).toBeTruthy();
  expect(screen.getByText('Building markers will not navigate while choosing a map location.')).toBeTruthy();
  await waitFor(() => expect(engine.setLocationPicker).toHaveBeenLastCalledWith(expect.any(Function)));
  const onLocationPick = vi.mocked(engine.setLocationPicker).mock.calls.at(-1)?.[0];
  if (!onLocationPick) throw new Error('Expected the map location picker to be active');

  act(() => onLocationPick({ latitude: 52.653128, longitude: -8.398123 }));

  expect((screen.getByLabelText('Latitude') as HTMLInputElement).value).toBe('52.653128');
  expect((screen.getByLabelText('Longitude') as HTMLInputElement).value).toBe('-8.398123');
  expect(document.activeElement).toBe(screen.getByLabelText('Latitude'));
  expect(chooseOnMap.getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByRole('img', {
    name: 'Map of authorized buildings. Select a building marker to open Lighting Instrumentation. The building list provides an accessible alternative.'
  })).toBeTruthy();
  await waitFor(() => expect(engine.setLocationPreview).toHaveBeenLastCalledWith({
    latitude: 52.653128, longitude: -8.398123
  }));
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);

  fireEvent.click(chooseOnMap);
  const mapPanel = screen.getByRole('region', { name: 'Building map' });
  fireEvent.click(within(mapPanel).getByRole('button', { name: 'Cancel' }));
  expect(chooseOnMap.getAttribute('aria-pressed')).toBe('false');
  expect(document.activeElement).toBe(chooseOnMap);
});

it.each(['ready', 'error', 'disabled'] as const)('handles a map style reload during location picking: %s', async outcome => {
  const layer = { tileUrl: 'https://api.maptiler.com/maps/streets-v4/256/{z}/{x}/{y}@2x.png?key=test',
    attributionText: 'MapTiler', attributionUrl: 'https://www.maptiler.com/copyright/', tileSize: 512, maximumLevel: 19 };
  window.localStorage.setItem('devices.map-choice.v1', JSON.stringify({ kind: 'map', origin: 'https://api.maptiler.com' }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config') return response(200, { ...layer, provider: 'maptiler',
      satellite: { ...layer, tileUrl: 'https://api.maptiler.com/maps/satellite-v4/{z}/{x}/{y}.jpg?key=test' } });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  await openDetails();
  const chooseOnMap = screen.getByRole('button', { name: 'Choose on map' });
  await waitFor(() => expect(chooseOnMap).toHaveProperty('disabled', false));
  fireEvent.click(chooseOnMap);
  let release!: () => void;
  engine.create.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({
    setBuildings: engine.update, setLocationPicker: engine.setLocationPicker,
    setLocationPreview: engine.setLocationPreview, getView: engine.getView, resize: vi.fn(), destroy: engine.destroy,
    start: (ready: () => void) => ready()
  }); }));
  fireEvent.click(screen.getByRole('button', { name: 'Layers' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Satellite' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  expect(screen.getByText('Loading the map…')).toBeTruthy();
  expect(chooseOnMap.getAttribute('aria-pressed')).toBe('true');
  if (outcome === 'error') {
    await act(async () => engine.create.mock.calls[1][3]());
    expect(screen.getByText(/The map could not be loaded/)).toBeTruthy();
  } else if (outcome === 'disabled') {
    fireEvent.click(screen.getByRole('button', { name: 'Map privacy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Turn off map' }));
  }
  await act(async () => release());
  if (outcome !== 'ready') {
    expect(chooseOnMap.getAttribute('aria-pressed')).toBe('false');
    if (outcome === 'error') fireEvent.click(screen.getByRole('button', { name: 'Try loading the map again' }));
    else {
      fireEvent.click(screen.getByRole('button', { name: 'Map privacy' }));
      fireEvent.click(screen.getByRole('button', { name: 'Load map' }));
    }
    await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(chooseOnMap).toHaveProperty('disabled', false));
    expect(chooseOnMap.getAttribute('aria-pressed')).toBe('false');
    expect(engine.setLocationPicker).toHaveBeenLastCalledWith(null);
    return;
  }
  await waitFor(() => expect(chooseOnMap.getAttribute('aria-pressed')).toBe('true'));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Layers' }));
  await waitFor(() => expect(engine.setLocationPicker).toHaveBeenLastCalledWith(expect.any(Function)));
  const pick = engine.setLocationPicker.mock.calls.at(-1)?.[0];
  if (!pick) throw new Error('Expected the picker to survive the layer change');
  act(() => pick({ latitude: 52, longitude: -8 }));
  expect(screen.getByLabelText('Latitude')).toHaveProperty('value', '52');
  expect(chooseOnMap.getAttribute('aria-pressed')).toBe('false');
});

it('returns privacy focus to the visible fallback after a failed building recheck', async () => {
  preferMap();
  let requests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config') return response(200, { ...attribution, tileUrl: testMapConfig.tileUrl });
    if (url === '/api/building-control/buildings') return ++requests === 1 ? response(200, [north]) : response(503);
    return response(200, []);
  }));
  render(<RecheckDashboard />);
  await screen.findByRole('button', { name: 'Select North Campus' });
  const original = screen.getByRole('button', { name: 'Map privacy' });
  fireEvent.click(original);
  expect(original.getAttribute('aria-expanded')).toBe('true');
  expect(original.getAttribute('aria-controls')).toBe('map-privacy-panel');
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  fireEvent.click(screen.getByRole('button', { name: 'Toggle account recheck' }));
  await screen.findByText(/Buildings could not be loaded/i);
  const privacy = screen.getByRole('heading', { name: 'Map privacy' }).closest('section')!;
  fireEvent.click(within(privacy).getByRole('button', { name: 'Cancel' }));
  const fallback = screen.getByRole('button', { name: 'Map privacy' });
  expect(fallback).not.toBe(original);
  await waitFor(() => expect(document.activeElement).toBe(fallback));
});

it('provides a direct keyboard route from map picking to manual coordinates', async () => {
  preferMap();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  installDefaultCapability();
  await openDetails();

  const chooseOnMap = await screen.findByRole('button', { name: 'Choose on map' }) as HTMLButtonElement;
  await waitFor(() => expect(chooseOnMap.disabled).toBe(false));
  fireEvent.click(chooseOnMap);
  const pickerInstruction = await screen.findByText(
    'Click a point on the map to set the coordinates, or enter them manually.'
  );
  await waitFor(() => expect(document.activeElement).toBe(pickerInstruction));
  fireEvent.click(screen.getByRole('button', { name: 'Enter coordinates manually' }));

  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Latitude')));
  expect(chooseOnMap.getAttribute('aria-pressed')).toBe('false');
  await waitFor(() => expect(engine.setLocationPicker).toHaveBeenLastCalledWith(null));

  fireEvent.click(chooseOnMap);
  const mapPanel = screen.getByRole('region', { name: 'Building map' });
  fireEvent.click(within(mapPanel).getByRole('button', { name: 'Cancel' }));
  expect(document.activeElement).toBe(chooseOnMap);
});

it('cancels map picking when More closes the details panel', async () => {
  preferMap();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  installDefaultCapability();
  await openDetails();

  const chooseOnMap = await screen.findByRole('button', { name: 'Choose on map' }) as HTMLButtonElement;
  await waitFor(() => expect(chooseOnMap.disabled).toBe(false));
  fireEvent.click(chooseOnMap);
  await waitFor(() => expect(engine.setLocationPicker).toHaveBeenLastCalledWith(expect.any(Function)));
  fireEvent.click(screen.getByRole('button', { name: `More actions for ${north.name}` }));

  await waitFor(() => expect(engine.setLocationPicker).toHaveBeenLastCalledWith(null));
  expect(screen.queryByText(
    'Click a point on the map to set the coordinates, or enter them manually.'
  )).toBeNull();
});

it('cancels map picking while current details are being checked', async () => {
  preferMap();
  let resolveCheck!: (result: ResponseFixture) => void;
  const checkResponse = new Promise<ResponseFixture>(resolve => { resolveCheck = resolve; });
  vi.stubGlobal('fetch', detailsFetcher(() => checkResponse));
  render(<Dashboard account={account} />);
  installDefaultCapability();
  await openDetails();

  const pendingKey = addPending(attemptOne, '1');
  storageChanged(pendingKey);
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();

  const chooseOnMap = await screen.findByRole('button', { name: 'Choose on map' }) as HTMLButtonElement;
  await waitFor(() => expect(chooseOnMap.disabled).toBe(false));
  fireEvent.click(chooseOnMap);
  await waitFor(() => expect(engine.setLocationPicker).toHaveBeenLastCalledWith(expect.any(Function)));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));

  await waitFor(() => expect(resolveCheck).toBeTypeOf('function'));
  await waitFor(() => expect(engine.setLocationPicker).toHaveBeenLastCalledWith(null));
  expect(chooseOnMap.getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByText(
    'Click a point on the map to set the coordinates, or enter them manually.'
  )).toBeNull();

  await act(async () => {
    resolveCheck(response(200, {
      id: north.id, name: north.name, latitude: north.latitude, longitude: north.longitude, detailsRevision: '2'
    }));
    await checkResponse;
  });
  expect(await screen.findByText('Current building details loaded. Review them before saving.')).toBeTruthy();
});

it('disables map picking while a details save is pending', async () => {
  preferMap();
  let resolveUpdate!: (result: ResponseFixture) => void;
  const updateResponse = new Promise<ResponseFixture>(resolve => { resolveUpdate = resolve; });
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return updateResponse;
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  installDefaultCapability();
  await openDetails();

  const chooseOnMap = await screen.findByRole('button', { name: 'Choose on map' }) as HTMLButtonElement;
  await waitFor(() => expect(chooseOnMap.disabled).toBe(false));
  fireEvent.click(chooseOnMap);
  await waitFor(() => expect(engine.setLocationPicker).toHaveBeenLastCalledWith(expect.any(Function)));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

  await waitFor(() => expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(true));
  await waitFor(() => expect(engine.setLocationPicker).toHaveBeenLastCalledWith(null));
  expect(screen.queryByText(
    'Click a point on the map to set the coordinates, or enter them manually.'
  )).toBeNull();

  await act(async () => {
    resolveUpdate(response(200, {
      id: north.id, name: north.name, latitude: north.latitude, longitude: north.longitude, detailsRevision: '2'
    }));
    await updateResponse;
  });
  expect(await screen.findByText('Building details updated.')).toBeTruthy();
});

it('keeps manual coordinate entry available when the map cannot load', async () => {
  engine.create.mockRejectedValue(new Error('WebGL unavailable'));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  installDefaultCapability();
  await openDetails();

  const chooseOnMap = await screen.findByRole('button', { name: 'Choose on map' }) as HTMLButtonElement;
  expect(chooseOnMap.disabled).toBe(true);
  expect(screen.getByText('Map selection is unavailable. You can enter coordinates manually.')).toBeTruthy();
  expect((screen.getByLabelText('Latitude') as HTMLInputElement).disabled).toBe(false);
  expect((screen.getByLabelText('Longitude') as HTMLInputElement).disabled).toBe(false);
});

it('requires a current details check after an invalid successful update response', async () => {
  let updates = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile` && options?.method === 'POST')
      return response(200, { id: north.id, name: 'Updated Campus', latitude: 0, longitude: 0, detailsRevision: '2' });
    if (options?.method === 'PUT') {
      updates++;
      return response(200, updates === 1 ? { id: 'invalid' } : {
        id: north.id, name: 'Updated Campus', latitude: 0, longitude: 0, detailsRevision: '3'
      });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Updated Campus' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Check current details' })));
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Updated Campus');
  expect(screen.getByRole('button', { name: 'Select North Campus' })).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  expect(await screen.findByRole('button', { name: 'Select Updated Campus' })).toBeTruthy();
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Building name')));
});

it('requires checking current details after an uncertain 503 even if editing is reopened', async () => {
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(503, { title: 'Building details outcome uncertain' });
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`) {
      checks++;
      return checks === 1 ? response(503) : response(200, {
        id: north.id, name: 'Saved elsewhere', latitude: 1, longitude: 2, detailsRevision: '2'
      });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'My draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await openDetails();
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  expect(await screen.findByText(/could not check current details/i)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Check current details' })));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Saved elsewhere'));
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false);
});

it('treats a failed request as uncertain but allows retry after a typed MFA rejection', async () => {
  let attempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') {
      attempts++;
      if (attempts === 1) return response(403, { type: 'urn:devices:problem:mfa-required' });
      throw new Error('Connection lost');
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  renderBoundDashboard();
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByRole('button', { name: 'Verify' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save details' })).toBeTruthy();
  await completeVerification();
  await screen.findByRole('button', { name: 'Save details' });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
});

const pendingPrefix = 'devices:building-details-pending-v1:';
const attemptOne = '0195b7d0-96d1-7b11-9d8a-7744b0d1c501';
const attemptTwo = '0195b7d0-96d1-7b11-9d8a-7744b0d1c502';
const attemptThree = '0195b7d0-96d1-7b11-9d8a-7744b0d1c503';
const pendingKeys = (): string[] => Object.keys(window.localStorage).filter(key => key.startsWith(pendingPrefix)).sort();
function addPending(attemptId: string, revision: string, id = buildingId): string {
  const hash = createHash('sha256').update(id.toLowerCase()).digest('hex');
  const key = `${pendingPrefix}${hash}:${attemptId}`;
  window.localStorage.setItem(key, JSON.stringify({ detailsRevision: revision }));
  return key;
}
function storageChanged(key: string | null): void {
  act(() => window.dispatchEvent(new StorageEvent('storage', { key, storageArea: window.localStorage })));
}
function detailsFetcher(handle: (options: RequestInit) => Promise<ReturnType<typeof response>>,
  items = [north]) {
  return vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, items);
    if (options?.method === 'PUT' || url.endsWith('/details/reconcile'))
      return handle(options ?? {});
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  });
}
function saveBlocked(): boolean {
  return (screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled;
}

it.each(['verified', 'blocked'] as const)(
  'clears save verification feedback on editor cancellation after verification is %s', async outcome => {
    let updates = 0;
    let checks = 0;
    const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/building-control/buildings') return response(200, [north]);
      if (url.endsWith('/access')) return response(200, { role: 'editor' });
      if (url.endsWith('/capabilities')) return response(200, { role: 'editor', editorAllowed: true });
      if (url.endsWith('/details/reconcile')) {
        checks++;
        return response(200, { ...north, detailsRevision: '2' });
      }
      if (options?.method === 'PUT') {
        updates++;
        return response(403, { type: 'urn:devices:problem:mfa-required' });
      }
      return response(200, []);
    });
    vi.stubGlobal('fetch', fetcher);
    renderBoundDashboard();
    await openDetails(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
    await screen.findByRole('button', { name: 'Verify' });
    const key = addPending(attemptOne, '1');
    storageChanged(key);
    await screen.findByText(/may have been saved/i);
    if (outcome === 'verified') {
      await completeVerification();
      await screen.findByLabelText('Building name');
    } else {
      vi.spyOn(window, 'open').mockReturnValue(null);
      fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
      await screen.findByText(/verification window was blocked/i);
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
    expect(screen.queryByText(/Editing could not be verified/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Check current details' })).toBeTruthy();
    expect(pendingKeys()).toEqual([key]);
    expect(updates).toBe(1);
    expect(checks).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
    await screen.findByText('Current building details loaded. Review them before saving.');
    expect(checks).toBe(1);
    expect(pendingKeys()).toEqual([]);
    expect(updates).toBe(1);
  });

it('records the original revision before dispatch and recovers after reload while PUT is pending', async () => {
  let finishPut!: (result: ReturnType<typeof response>) => void;
  const revisions: string[] = [];
  const fetcher = detailsFetcher(async options => {
    if (options.method === 'PUT') {
      expect(pendingKeys()).toHaveLength(1);
      expect(JSON.parse(window.localStorage.getItem(pendingKeys()[0]!)!)).toEqual({ detailsRevision: '1' });
      return new Promise(resolve => { finishPut = resolve; });
    }
    revisions.push(JSON.parse(String(options.body)).detailsRevision);
    return response(200, { ...north, name: 'Checked Campus', detailsRevision: '2' });
  });
  vi.stubGlobal('fetch', fetcher);
  const first = render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Private draft name' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(finishPut).toBeTypeOf('function');
  expect(pendingKeys()[0]).not.toContain(account.userId);
  expect(pendingKeys()[0]).not.toContain(buildingId);
  expect(pendingKeys()[0]).toContain(createHash('sha256').update(buildingId).digest('hex'));
  expect(window.localStorage.getItem(pendingKeys()[0]!)).not.toContain('Private draft');
  first.unmount();
  render(<Dashboard account={{ ...account, userId: 'different-authorized-account' }} />);
  await openDetails();
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Edit building details: North Campus' }));
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText('Current building details loaded. Review them before saving.');
  expect(revisions).toEqual(['1']);
  expect(pendingKeys()).toEqual([]);
  expect(saveBlocked()).toBe(false);
  // A response from the abandoned tab cannot replace the checked state.
  await act(async () => finishPut(response(200, { ...north, name: 'Late old response', detailsRevision: '2' })));
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Checked Campus');
});

it('recovers the persisted attempt after a deterministic request timeout and reload', async () => {
  vi.stubGlobal('fetch', detailsFetcher(async () => new Promise(() => {})));
  const first = render(<Dashboard account={account} />);
  await openDetails();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(pendingKeys()).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  vi.useRealTimers();
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  first.unmount();
  render(<Dashboard account={account} />);
  await openDetails();
  expect(saveBlocked()).toBe(true);
  expect(screen.getByRole('button', { name: 'Check current details' })).toBeTruthy();
  expect(pendingKeys()).toHaveLength(1);
});

it.each([400, 408, 409, 429, 502])('keeps an ambiguous %i response pending across reload', async status => {
  vi.stubGlobal('fetch', detailsFetcher(async () => response(status)));
  const first = render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  expect(pendingKeys()).toHaveLength(1);
  first.unmount();
  render(<Dashboard account={account} />);
  await openDetails();
  expect(saveBlocked()).toBe(true);
});

it('reconciles every marker independently, retaining only failures for the next explicit check', async () => {
  const firstKey = addPending(attemptOne, '1');
  const secondKey = addPending(attemptTwo, '2');
  let fail = true;
  const revisions: string[] = [];
  vi.stubGlobal('fetch', detailsFetcher(async options => {
    expect(options.method).toBe('POST');
    expect(new Headers(options.headers).get('X-CSRF')).toBe('1');
    const revision = JSON.parse(String(options.body)).detailsRevision as string;
    revisions.push(revision);
    return revision === '1' && fail ? response(503) : response(200, { ...north, detailsRevision: '3' });
  }));
  render(<Dashboard account={account} />);
  await openDetails();
  expect(saveBlocked()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect(revisions).toEqual(['1', '2']);
  expect(window.localStorage.getItem(secondKey)).toBeNull();
  expect(pendingKeys()).toEqual([firstKey]);
  expect(saveBlocked()).toBe(true);
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect(revisions).toEqual(['1', '2', '1']);
  expect(pendingKeys()).toEqual([]);
});

it('observes tab additions and never unblocks a stale draft just because another tab removed a marker', async () => {
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' })));
  render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Keep my draft' } });
  expect(saveBlocked()).toBe(false);
  const key = addPending(attemptOne, '1');
  storageChanged(key);
  expect(saveBlocked()).toBe(true);
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Keep my draft');
  window.localStorage.removeItem(key);
  storageChanged(key);
  expect(saveBlocked()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe(north.name);
});

it('keeps markers added during reconciliation blocked until they too have been reconciled', async () => {
  const firstKey = addPending(attemptOne, '1');
  let completeCheck!: (result: ReturnType<typeof response>) => void;
  const revisions: string[] = [];
  vi.stubGlobal('fetch', detailsFetcher(async options => {
    revisions.push(JSON.parse(String(options.body)).detailsRevision);
    if (revisions.length === 1) return new Promise(resolve => { completeCheck = resolve; });
    return response(200, { ...north, detailsRevision: '4' });
  }));
  render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(completeCheck).toBeTypeOf('function'));
  const addedKey = addPending(attemptTwo, '2');
  storageChanged(addedKey);
  await act(async () => completeCheck(response(200, { ...north, detailsRevision: '3' })));
  await screen.findByText(/could not check current details/i);
  expect(window.localStorage.getItem(firstKey)).toBeNull();
  expect(pendingKeys()).toEqual([addedKey]);
  expect(saveBlocked()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect(revisions).toEqual(['1', '2']);
});

it.each(['throw', 'silent'])('does not dispatch a PUT when durable registration fails (%s)', async mode => {
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  await openDetails();
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    if (mode === 'throw') throw new Error('Storage unavailable');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/pending building saves could not be safely read or recorded/i);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  expect(saveBlocked()).toBe(true);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Check current details' }));
  write.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
});

it.each(['invalid-json', 'invalid-revision', 'invalid-key', 'unavailable'])('fails closed for pending storage that is %s', async mode => {
  if (mode === 'unavailable') {
    addPending(attemptOne, '1');
    const getItem = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === 'devices.map-choice.v1') return getItem.call(this, key);
      throw new Error('Storage unavailable');
    });
  } else if (mode === 'invalid-key') {
    window.localStorage.setItem(`${pendingPrefix}${buildingId}:${attemptOne}`, JSON.stringify({ detailsRevision: '1' }));
  } else {
    const key = addPending(attemptOne, '1');
    window.localStorage.setItem(key, mode === 'invalid-json' ? '{' : JSON.stringify({ detailsRevision: '0' }));
  }
  const existingKeys = pendingKeys();
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  await openDetails();
  expect(await screen.findByText(/pending building saves could not be safely read or recorded/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Edit building details: North Campus' }));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT' || options?.method === 'POST')).toBe(false);
  expect(pendingKeys()).toEqual(existingKeys);
});

it('retains a successfully fenced marker when its storage removal fails', async () => {
  const key = addPending(attemptOne, '1');
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' })));
  render(<Dashboard account={account} />);
  await openDetails();
  const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/pending building saves could not be safely read or recorded/i);
  expect(pendingKeys()).toEqual([key]);
  expect(saveBlocked()).toBe(true);
  remove.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
});

it('guards account changes while preserving origin-scoped pending attempts for the new account', async () => {
  let finishPut!: (result: ReturnType<typeof response>) => void;
  vi.stubGlobal('fetch', detailsFetcher(async options => options.method === 'PUT'
    ? new Promise(resolve => { finishPut = resolve; })
    : response(200, { ...north, name: 'Current account details', detailsRevision: '3' })));
  const view = render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  view.rerender(<Dashboard account={{ ...account, userId: 'new-account' }} />);
  await openDetails();
  expect(saveBlocked()).toBe(true);
  await act(async () => finishPut(response(200, { ...north, name: 'Old account response', detailsRevision: '2' })));
  expect(screen.queryByText('Building details updated.')).toBeNull();
  expect(pendingKeys()).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Current account details');
});

it('does not let pending markers for another building block or get removed by this building check', async () => {
  const otherKey = addPending(attemptThree, '1', secondBuildingId);
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }),
    [north, { ...south, role: 'editor' }]));
  render(<Dashboard account={account} />);
  await openDetails();
  expect(saveBlocked()).toBe(false);
  const ownKey = addPending(attemptOne, '1');
  storageChanged(ownKey);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect(pendingKeys()).toEqual([otherKey]);
});

it('shows pending outcomes in the list and offers an explicit check after reload without opening editing', async () => {
  addPending(attemptOne, '1', secondBuildingId);
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...south, detailsRevision: '2' }),
    [north, { ...south, role: 'editor' }]));
  render(<Dashboard account={account} />);
  await screen.findByRole('button', { name: 'Select North Campus' });
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Select South Annex' }));
  expect(screen.getByRole('button', { name: 'Check current details' })).toBeTruthy();
  expect(screen.queryByRole('form', { name: 'Edit building details: South Annex' })).toBeNull();
  expect(screen.queryByText(/this draft/i)).toBeNull();
  await openDetails();
  expect(screen.getByText(/replaces this draft/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByText(/this draft/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText('Current building details loaded. Review them before saving.');
  expect(pendingKeys()).toEqual([]);
  expect(screen.queryByText('Save outcome pending; listed details may be out of date.')).toBeNull();
});

it('shows viewers a pending outcome without offering a forbidden check', async () => {
  const key = addPending(attemptOne, '1');
  const fetcher = detailsFetcher(async () => response(403), [{ ...north, role: 'viewer' }]);
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  await screen.findByRole('button', { name: 'Select North Campus' });
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  expect(screen.getByText(/An editor or owner must check current details/i)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check current details' })).toBeNull();
  expect(screen.queryByText(/this draft/i)).toBeNull();
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
  expect(pendingKeys()).toEqual([key]);
});

it('keeps the pending outcome visible when an authorized editor needs MFA to reconcile', async () => {
  const key = addPending(attemptOne, '1');
  vi.stubGlobal('fetch', detailsFetcher(async () =>
    response(403, { type: 'urn:devices:problem:mfa-required' })));
  render(<Dashboard account={account} />);
  const check = await screen.findByRole('button', { name: 'Check current details' });
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  expect(screen.queryByText(/this draft/i)).toBeNull();
  fireEvent.click(check);
  await screen.findByRole('button', { name: 'Verify' });
  expect(pendingKeys()).toEqual([key]);
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  expect(screen.queryByText('Current building details loaded. Review them before saving.')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Check current details' })));
});

it.each([false, true])('invalidates preflight after outside-editor reconciliation requires MFA (in flight: %s)', async held => {
  const key = addPending(attemptOne, '1');
  let release!: (value: ReturnType<typeof response>) => void;
  let capabilities = 0;
  let checks = 0;
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) {
      capabilities++;
      return capabilities === 1 ? response(200, { role: 'editor', editorAllowed: true })
        : new Promise<ReturnType<typeof response>>(resolve => { release = resolve; });
    }
    if (url.endsWith('/details/reconcile')) {
      checks++;
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    }
    if (options?.method === 'PUT') throw new Error('Unexpected save');
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  renderBoundDashboard();
  await openBuildingMore();
  await findReadyEdit();
  if (held) {
    fireEvent.click(screen.getByRole('button', { name: 'More actions for North Campus' }));
    await openBuildingMore();
    await waitFor(() => expect(release).toBeTypeOf('function'));
  }
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByRole('button', { name: 'Verify' });
  if (held) await act(async () => release(response(200, { role: 'editor', editorAllowed: true })));
  const popup = vi.spyOn(window, 'open').mockReturnValue(null);
  fireEvent.click(await findReadyEdit());
  expect(popup).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Building name')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save details' })).toBeTruthy();
  expect(checks).toBe(1);
  expect(pendingKeys()).toEqual([key]);
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(0);
});

it.each([[403, false], [403, true], [404, false], [404, true]])(
  'fences editing access after reconciliation returns %s (in flight: %s)', async (status, held) => {
  const key = addPending(attemptOne, '1');
  let release!: (value: ReturnType<typeof response>) => void;
  let capabilities = 0;
  let checks = 0;
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) {
      capabilities++;
      return capabilities === 1 ? response(200, { role: 'editor', editorAllowed: true })
        : new Promise<ReturnType<typeof response>>(resolve => { release = resolve; });
    }
    if (url.endsWith('/details/reconcile')) {
      checks++;
      return response(status);
    }
    if (options?.method === 'PUT') throw new Error('Unexpected save');
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  await openBuildingMore();
  await findReadyEdit();
  if (held) {
    fireEvent.click(screen.getByRole('button', { name: 'More actions for North Campus' }));
    await openBuildingMore();
    await waitFor(() => expect(release).toBeTypeOf('function'));
  }
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/Building access changed/i);
  if (held) await act(async () => release(response(200, { role: 'editor', editorAllowed: true })));
  expect((screen.getByRole('button', { name: 'Edit details' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getAllByText(/Building access changed/i)).toHaveLength(1);
  expect(screen.queryByRole('form', { name: 'Edit building details: North Campus' })).toBeNull();
  expect(pendingKeys()).toEqual([key]);
  expect(checks).toBe(1);
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(0);
});

it.each([false, true])('preserves MFA reconciliation denial over access denial (MFA first: %s)', async mfaFirst => {
  const keys = [addPending(attemptOne, '1'), addPending(attemptTwo, '1')].sort();
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) return response(200, { role: 'editor', editorAllowed: true });
    if (url.endsWith('/details/reconcile')) {
      checks++;
      return (checks === 1) === mfaFirst
        ? response(403, { type: 'urn:devices:problem:mfa-required' }) : response(404);
    }
    return response(200, []);
  }));
  renderBoundDashboard();
  await openBuildingMore();
  await findReadyEdit();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByRole('button', { name: 'Verify' });
  expect(checks).toBe(2);
  expect(screen.queryByText(/Building access changed/i)).toBeNull();
  expect((screen.getByRole('button', { name: 'Edit details' }) as HTMLButtonElement).disabled).toBe(false);
  expect(pendingKeys()).toEqual(keys);
});

it('does not carry a reconciliation MFA denial to another building', async () => {
  const key = addPending(attemptOne, '1');
  let checks = 0;
  const popup = vi.spyOn(window, 'open');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north, { ...south, role: 'editor' }]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) return response(200, { role: 'editor', editorAllowed: true });
    if (url.endsWith('/details/reconcile')) {
      checks++;
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    }
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  await openBuildingMore();
  await findReadyEdit();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByRole('button', { name: 'Verify' });
  act(() => {
    window.history.replaceState({}, '', `/?buildingId=${secondBuildingId}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await openBuildingMore();
  fireEvent.click(await findReadyEdit());
  expect(screen.getByLabelText('Building name')).toBeTruthy();
  expect(popup).not.toHaveBeenCalled();
  expect(checks).toBe(1);
  expect(pendingKeys()).toEqual([key]);
});

it('shows one access alert after outside-editor verification without mounting member verification', async () => {
  const key = addPending(attemptOne, '1');
  let verified = false;
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(403, { type: 'urn:devices:problem:mfa-required' });
    if (url.endsWith('/capabilities')) return verified
      ? response(403) : response(200, { role: 'editor', editorAllowed: true });
    if (url.endsWith('/details/reconcile')) {
      checks++;
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    }
    return response(200, []);
  }));
  renderBoundDashboard();
  await openBuildingMore();
  await findReadyEdit();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(checks).toBe(1));
  verified = true;
  await completeVerification();
  await waitFor(() => {
    expect(screen.getAllByText(/Building access changed/i)).toHaveLength(1);
    expect((screen.getByRole('button', { name: 'Edit details' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Check current details' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  });
  expect(screen.queryByRole('region', { name: 'Building access' })).toBeNull();
  expect(checks).toBe(1);
  expect(pendingKeys()).toEqual([key]);
});

it.each(['allowed', 'mfa', 'access', 'failed'] as const)(
  'rechecks outside-editor reconciliation capability after verification: %s', async result => {
    const key = addPending(attemptOne, '1');
    let verified = false;
    let checks = 0;
    let capabilities = 0;
    const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/building-control/buildings') return response(200, [north]);
      if (url.endsWith('/access')) return response(200, { role: 'editor' });
      if (url.endsWith('/capabilities')) {
        capabilities++;
        if (result === 'failed') return response(503);
        if (result === 'access') return response(200, { role: 'viewer', editorAllowed: false });
        return response(200, {
          role: 'editor', editorAllowed: true, editorMfaRequired: result === 'mfa'
        });
      }
      if (url.endsWith('/details/reconcile')) {
        checks++;
        return verified ? response(200, { ...north, detailsRevision: '2' })
          : response(403, { type: 'urn:devices:problem:mfa-required' });
      }
      if (options?.method === 'PUT') throw new Error('Unexpected save');
      return response(200, []);
    });
    vi.stubGlobal('fetch', fetcher);
    renderBoundDashboard();
    fireEvent.click(await screen.findByRole('button', { name: 'Check current details' }));
    await screen.findByRole('button', { name: 'Verify' });
    verified = true;
    await completeVerification();
    await waitFor(() => expect(capabilities).toBeGreaterThan(0));
    if (result === 'allowed') {
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull());
      expect(screen.queryByText(/Editing could not be verified/)).toBeNull();
    } else if (result === 'mfa') {
      await screen.findByText(/Editing could not be verified/);
      expect(screen.getAllByRole('button', { name: 'Verify' })).toHaveLength(1);
    } else if (result === 'access') {
      await screen.findByText(/Building access changed/i);
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull());
    } else {
      await screen.findByText(/could not check current details/i);
      expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
    }
    expect(checks).toBe(1);
    expect(pendingKeys()).toEqual([key]);
    if (result === 'allowed') {
      fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
      await screen.findByText('Current building details loaded. Review them before saving.');
      expect(checks).toBe(2);
      expect(pendingKeys()).toEqual([]);
    }
    expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(0);
  });

it('shows only one verification control when outside-editor reconciliation requires MFA', async () => {
  const key = addPending(attemptOne, '1');
  let checks = 0;
  const fetcher = vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access') || url.endsWith('/details/reconcile')) {
      if (url.endsWith('/details/reconcile')) checks++;
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    }
    if (url.endsWith('/capabilities'))
      return response(200, { role: 'editor', editorAllowed: true, editorMfaRequired: true });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  renderBoundDashboard();
  await openBuildingMore();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(checks).toBe(1));
  expect(screen.getAllByRole('button', { name: 'Verify' })).toHaveLength(1);
  await completeVerification();
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Verify' })).toHaveLength(1));
  expect(screen.getByText(/Editing could not be verified/)).toBeTruthy();
  expect(checks).toBe(1);
  expect(pendingKeys()).toEqual([key]);
});

it('clears verification when details access is confirmed without loading members', async () => {
  const key = addPending(attemptOne, '1');
  let checks = 0;
  const fetcher = vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(403, { type: 'urn:devices:problem:mfa-required' });
    if (url.endsWith('/details/reconcile')) {
      checks++;
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    }
    if (url.endsWith('/capabilities')) return response(200, { role: 'editor', editorAllowed: true });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  renderBoundDashboard();
  await openBuildingMore();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(checks).toBe(1));
  expect(screen.getAllByRole('button', { name: 'Verify' })).toHaveLength(1);
  await completeVerification();
  await screen.findByText(/Verification succeeded\. Review your draft, then select Save again/);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull());
  expect(screen.queryByRole('region', { name: 'Building access' })).toBeNull();
  expect(screen.queryByText(/Editing could not be verified/)).toBeNull();
  expect(checks).toBe(1);
  expect(pendingKeys()).toEqual([key]);
});

it('retains the pending marker and reports a role lost during verification', async () => {
  const key = addPending(attemptOne, '1');
  let role: 'editor' | 'viewer' = 'editor';
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, role }]);
    if (url.endsWith('/access')) return response(200, { role });
    if (url.endsWith('/details/reconcile')) {
      checks++;
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    }
    return response(200, []);
  }));
  renderBoundDashboard();
  fireEvent.click(await screen.findByRole('button', { name: 'Check current details' }));
  await screen.findByRole('button', { name: 'Verify' });
  role = 'viewer';
  await completeVerification();
  await screen.findByText(/Building access changed/i);
  expect(screen.getByText(/An editor or owner must check current details/i)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check current details' })).toBeNull();
  expect(checks).toBe(1);
  expect(pendingKeys()).toEqual([key]);
});

it('does not apply verification to a different account or replay pending reconciliation', async () => {
  const key = addPending(attemptOne, '1');
  let currentAccount = account;
  let checks = 0;
  let capabilities = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/accounts/me') return response(200, currentAccount);
    if (url === '/auth/mfa/popup') return response(200, { authorizationUrl: 'https://identity.example.test/authorize' });
    if (url === '/auth/mfa/popup/status') return response(200, { status: 'completed' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/capabilities')) {
      capabilities++;
      return response(200, { role: 'editor', editorAllowed: true });
    }
    if (url.endsWith('/details/reconcile')) {
      checks++;
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    }
    return response(200, []);
  }));
  render(<AccountBoundary>{current => <Dashboard account={current} />}</AccountBoundary>);
  fireEvent.click(await screen.findByRole('button', { name: 'Check current details' }));
  await screen.findByRole('button', { name: 'Verify' });
  currentAccount = { ...account, userId: 'user-2', name: 'Jordan' };
  await completeVerification();
  await screen.findByRole('button', { name: 'Account menu' });
  await screen.findByText('Jordan');
  await screen.findByRole('button', { name: 'Check current details' });
  expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  expect(capabilities).toBe(0);
  expect(checks).toBe(1);
  expect(pendingKeys()).toEqual([key]);
});

it('clears only its own successful attempt when another tab registered a unique concurrent attempt', async () => {
  let ownKey: string | undefined;
  let otherKey: string | undefined;
  vi.stubGlobal('fetch', detailsFetcher(async options => {
    expect(options.method).toBe('PUT');
    ownKey = pendingKeys()[0];
    otherKey = addPending(attemptTwo, '1');
    storageChanged(otherKey);
    return response(200, { ...north, detailsRevision: '2' });
  }));
  render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText('Building details updated.');
  expect(ownKey).not.toBe(otherKey);
  expect(pendingKeys()).toEqual([otherKey]);
  await openDetails();
  expect(saveBlocked()).toBe(true);
});

it('requires an advancing reconciliation revision before removing a marker that could still dispatch', async () => {
  const key = addPending(attemptOne, '1');
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, north)));
  render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect(pendingKeys()).toEqual([key]);
  expect(saveBlocked()).toBe(true);
});

it('rechecks storage before saving even when another tab storage event has not arrived', async () => {
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  await openDetails();
  addPending(attemptOne, '1');
  expect(saveBlocked()).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
});

it('fails closed when a storage event reveals a malformed concurrent marker', async () => {
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  await openDetails();
  const key = addPending(attemptOne, '1');
  window.localStorage.setItem(key, '{"detailsRevision":"invalid"}');
  storageChanged(key);
  expect(await screen.findByText(/pending building saves could not be safely read or recorded/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect(pendingKeys()).toEqual([key]);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT' || options?.method === 'POST')).toBe(false);
});

it('retains unmatched hashed markers until another authorized account can resolve their building', async () => {
  const unmatched = addPending(attemptThree, '1', secondBuildingId);
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' })));
  const first = render(<Dashboard account={account} />);
  await openDetails();
  expect(saveBlocked()).toBe(false);
  expect(screen.queryByText('Save outcome pending; listed details may be out of date.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText('Building details updated.');
  expect(pendingKeys()).toEqual([unmatched]);
  expect(unmatched).not.toContain(secondBuildingId);
  first.unmount();
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...south, detailsRevision: '2' }),
    [{ ...south, role: 'owner' }]));
  window.history.replaceState({}, '', '/');
  render(<Dashboard account={{ ...account, userId: 'another-authorized-account' }} />);
  const check = await screen.findByRole('button', { name: 'Check current details' });
  expect(screen.queryByText(/this draft/i)).toBeNull();
  fireEvent.click(check);
  await screen.findByText('Current building details loaded. Review them before saving.');
  expect(pendingKeys()).toEqual([]);
});

it.each(['rejected', 'missing', 'malformed'])('fails closed when building identity hashing is %s', async mode => {
  const key = addPending(attemptOne, '1');
  if (mode === 'missing') vi.stubGlobal('crypto', {});
  else if (mode === 'malformed')
    vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new ArrayBuffer(0));
  else vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('Cryptography unavailable'));
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  await openDetails();
  expect(screen.getByText(/Pending building saves could not be safely read or recorded/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Edit building details: North Campus' }));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/Could not check current details/i);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT' || options?.method === 'POST')).toBe(false);
  expect(pendingKeys()).toEqual([key]);
});

it('does not reconcile a stale list revision while hashing is unavailable and recovers using the pending revision', async () => {
  const key = addPending(attemptOne, '2');
  const digest = vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('Cryptography unavailable'));
  const revisions: string[] = [];
  const fetcher = detailsFetcher(async options => {
    const revision = JSON.parse(String(options.body)).detailsRevision as string;
    revisions.push(revision);
    return response(200, { ...north, detailsRevision: revision === '2' ? '3' : '2' });
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  await openDetails();
  expect(saveBlocked()).toBe(true);
  expect(pendingKeys()).toEqual([key]);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/Could not check current details/i);
  expect(revisions).toEqual([]);
  expect(pendingKeys()).toEqual([key]);
  expect(saveBlocked()).toBe(true);
  expect(screen.queryByText('Current building details loaded. Review them before saving.')).toBeNull();
  expect(screen.getByText(/Pending building saves could not be safely read or recorded/i)).toBeTruthy();
  digest.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect(revisions).toEqual(['2']);
  expect(pendingKeys()).toEqual([]);
  expect(screen.queryByText(/Pending building saves could not be safely read or recorded/i)).toBeNull();
});

it('rejects a superseded check hash mapping when creation publishes a different building list', async () => {
  const northKey = addPending(attemptOne, '2');
  const createdKey = addPending(attemptTwo, '1', secondBuildingId);
  const created = { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  let finishCreate!: (result: ReturnType<typeof response>) => void;
  let listRequests = 0;
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '3' }));
  const requests = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/building-control/buildings') {
      if (options?.method === 'POST')
        return new Promise<ReturnType<typeof response>>(resolve => { finishCreate = resolve; });
      if (listRequests++ > 0) return response(200, [north, { ...created, role: 'owner' }]);
    }
    return fetcher(url, options);
  });
  vi.stubGlobal('fetch', requests);
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Add building' }) as HTMLButtonElement).disabled).toBe(false));
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  let releaseHash!: () => Promise<void>;
  vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce((algorithm, data) =>
    new Promise<ArrayBuffer>(resolve => {
      releaseHash = async () => { resolve(await originalDigest(algorithm, data)); };
    }));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  expect(releaseHash).toBeTypeOf('function');
  await act(async () => finishCreate(response(201, created)));
  await screen.findByRole('button', { name: 'Select New building' });
  await act(async () => { await releaseHash(); });
  await screen.findByText(/Pending building saves could not be safely read or recorded/i);
  expect(fetcher.mock.calls.some(([url]) => url.endsWith('/details/reconcile'))).toBe(false);
  expect(pendingKeys()).toEqual([northKey, createdKey].sort());
  expect(screen.queryByText('Current building details loaded. Review them before saving.')).toBeNull();
  storageChanged(createdKey);
  expect(screen.getAllByText('Save outcome pending; listed details may be out of date.')).toHaveLength(2);
  await openDetails();
  expect(saveBlocked()).toBe(true);
});

it('retries superseded creation hashing and preserves checked details and the new building pending marker', async () => {
  addPending(attemptOne, '2');
  const createdKey = addPending(attemptTwo, '1', secondBuildingId);
  const created = { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  let listRequests = 0;
  let checked = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings')
      return options?.method === 'POST' ? response(201, created) : response(200, listRequests++ === 0 ? [north] : [
        checked ? { ...north, name: 'Checked Campus', detailsRevision: '3' } : north, { ...created, role: 'owner' }
      ]);
    if (url.endsWith('/details/reconcile')) {
      checked = true;
      return response(200, { ...north, name: 'Checked Campus', detailsRevision: '3' });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Add building' }) as HTMLButtonElement).disabled).toBe(false));
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  let releaseHash!: () => Promise<void>;
  let held = false;
  vi.spyOn(crypto.subtle, 'digest').mockImplementation((algorithm, data) => {
    if (!held && new TextDecoder().decode(data as Uint8Array) === secondBuildingId) {
      held = true;
      return new Promise<ArrayBuffer>(resolve => {
        releaseHash = async () => { resolve(await originalDigest(algorithm, data)); };
      });
    }
    return originalDigest(algorithm, data);
  });
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await waitFor(() => expect(releaseHash).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByRole('button', { name: 'Select Checked Campus' });
  await act(async () => { await releaseHash(); });
  await screen.findByRole('button', { name: 'Select New building' });
  expect(screen.getByRole('button', { name: 'Select Checked Campus' })).toBeTruthy();
  expect(screen.queryByText(/Pending building saves could not be safely read or recorded/i)).toBeNull();
  expect(pendingKeys()).toEqual([createdKey]);
  storageChanged(createdKey);
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  await openDetails();
  expect(saveBlocked()).toBe(true);
});

it('keeps saving disabled while a new authorized building hash mapping is incomplete', async () => {
  const createdKey = addPending(attemptTwo, '1', secondBuildingId);
  const created = { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  let listRequests = 0;
  const requests = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings')
      return options?.method === 'POST' ? response(201, created) :
        response(200, listRequests++ === 0 ? [north] : [north, { ...created, role: 'owner' }]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', requests);
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await openDetails();
  expect(saveBlocked()).toBe(false);
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  let releaseHash!: () => Promise<void>;
  vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce((algorithm, data) =>
    new Promise<ArrayBuffer>(resolve => {
      releaseHash = async () => { resolve(await originalDigest(algorithm, data)); };
    }));
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await waitFor(() => expect(releaseHash).toBeTypeOf('function'));
  expect(saveBlocked()).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Edit building details: North Campus' }));
  expect(requests.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  await act(async () => { await releaseHash(); });
  await screen.findByRole('button', { name: 'Select New building' });
  expect(pendingKeys()).toEqual([createdKey]);
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  await openDetails();
  expect(saveBlocked()).toBe(true);
});

it('retains a completed details update when an earlier building creation completes', async () => {
  let finishCreate!: (result: ReturnType<typeof response>) => void;
  let listRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings' && options?.method === 'POST')
      return new Promise<ReturnType<typeof response>>(resolve => { finishCreate = resolve; });
    if (url === '/api/building-control/buildings') return response(200, listRequests++ === 0 ? [north] : [
      { ...north, name: 'Updated Campus', detailsRevision: '2' },
      { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1', role: 'owner' }
    ]);
    if (options?.method === 'PUT')
      return response(200, { id: north.id, name: 'Updated Campus', latitude: 0, longitude: 0, detailsRevision: '2' });
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);

  await waitFor(() => expect((screen.getByRole('button', { name: 'Add building' }) as HTMLButtonElement).disabled).toBe(false));
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'New building' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await waitFor(() => expect(finishCreate).toBeTypeOf('function'));
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Updated Campus' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText('Building details updated.');
  await act(async () => finishCreate(response(201, {
    id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1'
  })));
  await screen.findByRole('button', { name: 'Select New building' });
  expect(screen.getByRole('button', { name: 'Select Updated Campus' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Select North Campus' })).toBeNull();
});

it('rechecks a revision conflict after an uncertain save and retries with the checked revision', async () => {
  let updates = 0;
  let reads = 0;
  const sentRevisions: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, detailsRevision: '1' }]);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile` && options?.method === 'POST') {
      reads++;
      return response(200, {
        id: north.id, name: reads === 1 ? north.name : 'Changed elsewhere',
        latitude: 0, longitude: 0, detailsRevision: reads === 1 ? '2' : '3'
      });
    }
    if (options?.method === 'PUT') {
      updates++;
      sentRevisions.push(JSON.parse(String(options.body)).detailsRevision);
      if (updates === 1) throw new Error('Connection lost');
      if (updates === 2) return response(409, { type: 'urn:devices:problem:building-details-conflict' });
      return response(200, { id: north.id, name: 'Correction', latitude: 0, longitude: 0, detailsRevision: '4' });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Correction' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/changed since you opened or checked/i);
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Correction');
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Changed elsewhere'));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Correction' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText('Building details updated.');
  expect(sentRevisions).toEqual(['1', '2', '3']);
});

it('reconciles an uncertain save using its original revision before allowing another save', async () => {
  let reconcileBody: unknown;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') throw new Error('Connection lost');
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`) {
      expect(options?.method).toBe('POST');
      expect(new Headers(options?.headers).get('X-CSRF')).toBe('1');
      reconcileBody = JSON.parse(String(options?.body));
      return response(200, { id: north.id, name: north.name, latitude: 0, longitude: 0, detailsRevision: '2' });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  expect(reconcileBody).toEqual({ detailsRevision: '1' });
});

it('keeps saving blocked when the checked details have no valid revision', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(503);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`)
      return response(200, { id: north.id, name: north.name, latitude: 0, longitude: 0, detailsRevision: '0' });
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
});

it('requires explicit MFA verification and retry when reconciliation is denied', async () => {
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(503);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`) {
      checks++;
      return checks === 1 ? response(403, { type: 'urn:devices:problem:mfa-required' })
        : response(200, { id: north.id, name: north.name, latitude: 0, longitude: 0, detailsRevision: '2' });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  renderBoundDashboard();
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  expect(await screen.findByRole('button', { name: 'Verify' })).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  expect(checks).toBe(1);
  await completeVerification();
  await screen.findByRole('button', { name: 'Save details' });
  expect(checks).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  expect(checks).toBe(2);
});

it('retains reconciliation verification and the pending marker when the editor is cancelled', async () => {
  const key = addPending(attemptOne, '1');
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    if (url.endsWith('/details/reconcile')) {
      checks++;
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    }
    return response(200, []);
  }));
  renderBoundDashboard();
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByRole('button', { name: 'Verify' });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('button', { name: 'Verify' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Check current details' })).toBeTruthy();
  expect(pendingKeys()).toEqual([key]);
  expect(checks).toBe(1);
});

it('keeps the original draft revision when the building list refreshes during editing', async () => {
  let lists = 0;
  let sentRevision: unknown;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings' && options?.method === 'POST') return response(503);
    if (url === '/api/building-control/buildings') {
      lists++;
      return response(200, [{ ...north, name: lists === 1 ? north.name : 'Changed elsewhere', detailsRevision: String(lists) }]);
    }
    if (options?.method === 'PUT') {
      sentRevision = JSON.parse(String(options.body)).detailsRevision;
      return response(409, { type: 'urn:devices:problem:building-details-conflict' });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'My draft' } });
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'New building' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await screen.findByText(/Building creation could not be confirmed/);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Select Changed elsewhere' });
  expect((await screen.findByLabelText('Building name') as HTMLInputElement).value).toBe('My draft');
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/changed since you opened or checked/i);
  expect(sentRevision).toBe('1');
});

it('refreshes the whole catalog when creation completes during a list refresh', async () => {
  let listRequests = 0;
  let finishCreate!: (result: ReturnType<typeof response>) => void;
  let finishOldList!: (result: ReturnType<typeof response>) => void;
  const created = { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings' && options?.method === 'POST')
      return new Promise<ReturnType<typeof response>>(resolve => { finishCreate = resolve; });
    if (url === '/api/building-control/buildings') {
      listRequests++;
      if (listRequests === 2)
        return new Promise<ReturnType<typeof response>>(resolve => { finishOldList = resolve; });
      return response(200, listRequests === 1 ? [north] : [north, { ...created, role: 'owner' }]);
    }
    if (options?.method === 'PUT') return response(403);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Add building' }) as HTMLButtonElement).disabled).toBe(false));
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await waitFor(() => expect(finishCreate).toBeTypeOf('function'));
  await openDetails();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/Building access changed/);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(finishOldList).toBeTypeOf('function'));
  await act(async () => finishCreate(response(201, created)));
  await screen.findByRole('button', { name: 'Select New building' });
  expect(screen.getByRole('button', { name: 'Select North Campus' })).toBeTruthy();
  expect(listRequests).toBe(3);
  await act(async () => finishOldList(response(200, [north])));
  expect(screen.getByRole('button', { name: 'Select New building' })).toBeTruthy();
});

it('refreshes the whole catalog when details finish saving during a list refresh', async () => {
  let listRequests = 0;
  let finishSave!: (result: ReturnType<typeof response>) => void;
  let finishOldList!: (result: ReturnType<typeof response>) => void;
  const updated = { id: north.id, name: 'Updated Campus', latitude: 0, longitude: 0, detailsRevision: '2' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings' && options?.method === 'POST') return response(503);
    if (url === '/api/building-control/buildings') {
      listRequests++;
      if (listRequests === 2)
        return new Promise<ReturnType<typeof response>>(resolve => { finishOldList = resolve; });
      return response(200, listRequests === 1 ? [north, south] : [{ ...north, ...updated }, south]);
    }
    if (options?.method === 'PUT')
      return new Promise<ReturnType<typeof response>>(resolve => { finishSave = resolve; });
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: updated.name } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await waitFor(() => expect(finishSave).toBeTypeOf('function'));
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'New building' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await screen.findByText(/Building creation could not be confirmed/);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(finishOldList).toBeTypeOf('function'));
  await act(async () => finishSave(response(200, updated)));
  await screen.findByRole('button', { name: 'Select Updated Campus' });
  expect(screen.getByRole('button', { name: 'Select South Annex' })).toBeTruthy();
  expect(listRequests).toBe(3);
  await act(async () => finishOldList(response(200, [north, south])));
  expect(screen.getByRole('button', { name: 'Select Updated Campus' })).toBeTruthy();
});

it('moves focus into details editing and restores it after cancel', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  installDefaultCapability();
  await openBuildingMore();
  const edit = await findReadyEdit();
  edit.focus();
  fireEvent.click(edit);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Building name')));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  const more = screen.getByRole('button', { name: 'More actions for North Campus' });
  expect(document.activeElement).toBe(more);
  expect(more.getAttribute('aria-expanded')).toBe('true');
  fireEvent.keyDown(more, { key: 'Escape' });
  expect(more.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(more);
});

it('returns focus to search and announces when a saved rename no longer matches the filter', async () => {
  const updated = { id: north.id, name: 'West Campus', latitude: 0, longitude: 0, detailsRevision: '2' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(200, updated);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  const search = await screen.findByRole('searchbox', { name: 'Search buildings' });
  fireEvent.change(search, { target: { value: 'North' } });
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: updated.name } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

  expect(await screen.findByText('Building details updated.')).toBeTruthy();
  expect(await screen.findByText(/selected building no longer matches the search/i)).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(search));
  expect(screen.queryByRole('button', { name: 'Select West Campus' })).toBeNull();
});

it('waits for reconciled building names before restoring focus when the current name is filtered out', async () => {
  const checked = { id: north.id, name: 'West Campus', latitude: 0, longitude: 0, detailsRevision: '2' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(503);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`)
      return response(200, checked);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  const search = await screen.findByRole('searchbox', { name: 'Search buildings' });
  fireEvent.change(search, { target: { value: 'North' } });
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'My draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));

  expect(await screen.findByText('Current building details loaded. Review them before saving.')).toBeTruthy();
  expect(await screen.findByText(/selected building no longer matches the search/i)).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(search));
  expect(screen.queryByRole('form', { name: 'Edit building details: North Campus' })).toBeNull();
});

it('keeps a reconciled building selected when the search matches its ID', async () => {
  const checked = { id: north.id, name: 'West Campus', latitude: 0, longitude: 0, detailsRevision: '2' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(503);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`) return response(200, checked);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  fireEvent.change(await screen.findByRole('searchbox', { name: 'Search buildings' }), { target: { value: north.id } });
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'My draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText('Current building details loaded. Review them before saving.');
  expect(screen.getByRole('button', { name: 'Select West Campus' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('form', { name: 'Edit building details: West Campus' })).toBeTruthy();
});

it('confirms list-only and returns focus to Map privacy on mobile', async () => {
  preferMap();
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 760px)' }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/map/config'
    ? response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' })
    : response(200, url === '/api/building-control/buildings' ? [north] : [])));
  render(<Dashboard account={account} />);
  await screen.findByRole('button', { name: 'Select North Campus' });
  const trigger = screen.getAllByRole('button', { name: 'Map privacy' })[0];
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: 'Turn off map' }));
  expect(screen.getByText(/map is not loaded/i)).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: 'Load map' }));
  expect(screen.getByRole('button', { name: 'Hide map' }).getAttribute('aria-expanded')).toBe('true');
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it('returns focus to Map privacy after choosing list-only on desktop', async () => {
  preferMap();
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/map/config'
    ? response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' })
    : response(200, url === '/api/building-control/buildings' ? [north] : [])));
  render(<Dashboard account={account} />);
  await screen.findByRole('button', { name: 'Select North Campus' });
  const trigger = screen.getAllByRole('button', { name: 'Map privacy' })[0];
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: 'Turn off map' }));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it('keeps site navigation available to viewers without showing editor actions', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings')
      return response(200, [{ ...north, role: 'viewer' }]);
    if (url.endsWith('/access')) return response(200, { role: 'viewer' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  expect(await screen.findByRole('link', { name: 'Building Control' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Lighting Instrumentation' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Edit design' })).toBeNull();
  await openBuildingMore();
  expect(screen.queryByRole('link', { name: 'Manage access' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Leave building' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull();
});

it.each(['viewer', 'operator', 'editor'])('links a %s membership to central Building access', async role => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    url === '/api/building-control/buildings' ? response(200, [{ ...north, role }]) : response(200, [])));
  uninstallNavigation = installNavigation();
  render(<Dashboard account={account} />);
  await openBuildingMore();
  const access = screen.getByRole('link', { name: 'Building access' });
  expect(access.getAttribute('href')).toBe(`/people?buildingId=${buildingId}`);
  expect(screen.queryByRole('link', { name: 'Manage access' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Leave building' })).toBeNull();
  fireEvent.click(access);
  expect(window.location.pathname).toBe('/people');
  expect(window.location.search).toBe(`?buildingId=${buildingId}`);
});

it('validates creation coordinates locally and sends a complete optional pair', async () => {
  let createBody: unknown;
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings' && options?.method === 'POST') {
      createBody = JSON.parse(String(options.body));
      return response(201, {
        id: secondBuildingId, name: 'New building', latitude: 0, longitude: 0, detailsRevision: '1'
      });
    }
    if (url === '/api/building-control/buildings') return response(200, createBody === undefined ? [] : [{
      id: secondBuildingId, name: 'New building', latitude: 0, longitude: 0, detailsRevision: '1', role: 'owner', floorCount: 2
    }]);
    if (url.endsWith('/access')) return response(200, { role: 'owner' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await screen.findByRole('button', { name: 'Add building' });
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'New building' } });
  fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '0' } });
  const location = screen.getByRole('group', { name: 'Optional location' });
  expect(location.contains(screen.getByLabelText('Latitude'))).toBe(true);
  expect(location.contains(screen.getByLabelText('Longitude'))).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  expect(await screen.findByText('Enter both latitude and longitude, or leave both empty.')).toBeTruthy();
  expect(screen.getByLabelText('Latitude').getAttribute('aria-describedby')).toContain('create-validation-error');
  expect(screen.getByLabelText('Longitude').getAttribute('aria-describedby')).toContain('create-validation-error');
  expect(createBody).toBeUndefined();

  fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '0' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await screen.findByRole('button', { name: 'Select New building' });
  expect(createBody).toEqual({ name: 'New building', latitude: 0, longitude: 0 });
  expect(screen.queryByText('Location not set')).toBeNull();
});

it('retains a details draft when the selected building is chosen again and associates coordinate errors', async () => {
  uninstallNavigation = installNavigation();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  await openDetails();
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Draft name' } });
  fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Select North Campus' }));
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Draft name');
  fireEvent.submit(screen.getByRole('form', { name: 'Edit building details: North Campus' }));
  expect(await screen.findByText('Enter both latitude and longitude, or leave both empty.')).toBeTruthy();
  expect(screen.getByLabelText('Latitude').getAttribute('aria-describedby')).toContain('edit-validation-error');
  expect(screen.getByLabelText('Longitude').getAttribute('aria-describedby')).toContain('edit-validation-error');
});

it('opens the separate add-building form only for authorized callers and restores focus on cancel', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  const { unmount } = render(<Dashboard account={account} />);
  expect(screen.queryByRole('button', { name: 'Add building' })).toBeNull();
  unmount();

  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  const trigger = await screen.findByRole('button', { name: 'Add building' });
  await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('form', { name: 'Add building' })).toBeNull();
  fireEvent.click(trigger);
  const form = await screen.findByRole('form', { name: 'Add building' });
  expect(form).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('New building name')));
  fireEvent.keyDown(form, { key: 'Escape' });
  expect(screen.queryByRole('form', { name: 'Add building' })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));

  await openAddBuildingForm();
  const reopenedForm = await screen.findByRole('form', { name: 'Add building' });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('form', { name: 'Add building' })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(reopenedForm).toBeTruthy();
});

it('keeps the add-building form open when Escape is pressed during creation', async () => {
  let finishCreate!: (result: ReturnType<typeof response>) => void;
  let listRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings' && options?.method === 'POST')
      return new Promise<ReturnType<typeof response>>(resolve => { finishCreate = resolve; });
    if (url === '/api/building-control/buildings') return response(200, listRequests++ === 0 ? [north] : [
      north, { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1', role: 'owner' }
    ]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await openAddBuildingForm();
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'New building' } });
  const form = screen.getByRole('form', { name: 'Add building' });
  fireEvent.submit(form);
  await waitFor(() => expect(finishCreate).toBeTypeOf('function'));
  fireEvent.keyDown(form, { key: 'Escape' });
  expect(screen.getByRole('form', { name: 'Add building' })).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);

  await act(async () => finishCreate(response(201, {
    id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1'
  })));
  await screen.findByRole('button', { name: 'Select New building' });
  expect(screen.queryByRole('form', { name: 'Add building' })).toBeNull();
});

it('respects explicit cleared selection and preserves invalid building recovery', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));

  window.history.replaceState({}, '', '/?buildingSelection=none');
  const { unmount } = render(<Dashboard account={account} />);
  const building = await screen.findByRole('button', { name: 'Select North Campus' });
  expect(building.getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByText('Selected: North Campus')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Building Control' })).toBeNull();
  unmount();

  window.history.replaceState({}, '', '/?buildingId=not-a-building&buildingSelection=none');
  render(<Dashboard account={account} />);
  expect(await screen.findByText(/selected building is unavailable/i)).toBeTruthy();
  const recovered = await screen.findByRole('button', { name: 'Select North Campus' });
  expect(recovered.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(recovered);
  await waitFor(() => expect(recovered.getAttribute('aria-pressed')).toBe('true'));
  expect(screen.getByRole('link', { name: 'Building Control' }).getAttribute('href'))
    .toBe(`/building-control/?buildingId=${north.id}`);
});

it('rejects unsafe tile config schemes and exposes the configured host', () => {
  expect(parseTileConfig({ ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' }).hostname)
    .toBe('tiles.example.test');
  expect(() => parseTileConfig({ tileUrl: 'http://tiles.example.test/{z}/{x}/{y}.png' })).toThrow();
  expect(() => parseTileConfig({ tileUrl: 'https://tiles.example.test/{z}/{x}.png' })).toThrow();
  expect(() => parseTileConfig({ ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png',
    attributionUrl: 'javascript:alert(1)' })).toThrow();
});
