import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import BuildingAccountActions from '../../src/building-control/ui/frontend/shared/AccountActions';
import InstrumentationAccountActions from '../../src/instrumentation/ui/frontend/AccountActions';
import { fetchWithAuthentication as buildingFetch } from '../../src/building-control/ui/frontend/shared/auth-session';
import { fetchWithAuthentication as instrumentationFetch } from '../../src/instrumentation/ui/frontend/auth-session';

interface FetchResponseFixture {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
}

type FetchMock = (url: string, options?: RequestInit) => Promise<FetchResponseFixture>;
type ResolveResponse = (response: FetchResponseFixture) => void;

const fetchMock = (implementation: FetchMock) => vi.fn(implementation);
const requiredResolver = (resolver: ResolveResponse | undefined): ResolveResponse => {
  if (!resolver) throw new Error('Expected pending session request');
  return resolver;
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch]
])('%s ignores an older successful API response after a 401', async (_name, Component, protectedFetch) => {
  let resolveOld!: ResolveResponse;
  const oldResponse = new Promise<FetchResponseFixture>(resolve => { resolveOld = resolve; });
  let authenticated = true;
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/auth/session')
      return { ok: true, json: async () => ({ authenticated }) };
    if (url === '/old') return oldResponse;
    return { status: 401 };
  }));
  render(<Component />);
  await screen.findByRole('button', { name: 'Sign out' });
  const oldRequest = protectedFetch('/old');
  authenticated = false;
  await act(async () => { await protectedFetch('/new'); });
  await waitFor(() => expect(document.querySelector('.authentication-required')).not.toBeNull());
  await act(async () => {
    resolveOld({ status: 200 });
    await oldRequest;
  });
  expect(document.querySelector('.authentication-required')).not.toBeNull();
  expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
  authenticated = true;
  await act(async () => { await protectedFetch('/old'); });
  await waitFor(() => expect(document.querySelector('.authentication-required')).toBeNull());
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch]
])('%s ignores an outdated session check after a 401', async (_name, Component, protectedFetch) => {
  let resolveInitial!: ResolveResponse;
  const initial = new Promise<FetchResponseFixture>(resolve => { resolveInitial = resolve; });
  let sessions = 0;
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/auth/session') {
      sessions++;
      return sessions === 1 ? initial : { ok: true, json: async () => ({ authenticated: false }) };
    }
    return { status: 401 };
  }));
  render(<Component />);
  await act(async () => { await protectedFetch('/new'); });
  await act(async () => {
    resolveInitial({ ok: true, json: async () => ({ authenticated: true }) });
    await initial;
  });
  expect(document.querySelector('.authentication-required')).not.toBeNull();
  expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch]
])('%s recovers despite repeated 401 responses during a slow authoritative check', async (_name, Component, protectedFetch) => {
  let resolveRecovery!: ResolveResponse;
  const recovery = new Promise<FetchResponseFixture>(resolve => { resolveRecovery = resolve; });
  let sessions = 0;
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/auth/session') {
      sessions++;
      return sessions === 1
        ? { ok: true, json: async () => ({ authenticated: false }) }
        : recovery;
    }
    return { status: 401 };
  }));
  render(<Component />);
  await act(async () => { await protectedFetch('/poll'); });
  expect(sessions).toBe(2);
  await act(async () => { await protectedFetch('/poll'); await protectedFetch('/poll'); });
  await act(async () => {
    resolveRecovery({ ok: true, json: async () => ({ authenticated: true }) });
    await recovery;
  });
  await waitFor(() => expect(document.querySelector('.authentication-required')).toBeNull());
  expect(sessions).toBe(2);
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch]
])('%s rechecks after sign-in while an initial stale session check is pending', async (_name, Component, protectedFetch) => {
  let resolveInitial!: ResolveResponse;
  const initial = new Promise<FetchResponseFixture>(resolve => { resolveInitial = resolve; });
  let sessions = 0;
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/auth/session') {
      sessions++;
      return sessions === 1 ? initial : { ok: true, json: async () => ({ authenticated: true }) };
    }
    return { status: 200 };
  }));
  render(<Component />);
  await act(async () => { await protectedFetch('/poll'); await protectedFetch('/poll'); });
  expect(sessions).toBe(1);
  await act(async () => {
    resolveInitial({ ok: true, json: async () => ({ authenticated: false }) });
    await initial;
  });
  await screen.findByRole('button', { name: 'Sign out' });
  expect(sessions).toBe(2);
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch]
])('%s times out a stalled check and performs one queued recovery check', async (_name, Component, protectedFetch) => {
  vi.useFakeTimers();
  let sessions = 0;
  let signal!: AbortSignal;
  vi.stubGlobal('fetch', fetchMock((url, options) => {
    if (url === '/auth/session') {
      sessions++;
      if (sessions === 1) {
        if (!options?.signal) throw new Error('Expected request signal');
        signal = options.signal;
        return new Promise<FetchResponseFixture>(() => {});
      }
      return Promise.resolve({ ok: true, json: async () => ({ authenticated: true }) });
    }
    return Promise.resolve({ status: 200 });
  }));
  render(<Component />);
  await act(async () => { await protectedFetch('/poll'); await protectedFetch('/poll'); });
  expect(sessions).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(signal.aborted).toBe(true);
  expect(sessions).toBe(2);
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(sessions).toBe(2);
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch]
])('%s does not loop when success events overlap unauthenticated checks', async (_name, Component, protectedFetch) => {
  vi.useFakeTimers();
  let resolveInitial!: ResolveResponse;
  let resolveFollowup!: ResolveResponse;
  const initial = new Promise<FetchResponseFixture>(resolve => { resolveInitial = resolve; });
  const followup = new Promise<FetchResponseFixture>(resolve => { resolveFollowup = resolve; });
  let sessions = 0;
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/auth/session') {
      sessions++;
      if (sessions === 1) return initial;
      if (sessions === 2) return followup;
      return { ok: true, json: async () => ({ authenticated: true }) };
    }
    return { status: 200 };
  }));
  render(<Component />);
  await act(async () => { await protectedFetch('/poll'); });
  await act(async () => {
    resolveInitial({ ok: true, json: async () => ({ authenticated: false }) });
    await initial;
  });
  expect(sessions).toBe(2);
  await act(async () => { await protectedFetch('/poll'); await protectedFetch('/poll'); });
  await act(async () => {
    resolveFollowup({ ok: true, json: async () => ({ authenticated: false }) });
    await followup;
  });
  expect(sessions).toBe(2);
  await act(async () => { await protectedFetch('/later-poll'); });
  expect(sessions).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  expect(sessions).toBe(3);
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch]
])('%s backs off repeated inconsistent session results', async (_name, Component, protectedFetch) => {
  vi.useFakeTimers();
  const pending: ResolveResponse[] = [];
  let sessions = 0;
  vi.stubGlobal('fetch', fetchMock(url => {
    if (url === '/auth/session') {
      sessions++;
      if (sessions === 1) return Promise.resolve({ ok: true, json: async () => ({ authenticated: false }) });
      return new Promise<FetchResponseFixture>(resolve => { pending.push(resolve); });
    }
    return Promise.resolve({ status: 200 });
  }));
  render(<Component />);
  await act(async () => {});
  await act(async () => { await protectedFetch('/poll'); await protectedFetch('/poll'); });
  await act(async () => { requiredResolver(pending.shift())({ ok: true, json: async () => ({ authenticated: false }) }); });
  expect(sessions).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(sessions).toBe(3);
  await act(async () => { await protectedFetch('/poll'); await protectedFetch('/poll'); });
  await act(async () => { requiredResolver(pending.shift())({ ok: true, json: async () => ({ authenticated: false }) }); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
  expect(sessions).toBe(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(sessions).toBe(4);
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch, 'stale false'],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch, 'stale false'],
  ['Building Control', BuildingAccountActions, buildingFetch, 'timeout'],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch, 'timeout']
])('%s rechecks after another success during a recovery check', async (_name, Component, protectedFetch, outcome) => {
  vi.useFakeTimers();
  let resolveRecovery!: ResolveResponse;
  const recovery = new Promise<FetchResponseFixture>(resolve => { resolveRecovery = resolve; });
  let sessions = 0;
  vi.stubGlobal('fetch', fetchMock(url => {
    if (url === '/auth/session') {
      sessions++;
      if (sessions === 2) return recovery;
      return Promise.resolve({ ok: true, json: async () => ({ authenticated: sessions >= 3 }) });
    }
    return Promise.resolve({ status: 200 });
  }));
  render(<Component />);
  await act(async () => {});
  await act(async () => { await protectedFetch('/first-success'); });
  expect(sessions).toBe(2);
  await act(async () => { await protectedFetch('/new-success'); await protectedFetch('/new-success'); });
  if (outcome === 'timeout') {
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  } else {
    await act(async () => {
      resolveRecovery({ ok: true, json: async () => ({ authenticated: false }) });
      await recovery;
    });
  }
  expect(sessions).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(999); });
  expect(sessions).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(sessions).toBe(3);
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(sessions).toBe(3);
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch]
])('%s recovers when polling is faster than the session check', async (_name, Component, protectedFetch) => {
  let resolveRecovery!: ResolveResponse;
  const recovery = new Promise<FetchResponseFixture>(resolve => { resolveRecovery = resolve; });
  let sessions = 0;
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/auth/session') {
      sessions++;
      if (sessions === 1) return { ok: true, json: async () => ({ authenticated: false }) };
      return recovery;
    }
    return { status: url === '/unauthorized' ? 401 : 200 };
  }));
  render(<Component />);
  await act(async () => { await protectedFetch('/unauthorized'); });
  expect(document.querySelector('.authentication-required')).not.toBeNull();
  await act(async () => {
    await protectedFetch('/poll-1');
    await protectedFetch('/poll-2');
    await protectedFetch('/poll-3');
  });
  expect(sessions).toBe(2);
  await act(async () => {
    resolveRecovery({ ok: true, json: async () => ({ authenticated: true }) });
    await recovery;
  });
  await waitFor(() => expect(document.querySelector('.authentication-required')).toBeNull());
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  await act(async () => { await protectedFetch('/poll-4'); await protectedFetch('/poll-5'); });
  expect(sessions).toBe(2);
});

