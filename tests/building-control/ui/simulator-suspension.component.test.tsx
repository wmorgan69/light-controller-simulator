import { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProtectedContent } from '../../../src/shared/frontend/account';
import { buildingUnavailableEvent } from '../../../src/shared/frontend/building-selection';
import { App } from '../../../src/building-control/ui/frontend/SimulatorApp';

vi.mock('../../../src/building-control/ui/frontend/scene/SceneCanvas', () => ({
  SceneCanvas: () => <div data-testid="scene" />
}));
vi.mock('../../../src/building-control/ui/frontend/editor/BuildingEditor', () => ({
  default: () => <input aria-label="editor draft" />
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('aborts and fences old requests during a same-account suspension without losing editor state', async () => {
  const building = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  window.history.replaceState(null, '', `/building-control/?buildingId=${building}`);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  let releaseView!: (value: unknown) => void;
  let releaseCapability!: (value: unknown) => void;
  let releaseStatus!: (value: unknown) => void;
  const signals: AbortSignal[] = [];
  let views = 0, capabilities = 0, statuses = 0;
  const unavailable = vi.fn();
  window.addEventListener(buildingUnavailableEvent, unavailable);
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/building-view')) {
      if (++views === 1) {
        if (init?.signal) signals.push(init.signal);
        return new Promise(resolve => { releaseView = resolve; });
      }
      return Promise.resolve(json({ design: null, controllers: [] }));
    }
    if (url.endsWith('/capabilities')) {
      if (++capabilities === 1) {
        if (init?.signal) signals.push(init.signal);
        return new Promise(resolve => { releaseCapability = resolve; });
      }
      return Promise.resolve(json({ mutationsAllowed: true, editorAllowed: false }));
    }
    if (url.endsWith('/building-design-status')) {
      if (++statuses === 1) {
        if (init?.signal) signals.push(init.signal);
        return new Promise(resolve => { releaseStatus = resolve; });
      }
      return Promise.resolve(json({ savedRevision: 2, runningRevision: 2, activationStatus: 'active',
        pendingCleanup: 0, failedCleanup: 1, completedCleanup: 0 }));
    }
    return Promise.resolve(json({ mqttConnected: true }));
  }));
  function Harness() {
    const [active, setActive] = useState(true);
    const rootRef = useRef<HTMLDivElement | null>(null);
    return <><button onClick={() => setActive(value => !value)}>Toggle</button>
      <ProtectedContent active={active} rootRef={rootRef}><App showLegacyAccountNavigation={false} /></ProtectedContent></>;
  }
  try {
    render(<Harness />);
    await waitFor(() => expect(signals).toHaveLength(3));
    fireEvent.change(screen.getByLabelText('editor draft'), { target: { value: 'retained' } });
    fireEvent.click(screen.getByText('Toggle'));
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(screen.queryByTestId('scene')).toBeNull();
    fireEvent.click(screen.getByText('Toggle'));
    await waitFor(() => expect(capabilities).toBe(2));
    expect((screen.getByLabelText('editor draft') as HTMLInputElement).value).toBe('retained');
    expect(await screen.findByText('Building active · controller cleanup needs attention')).toBeTruthy();
    await act(async () => {
      releaseView({ ok: false, status: 404 });
      releaseCapability({ ok: false, status: 404 });
      releaseStatus(json({ savedRevision: 99, runningRevision: 99, activationStatus: 'active',
        pendingCleanup: 0, failedCleanup: 0, completedCleanup: 0 }));
    });

    expect(unavailable).not.toHaveBeenCalled();
    expect(screen.getByText('Building active · controller cleanup needs attention')).toBeTruthy();
  } finally {
    window.removeEventListener(buildingUnavailableEvent, unavailable);
  }
});

it('does not apply or retry a mutation interrupted by suspension', async () => {
  const building = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  window.history.replaceState(null, '', `/building-control/?buildingId=${building}`);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const controller = { id: 'controller-1', floor: 1, status: 'Healthy', lastSeen: '', revision: 1, rooms: [], faults: [] };
  let releaseMutation!: (value: unknown) => void;
  const fetcher = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/scenarios/reset') && init?.method === 'POST')
      return Promise.resolve({ ok: true, status: 200,
        json: () => new Promise(resolve => { releaseMutation = resolve; }) });
    if (url.endsWith('/building-view')) return Promise.resolve(json({ design: null, controllers: [controller] }));
    if (url.endsWith('/capabilities')) return Promise.resolve(json({ mutationsAllowed: true, editorAllowed: false }));
    if (url.endsWith('/status')) return Promise.resolve(json({ mqttConnected: true }));
    return Promise.resolve({ ok: false, status: 503 });
  });
  vi.stubGlobal('fetch', fetcher);
  function Harness() {
    const [active, setActive] = useState(true);
    const rootRef = useRef<HTMLDivElement | null>(null);
    return <><button onClick={() => setActive(value => !value)}>Toggle</button>
      <ProtectedContent active={active} rootRef={rootRef}><App showLegacyAccountNavigation={false} /></ProtectedContent></>;
  }
  render(<Harness />);
  const reset = await screen.findByRole<HTMLButtonElement>('button', { name: 'Reset building' });
  await waitFor(() => expect(reset.disabled).toBe(false));
  fireEvent.click(reset);
  await waitFor(() => expect(releaseMutation).toBeDefined());
  fireEvent.click(screen.getByText('Toggle'));
  fireEvent.click(screen.getByText('Toggle'));
  await act(async () => { releaseMutation({ controllers: [] }); });
  expect(await screen.findByText(/A control action may have completed/)).toBeTruthy();
  expect(screen.queryByText('Scenario applied.')).toBeNull();
  expect(fetcher.mock.calls.filter(([url, init]) => url.endsWith('/scenarios/reset') && init?.method === 'POST')).toHaveLength(1);
});
