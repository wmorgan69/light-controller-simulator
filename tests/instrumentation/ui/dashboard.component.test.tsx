import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { fetchWithAuthentication } from '../../../src/instrumentation/ui/frontend/auth-session.js';
import Dashboard from '../../../src/instrumentation/ui/frontend/Dashboard';
import { AccountBoundary } from '../../../src/shared/frontend/account';
import { BuildingSiteBoundary } from '../../../src/shared/frontend/building-site';
import { apiPath } from '../../../src/instrumentation/ui/frontend/api-path.js';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const secondBuildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';

interface FetchResponseFixture {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
}
type IntervalCallback = Parameters<typeof globalThis.setInterval>[0];

function requiredSignal(signal: AbortSignal | null | undefined): AbortSignal {
  if (!signal) throw new Error('Expected request signal');
  return signal;
}

function requiredElement<T extends Element>(element: T | null): T {
  if (!element) throw new Error('Expected element to exist');
  return element;
}

beforeEach(() => window.history.replaceState({}, '', `/instrumentation/?buildingId=${buildingId}`));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubEmptyTelemetry(): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    status: 200,
    ok: true,
    json: async () => url === apiPath('/api/status')
      ? { mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: '' }
      : []
  })));
}

it('preserves the paused traffic view through dashboard failure and recovery', async () => {
  let poll!: () => void;
  let unavailable = false;
  const nativeInterval = window.setInterval.bind(window);
  vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
    if (delay === 1000 && typeof callback === 'function') { poll = () => callback(); return 42; }
    return nativeInterval(callback, delay);
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const now = new Date();
    if (url === apiPath('/api/traffic')) return {
      status: 200, ok: true, json: async () => ({
        observedAt: now.toISOString(), coverageStart: new Date(now.getTime() - 60000).toISOString(),
        records: [{ id: 'm1', timestamp: now.toISOString(), source: 'mqtt',
          controllerId: 'controller-1', activity: 'telemetry.received', outcome: 'received' }]
      })
    };
    if (url === apiPath('/api/status')) return {
      status: 200, ok: true, json: async () => ({
        mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: ''
      })
    };
    return { status: unavailable ? 503 : 200, ok: !unavailable, json: async () => [] };
  }));
  render(<Dashboard showLegacyAccountNavigation={false} />);
  const traffic = await screen.findByRole('region', { name: 'Recent traffic observations' });
  expect(within(traffic).getByText('Other telemetry message received')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'MQTT' }));
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));

  unavailable = true;
  await act(async () => { poll(); });
  await screen.findByText('Instrumentation API unavailable');
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'MQTT' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('MQTT status unavailable')).toBeTruthy();

  unavailable = false;
  await act(async () => { poll(); });
  await screen.findByText('Waiting for simulator telemetry');
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  expect(within(screen.getByRole('region', { name: 'Recent traffic observations' })).getByText('controller-1')).toBeTruthy();
});

it('keeps the instrumentation product header and page title in standalone mode', async () => {
  stubEmptyTelemetry();
  render(<Dashboard showLegacyAccountNavigation={false} />);

  await screen.findByText('Waiting for simulator telemetry');
  expect(screen.getByRole('banner')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Lighting instrumentation home' }).getAttribute('href'))
    .toBe(`/instrumentation/?buildingId=${buildingId}`);
  expect(screen.getByRole('heading', { name: 'Lighting overview', level: 1 })).toBeTruthy();
  expect(screen.getByRole('main')).toBeTruthy();
});

it('uses the building-site heading hierarchy and keeps status visible when embedded', async () => {
  stubEmptyTelemetry();
  render(<Dashboard embedded showLegacyAccountNavigation={false} />);

  await screen.findByText('Waiting for simulator telemetry');
  expect(screen.queryByRole('banner')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Lighting instrumentation home' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Lighting overview', level: 1 })).toBeNull();
  expect(screen.getByRole('heading', { name: 'Lighting overview', level: 2 })).toBeTruthy();
  expect(screen.queryByRole('main')).toBeNull();
  expect(screen.getByRole('region', { name: 'Lighting' })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('Waiting for simulator telemetry');
  expect(screen.getByText('Updates automatically')).toBeTruthy();
});