it.each([
  ['Building Control', BuildingAccountActions, buildingFetch],
  ['Instrumentation', InstrumentationAccountActions, instrumentationFetch]
])('%s queues one fresh check when a 401 interrupts an in-flight check', async (_name, Component, protectedFetch) => {
  let resolveInitial!: ResolveResponse;
  const initial = new Promise<FetchResponseFixture>(resolve => { resolveInitial = resolve; });
  let sessions = 0;
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/auth/session') {
      sessions++;
      return sessions === 1 ? initial : { ok: true, json: async () => ({ authenticated: false }) };
    }
    return { status: 401 };
  }));
  render(<Component />);
  await act(async () => { await protectedFetch('/unauthorized'); await protectedFetch('/unauthorized'); });
  expect(sessions).toBe(1);
  await act(async () => {
    resolveInitial({ ok: true, json: async () => ({ authenticated: true }) });
    await initial;
  });
  await waitFor(() => expect(sessions).toBe(2));
  expect(document.querySelector('.authentication-required')).not.toBeNull();
  expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
});

it.each([
  ['Building Control', BuildingAccountActions],
  ['Instrumentation', InstrumentationAccountActions]
])('%s reports local sign-out when provider logout fails', async (_name, Component) => {
  let authenticated = true;
  vi.stubGlobal('fetch', fetchMock(async url => {
    if (url === '/auth/session')
      return { ok: true, json: async () => ({ authenticated }) };
    if (url.startsWith('/auth/logout')) {
      authenticated = false;
      return { ok: false, status: 503 };
    }
    throw new Error('Unexpected request');
  }));
  render(<Component />);
  fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
  expect(await screen.findByText(/Signed out of this application/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
  expect(screen.getByText(/Identity provider sign-out could not be completed/)).toBeTruthy();
});