it('pauses telemetry polling during an account recheck and resumes after recovery', async () => {
  let release!: (response: FetchResponseFixture) => void;
  let accountChecks = 0;
  const nativeInterval = window.setInterval.bind(window);
  const interval = vi.fn((callback: IntervalCallback, delay?: number) =>
    delay === 1000 ? 42 : nativeInterval(callback, delay));
  vi.stubGlobal('setInterval', interval);
  const clear = vi.spyOn(window, 'clearInterval');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/accounts/me') {
      accountChecks++;
      if (accountChecks === 2) return new Promise<FetchResponseFixture>(resolve => { release = resolve; });
      return { status: 200, ok: true, json: async () => ({
        userId: 'one', name: 'User', email: 'user@example.test', emailVerified: true,
        status: 'active', permissions: []
      }) };
    }
    return { status: 200, ok: true, json: async () => url === apiPath('/api/status')
      ? { mqttConnected: false, httpAvailable: true } : [] };
  }));
  render(<AccountBoundary>{() => <Dashboard showLegacyAccountNavigation={false} />}</AccountBoundary>);
  await screen.findByText('User');
  await waitFor(() => expect(interval.mock.calls.filter(([, delay]) => delay === 1000)).toHaveLength(1));
  fireEvent.focus(window);
  expect(clear).toHaveBeenCalledWith(42);
  await act(async () => { release({ status: 200, ok: true, json: async () => ({
    userId: 'one', name: 'User', email: 'user@example.test', emailVerified: true,
    status: 'active', permissions: []
  }) }); });
  await waitFor(() => expect(interval.mock.calls.filter(([, delay]) => delay === 1000)).toHaveLength(2));
});

it('hides the selected site when an instrumentation snapshot returns 404', async () => {
  let denied = false;
  let poll!: () => void;
  vi.stubGlobal('setInterval', (callback: () => void) => { poll = callback; return 42; });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `/api/building-control/buildings/${buildingId}`)
      return denied
        ? { status: 404, ok: false, json: async () => ({}) }
        : { status: 200, ok: true, json: async () => ({ id: buildingId, name: 'Private building' }) };
    if (url === apiPath('/api/status'))
      return { status: 200, ok: true, json: async () => ({ mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: '' }) };
    return { status: denied ? 404 : 200, ok: !denied, json: async () => [] };
  }));
  render(<BuildingSiteBoundary currentSite="instrumentation">{() =>
    <Dashboard showLegacyAccountNavigation={false} />
  }</BuildingSiteBoundary>);
  await screen.findByText('Waiting for simulator telemetry');
  const root = requiredElement(screen.getByRole('heading', { name: 'Lighting overview' }).closest<HTMLElement>('[data-protected-content]'));
  denied = true;
  await act(async () => { poll(); });
  expect(await screen.findByText(/This building is unavailable/)).toBeTruthy();
  expect(root.hidden).toBe(true);
  expect(screen.queryByRole('heading', { name: 'Lighting overview' })).toBeNull();
});

it.each([200, 503])('retries telemetry discovery when membership recheck returns %s', async membershipStatus => {
  let discovered = false, details = 0;
  let poll!: () => void;
  vi.stubGlobal('setInterval', (callback: () => void) => { poll = callback; return 42; });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `/api/building-control/buildings/${buildingId}`) {
      details++;
      return details === 1
        ? { status: 200, ok: true, json: async () => ({ id: buildingId, name: 'Private building' }) }
        : { status: membershipStatus, ok: membershipStatus === 200, json: async () => ({}) };
    }
    if (!discovered) return { status: 404, ok: false, json: async () => ({}) };
    return { status: 200, ok: true, json: async () => url === apiPath('/api/status')
      ? { mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: '' } : [] };
  }));
  render(<BuildingSiteBoundary currentSite="instrumentation">{() =>
    <Dashboard showLegacyAccountNavigation={false} />
  }</BuildingSiteBoundary>);
  expect(await screen.findByText('Instrumentation API unavailable')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Lighting overview' })).toBeTruthy();
  expect(screen.queryByText(/This building is unavailable/)).toBeNull();
  expect(details).toBe(2);
  discovered = true;
  await act(async () => { poll(); });
  expect(await screen.findByText('Waiting for simulator telemetry')).toBeTruthy();
});

it('aborts the prior building poll and ignores its late snapshot after selection changes', async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const firstRequests: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
  const secondRequests: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
  const firstController = {
    id: 'first-building-controller', floor: 1, status: 'Healthy', lastSeen: '', revision: 1, faults: [], rooms: []
  };
  const secondController = {
    id: 'second-building-controller', floor: 2, status: 'Healthy', lastSeen: '', revision: 1, faults: [], rooms: []
  };
  const transport = { mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: '' };
  const profile = {
    userId: 'one', name: 'User', email: 'user@example.test', emailVerified: true,
    status: 'active', permissions: []
  };
  const fetcher = vi.fn(async (url: string, options: RequestInit = {}) => {
    if (url === '/api/accounts/me')
      return { status: 200, ok: true, json: async () => profile };
    if (url === `/api/building-control/buildings/${buildingId}`)
      return { status: 200, ok: true, json: async () => ({ id: buildingId, name: 'First building' }) };
    if (url === `/api/building-control/buildings/${secondBuildingId}`)
      return { status: 200, ok: true, json: async () => ({ id: secondBuildingId, name: 'Second building' }) };
    const firstRoutes = [apiPath('/api/telemetry', buildingId), apiPath('/api/events', buildingId), apiPath('/api/status', buildingId)];
    const secondRoutes = [apiPath('/api/telemetry', secondBuildingId), apiPath('/api/events', secondBuildingId), apiPath('/api/status', secondBuildingId)];
    if (firstRoutes.includes(url)) {
      firstRequests.push({ url, signal: options.signal });
      await firstGate;
      return { status: 200, ok: true, json: async () => url === firstRoutes[0] ? [firstController]
        : url === firstRoutes[1] ? [] : transport };
    }
    if (secondRoutes.includes(url)) {
      secondRequests.push({ url, signal: options.signal });
      return { status: 200, ok: true, json: async () => url === secondRoutes[0] ? [secondController]
        : url === secondRoutes[1] ? [] : transport };
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<AccountBoundary>{() =>
    <BuildingSiteBoundary currentSite="instrumentation">{() =>
      <Dashboard showLegacyAccountNavigation={false} />
    }</BuildingSiteBoundary>
  }</AccountBoundary>);

  await screen.findByText('First building');
  await waitFor(() => expect(firstRequests).toHaveLength(3));
  act(() => {
    window.history.replaceState({}, '', `/instrumentation/?buildingId=${secondBuildingId}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await screen.findByText('Second building');
  await screen.findByText('Controller ID: second-building-controller');
  expect(firstRequests.every(request => request.signal?.aborted)).toBe(true);
  expect(secondRequests.map(request => request.url).sort()).toEqual([
    ...[apiPath('/api/events', secondBuildingId), apiPath('/api/status', secondBuildingId),
      apiPath('/api/telemetry', secondBuildingId)]
  ].sort());

  await act(async () => {
    releaseFirst();
    await new Promise(resolve => setImmediate(resolve));
  });
  expect(screen.getByText('Controller ID: second-building-controller')).toBeTruthy();
  expect(screen.queryByText('Controller ID: first-building-controller')).toBeNull();
});

it('marks cached telemetry as last observed when both transports fail and recovers live status', async () => {
  let tick!: () => void;
  const nativeInterval = window.setInterval.bind(window);
  vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
    if (delay === 1000) { tick = () => { if (typeof callback === 'function') callback(); }; return 42; }
    return nativeInterval(callback, delay);
  });
  const transport = { mqttConnected: false, httpAvailable: false, lastMqttConnectedAt: null, message: '' };
  const controller = {
    id: 'controller-cached', floor: 1, status: 'Healthy', lastSeen: '2026-01-01T00:00:00Z',
    revision: 1, faults: [], rooms: []
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, json: async () => url === apiPath('/api/status') ? transport : url === apiPath('/api/telemetry') ? [controller] : []
  })));
  render(<Dashboard />);
  await screen.findByText('Last observed: Healthy');
  expect(screen.getByRole('link', { name: 'Lighting instrumentation home' }).getAttribute('href'))
    .toBe(`/instrumentation/?buildingId=${buildingId}`);
  expect(screen.getByRole('link', { name: 'Buildings' }).getAttribute('href')).toBe('/');
  expect(screen.getByRole('status').textContent).toBe('Live telemetry unavailable');
  expect(screen.getByRole('status').classList.contains('is-connected')).toBe(false);
  expect(screen.getByText('Last observed online')).toBeTruthy();
  expect(screen.getByText('HTTP polling: unavailable · Source not reported')).toBeTruthy();
  expect(screen.getByText(/All values below are last observed, not current/)).toBeTruthy();
  transport.httpAvailable = true;
  await act(async () => { await tick(); });
  expect(screen.getByText('Healthy')).toBeTruthy();
  expect(screen.getByRole('status').classList.contains('is-connected')).toBe(true);
  expect(screen.queryByText('Last observed online')).toBeNull();
});

it('discloses HTTP polling separately from MQTT, including absent sources and API failures', async () => {
  let tick!: () => void;
  const nativeInterval = window.setInterval.bind(window);
  vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
    if (delay === 1000) { tick = () => { if (typeof callback === 'function') callback(); }; return 42; }
    return nativeInterval(callback, delay);
  });
  const transport: { mqttConnected: boolean; httpAvailable: boolean; lastMqttConnectedAt: string | null;
    message: string; simulatorHttpSource?: string | null } = {
    mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: '',
    simulatorHttpSource: 'http://simulator:5080'
  };
  const controller = { id: 'one', floor: 1, status: 'Healthy', lastSeen: '', revision: 1, faults: [], rooms: [] };
  let failing = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: !failing, json: async () => url === apiPath('/api/status') ? transport : url === apiPath('/api/telemetry') ? [controller] : []
  })));
  render(<Dashboard />);
  await screen.findByText('HTTP polling: available · Source: http://simulator:5080');
  expect(screen.getByRole('status').textContent).toContain('MQTT + HTTP polling');
  transport.httpAvailable = false;
  transport.simulatorHttpSource = null;
  await act(async () => { await tick(); });
  expect(screen.getByText('HTTP polling: unavailable · Source not reported')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('MQTT');
  delete transport.simulatorHttpSource;
  transport.httpAvailable = true;
  await act(async () => { await tick(); });
  expect(screen.getByText('HTTP polling: available · Source not reported')).toBeTruthy();
  failing = true;
  await act(async () => { await tick(); });
  expect(screen.getByText('HTTP polling state and source unavailable.')).toBeTruthy();
  expect(screen.queryByText(/http:\/\/simulator:5080/)).toBeNull();
});

it('exposes fixture fault counts and identities, even without controller fault records, and escapes IDs', async () => {
  const controller = {
    id: 'controller-fixtures', floor: 1, status: 'Faulted', lastSeen: '2026-01-01T00:00:00Z',
    revision: 1, faults: [], rooms: [{
      id: 'room', name: 'Office', controllerId: 'controller-fixtures', sensorTriggered: false, presence: false,
      lightStrips: [
        { id: '<fault-1>', roomId: 'room', isOn: true, isFaulted: true },
        { id: 'fault-2', roomId: 'room', isOn: false, isFaulted: true },
        { id: 'on', roomId: 'room', isOn: true, isFaulted: false }
      ]
    }]
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, json: async () => url === apiPath('/api/status')
      ? { mqttConnected: true, httpAvailable: false, lastMqttConnectedAt: null, message: '' }
      : url === apiPath('/api/telemetry') ? [controller] : []
  })));
  const { container } = render(<Dashboard />);
  await screen.findByText('Faulted fixtures: <fault-1>, fault-2');
  expect(screen.getByRole('img', { name: '1 of 3 lights on, 2 faulted; Faulted fixtures: <fault-1>, fault-2' })).toBeTruthy();
  expect(screen.getByText(/2 faulted fixtures/)).toBeTruthy();
  expect(container.querySelector('fault-1')).toBeNull();
});

it('renders external telemetry and event values as text rather than markup', async () => {
  const controller = {
    id: 'controller<&', floor: 1, status: '<unknown>', lastSeen: '', revision: 1,
    faults: [{ id: 'fault', scope: 'sensor', targetId: 'sensor', description: '<fault>' }],
    rooms: [{
      id: 'room', name: '<Room>', controllerId: 'controller<&', sensorTriggered: false, presence: true,
      lightStrips: [{ id: 'light"<&', roomId: 'room', isOn: true, isFaulted: false }]
    }]
  };
  const events = [{ eventId: 'event', controllerId: '<controller>', eventType: '<custom.event>',
    timestamp: '"><script>', state: controller }];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, json: async () => url === apiPath('/api/status')
      ? { mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: '' }
      : url === apiPath('/api/telemetry') ? [controller] : events
  })));
  const { container } = render(<Dashboard />);
  await screen.findByText('<Room>');
  expect(screen.getByRole('heading', { name: 'Floor 1' })).toBeTruthy();
  expect(screen.getByText('Controller ID: controller<&')).toBeTruthy();
  expect(screen.getByText('<unknown>')).toBeTruthy();
  expect(screen.getByText('<fault>')).toBeTruthy();
  expect(screen.getByText('<custom event>')).toBeTruthy();
  expect(screen.getByText('<controller>')).toBeTruthy();
  expect(screen.getByTitle('light"<&: on')).toBeTruthy();
  expect(container.querySelector('script, room, fault, controller, unknown')).toBeNull();
});

it('shows only the first 12 available events until expanded and follows refreshed snapshots', async () => {
  let tick!: () => void;
  const nativeInterval = window.setInterval.bind(window);
  vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
    if (delay === 1000) { tick = () => { if (typeof callback === 'function') callback(); }; return 42; }
    return nativeInterval(callback, delay);
  });
  const controller = { id: 'controller-with-a-very-long-identifier-123456789', floor: 12, status: 'Healthy',
    lastSeen: '', revision: 1, faults: [], rooms: [] };
  let events = Array.from({ length: 29 }, (_, index) => ({
    eventId: `event-${index}`, controllerId: `event-controller-${index}`,
    eventType: 'state.changed', timestamp: '2026-01-01T00:00:00Z', state: controller
  }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, json: async () => url === apiPath('/api/status')
      ? { mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: '' }
      : url === apiPath('/api/telemetry') ? [controller] : events
  })));
  render(<Dashboard />);
  const panel = await screen.findByRole('complementary', { name: 'Recent events' });
  expect(screen.getByRole('heading', { name: 'Floor 12' })).toBeTruthy();
  expect(screen.getByText(`Controller ID: ${controller.id}`)).toBeTruthy();
  expect(within(panel).getByText('Showing 12 of 29 available')).toBeTruthy();
  expect(within(panel).getByRole('region', { name: 'Available recent events' }).tabIndex).toBe(0);
  expect(within(panel).getAllByRole('article')).toHaveLength(12);
  expect(within(panel).queryByText('event-controller-28')).toBeNull();
  const toggle = within(panel).getByRole('button', { name: 'Show all available events' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(toggle);
  expect(within(panel).getByText('Showing 29 of 29 available')).toBeTruthy();
  expect(within(panel).getByText('event-controller-28')).toBeTruthy();
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  events = events.slice(0, 15);
  await act(async () => { await tick(); });
  expect(within(panel).getByText('Showing 15 of 15 available')).toBeTruthy();
  fireEvent.click(within(panel).getByRole('button', { name: 'Show fewer events' }));
  expect(within(panel).getByText('Showing 12 of 15 available')).toBeTruthy();
  events = events.slice(0, 1);
  await act(async () => { await tick(); });
  expect(within(panel).getByText('Showing 1 of 1 available')).toBeTruthy();
  expect(within(panel).queryByRole('button')).toBeNull();
  events = [];
  await act(async () => { await tick(); });
  expect(within(panel).getByText('Showing 0 of 0 available')).toBeTruthy();
  expect(within(panel).getByText('No events recorded yet.')).toBeTruthy();
});

it('clears previously live values after a stalled refresh and recovers on a later poll', async () => {
  vi.useFakeTimers();
  let stalled = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (stalled) return new Promise(() => {});
    return { ok: true, json: async () => url === apiPath('/api/status')
      ? { mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: '' }
      : url === apiPath('/api/telemetry')
        ? [{ id: 'live-controller', floor: 1, status: 'Healthy', lastSeen: '', revision: 1, rooms: [], faults: [] }]
        : [] };
  }));
  render(<Dashboard />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByText('Controller ID: live-controller')).toBeTruthy();
  stalled = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(screen.getByRole('status').textContent).toBe('Instrumentation API unavailable');
  expect(screen.queryByText('Controller ID: live-controller')).toBeNull();
  stalled = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(screen.getByText('Controller ID: live-controller')).toBeTruthy();
});

it('shows waiting, an API failure, then a recovered snapshot and stops polling on unmount', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let failing = true;
  let tick!: () => void;
  const nativeInterval = window.setInterval.bind(window);
  const interval = vi.fn((callback: IntervalCallback, delay?: number) => {
    if (delay === 1000) { tick = () => { if (typeof callback === 'function') callback(); }; return 42; }
    return nativeInterval(callback, delay);
  });
  vi.stubGlobal('setInterval', interval);
  const clear = vi.spyOn(window, 'clearInterval');
  const transport = { mqttConnected: false, httpAvailable: true, lastMqttConnectedAt: null, message: '' };
  const controller = {
    id: 'controller-1', floor: 1, status: 'Healthy', lastSeen: '2026-01-01T00:00:00Z', revision: 1,
    faults: [], rooms: [{ id: 'room-1', name: 'Office', controllerId: 'controller-1', sensorTriggered: true,
      presence: true, lightStrips: [{ id: 'light-1', roomId: 'room-1', isOn: true, isFaulted: false }] }]
  };
  const fetcher = vi.fn(async (url: string, options: RequestInit = {}) => {
    await pending;
    return { ok: !failing, json: async () => url === apiPath('/api/telemetry') ? [controller] : url === apiPath('/api/events') ? [] : transport };
  });
  vi.stubGlobal('fetch', fetcher);
  const { unmount } = render(<Dashboard />);
  expect(screen.getByRole('status').textContent).toContain('Waiting for telemetry');
  await act(async () => { release(); });
  await screen.findByText('Instrumentation API unavailable');
  expect(screen.getByText('Live data unavailable. Retrying automatically.')).toBeTruthy();
  expect(screen.getByText('Could not load controller state. Check the instrumentation service.')).toBeTruthy();
  failing = false;
  await act(async () => { tick(); });
  await screen.findByText('Office');
  expect(screen.getByRole('status').textContent).toContain('1 controller reporting · HTTP fallback');
  expect(screen.getByRole('img', { name: '1 lights on, 0 off, 0 faulted' })).toBeTruthy();
  const apiRequest = fetcher.mock.calls.find(([url]) => url.startsWith('/api/'));
  if (!apiRequest) throw new Error('Expected API request');
  const signal = requiredSignal(apiRequest[1]?.signal);
  unmount();
  expect(clear).toHaveBeenCalledWith(42);
  expect(signal.aborted).toBe(true);
  const calls = fetcher.mock.calls.length;
  tick();
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(calls));
  expect(interval).toHaveBeenCalledWith(expect.any(Function), 1000);
});

it('distinguishes an expired sign-in from an instrumentation outage', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/auth/session'
    ? { ok: true, json: async () => ({ authenticated: false }) }
    : { ok: false, status: 401, json: async () => ({}) }));

  render(<Dashboard />);

  await waitFor(() => expect(requiredElement(document.getElementById('connectionStatusText')).textContent)
    .toBe('Your sign-in is required or has expired.'));
  expect(screen.getAllByRole('link', { name: 'Sign in' }).some(link =>
    link.getAttribute('href') === `/auth/login?returnUrl=${encodeURIComponent(`/instrumentation/?buildingId=${buildingId}`)}`)).toBe(true);
  expect(screen.queryByText('Instrumentation API unavailable')).toBeNull();
});

it('clears the expired-session notice when polling recovers after another-tab sign-in', async () => {
  let signedIn = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/auth/session')
      return { ok: true, status: 200, json: async () => ({ authenticated: signedIn }) };
    if (url === '/api/recovered' && signedIn) return { ok: true, status: 200 };
    return { ok: false, status: 401, json: async () => ({}) };
  }));
  render(<Dashboard />);

  await waitFor(() => expect(document.querySelector('.authentication-required')?.textContent)
    .toContain('Your sign-in is required or has expired.'));
  signedIn = true;
  await act(async () => { await fetchWithAuthentication('/api/recovered'); });

  await waitFor(() => expect(document.querySelector('.authentication-required')).toBeNull());
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
});
