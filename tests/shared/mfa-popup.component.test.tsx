import React from 'react';
import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountBoundary, useAccountActive } from '../../src/shared/frontend/account';
import { MfaVerification, useMfaPopup } from '../../src/shared/frontend/mfa-popup';
import { installSessionBinding, pauseBoundSessionForSignOut } from '../../src/shared/frontend/session-binding';

function Verification({ scope = 'account:building', active = true }: { scope?: string; active?: boolean }) {
  const flow = useMfaPopup(scope, active);
  return <MfaVerification flow={flow} needed />;
}

const popup = () => ({ opener: window as Window | null, location: { replace: vi.fn() }, close: vi.fn(), focus: vi.fn(), closed: false });
let opened: ReturnType<typeof popup>;
let requestId: string;
let serverStatus: string;
function message(status = 'completed', overrides: MessageEventInit = {}) {
  window.dispatchEvent(new MessageEvent('message', {
    origin: window.location.origin, source: opened as unknown as Window,
    data: { type: 'devices:mfa-popup', status, requestId }, ...overrides
  }));
}
async function start() {
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  await act(async () => {});
  expect(opened.location.replace).toHaveBeenCalledOnce();
}
async function poll(status: string) {
  serverStatus = status;
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
}

beforeEach(() => {
  requestId = '';
  serverStatus = 'pending';
  vi.useFakeTimers();
  opened = popup();
  vi.stubGlobal('crypto', webcrypto);
  vi.spyOn(window, 'open').mockReturnValue(opened as unknown as Window);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const suppliedId = (JSON.parse(String(init?.body)) as { requestId: string }).requestId;
    if (url === '/auth/mfa/popup') requestId = suppliedId;
    else expect(suppliedId).toBe(requestId);
    expect(suppliedId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Headers(init?.headers).get('X-CSRF')).toBe('1');
    expect(init?.credentials).toBe('same-origin');
    expect(window.open).toHaveBeenCalled();
    expect(opened.opener).toBeNull();
    if (url === '/auth/mfa/popup/status') return new Response(JSON.stringify({ status: serverStatus }));
    return new Response(JSON.stringify({ authorizationUrl: 'https://identity.example.test/authorize' }));
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('severs the opener before provider navigation and accepts only authenticated polling, never messages', async () => {
  const required = vi.fn();
  window.addEventListener('devices:authentication-required', required);
  const { rerender } = render(<Verification />);
  await start();
  act(() => {
    message('completed', { origin: 'https://untrusted.example.test' });
    message('completed', { source: window });
    message('completed', { data: { type: 'devices:mfa-popup', status: 'completed', requestId: 'stale' } });
    message('unknown');
  });
  expect(required).not.toHaveBeenCalled();
  act(() => message());
  expect(required).not.toHaveBeenCalled();
  await poll('completed');
  expect(required).toHaveBeenCalledOnce();
  expect(opened.close).toHaveBeenCalledOnce();
  act(() => message());
  expect(required).toHaveBeenCalledOnce();
  rerender(<Verification active={false} />);
  rerender(<Verification />);
  expect(screen.getByText(/Editing could not be verified/)).toBeTruthy();
  window.removeEventListener('devices:authentication-required', required);
});

it('moves focus to the pending verification controls and restores it on cancellation', async () => {
  render(<Verification />);
  const initiatingButton = screen.getByRole('button', { name: 'Verify' });
  initiatingButton.focus();
  await start();
  expect(screen.getByRole('button', { name: 'Return to verification' })).toBe(initiatingButton);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Return to verification' }));
  const cancel = screen.getByRole('button', { name: 'Cancel verification' });
  cancel.focus();
  fireEvent.click(cancel);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Verify' }));
});

it.each(['cancel', 'denied', 'closed', 'timeout'] as const)('offers recovery after %s and ignores late success', async failure => {
  const required = vi.fn();
  window.addEventListener('devices:authentication-required', required);
  render(<Verification />);
  await start();
  if (failure === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'Cancel verification' }));
  if (failure === 'denied') await poll('failed');
  if (failure === 'closed' || failure === 'timeout') {
    if (failure === 'closed') opened.closed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(failure === 'closed' ? 500 : 120000); });
  }
  expect(screen.getByRole('button', { name: 'Verify' })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Verify' }));
  expect(screen.getByRole('alert').textContent).toMatch(/cancelled|not completed|closed|timed out/);
  act(() => message());
  await poll('completed');
  expect(required).not.toHaveBeenCalled();
  window.removeEventListener('devices:authentication-required', required);
});

it('reports blocked windows without starting an authorization request', () => {
  vi.mocked(window.open).mockReturnValue(null);
  render(<Verification />);
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  expect(screen.getByText(/window was blocked/)).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([403, 409, 503])('closes the window and provides recovery when initialization returns %s', async status => {
  vi.mocked(fetch).mockResolvedValue(new Response('{}', { status }));
  render(<Verification />);
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  await act(async () => {});
  expect(screen.getByText(/Verification was not completed/)).toBeTruthy();
  expect(opened.close).toHaveBeenCalledOnce();
  expect(opened.location.replace).not.toHaveBeenCalled();
});

it.each(['http://identity.example.test/authorize', 'javascript:alert(1)', '//identity.example.test', 'https://user:pass@identity.example.test'])(
  'never navigates to an unsafe authorization URL: %s', async authorizationUrl => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ authorizationUrl })));
    render(<Verification />);
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await act(async () => {});
    expect(screen.getByText(/Verification was not completed/)).toBeTruthy();
    expect(opened.location.replace).not.toHaveBeenCalled();
    expect(opened.close).toHaveBeenCalledOnce();
  }
);

it('closes and fences the popup when its account or building scope is replaced', async () => {
  const required = vi.fn();
  window.addEventListener('devices:authentication-required', required);
  const { rerender } = render(<Verification />);
  await start();
  rerender(<Verification scope="another-account:another-building" />);
  expect(opened.close).toHaveBeenCalledOnce();
  act(() => message());
  expect(required).not.toHaveBeenCalled();
  window.removeEventListener('devices:authentication-required', required);
});

it('fails closed if the opener cannot be severed', () => {
  Object.defineProperty(opened, 'opener', { get: () => window, set: () => {} });
  render(<Verification />);
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  expect(screen.getByText(/Verification was not completed/)).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
  expect(opened.location.replace).not.toHaveBeenCalled();
});

it('does not overlap polls and ignores a pending result after cancellation', async () => {
  let release!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation(async (url) => url === '/auth/mfa/popup'
    ? new Response(JSON.stringify({ authorizationUrl: 'https://identity.example.test/authorize' }))
    : new Promise(resolve => { release = resolve; }));
  const required = vi.fn();
  window.addEventListener('devices:authentication-required', required);
  render(<Verification />);
  await start();
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(fetch).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel verification' }));
  await act(async () => release(new Response(JSON.stringify({ status: 'completed' }))));
  expect(required).not.toHaveBeenCalled();
  window.removeEventListener('devices:authentication-required', required);
});

it('checks status again after a pre-close pending poll and refreshes the account on completion', async () => {
  let releasePending!: (response: Response) => void;
  const statusCalls: RequestInit[] = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === '/auth/mfa/popup') return new Response(JSON.stringify({ authorizationUrl: 'https://identity.example.test/authorize' }));
    statusCalls.push(init!);
    if (statusCalls.length === 1) return new Promise(resolve => { releasePending = resolve; });
    return new Response(JSON.stringify({ status: 'completed' }));
  });
  const required = vi.fn();
  window.addEventListener('devices:authentication-required', required);
  const { rerender } = render(<Verification />);
  await start();
  opened.closed = true;
  await act(async () => releasePending(new Response(JSON.stringify({ status: 'pending' }))));
  expect(statusCalls).toHaveLength(2);
  expect(statusCalls[1].credentials).toBe('same-origin');
  expect(statusCalls[1].cache).toBe('no-store');
  expect(new Headers(statusCalls[1].headers).get('X-CSRF')).toBe('1');
  expect(statusCalls[1].body).toBe(statusCalls[0].body);
  expect(required).toHaveBeenCalledOnce();
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
    '/auth/mfa/popup', '/auth/mfa/popup/status', '/auth/mfa/popup/status'
  ]);
  rerender(<Verification active={false} />);
  rerender(<Verification />);
  expect(screen.getByText(/Editing could not be verified/)).toBeTruthy();
  window.removeEventListener('devices:authentication-required', required);
});

it.each(['pending', 'failed', 'error', 'timeout'] as const)(
  'ends the final post-close status check on %s without claiming success', async result => {
    let statusCalls = 0;
    let finalSignal: AbortSignal | undefined;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url === '/auth/mfa/popup') return new Response(JSON.stringify({ authorizationUrl: 'https://identity.example.test/authorize' }));
      statusCalls++;
      if (statusCalls < 3) return new Response(JSON.stringify({ status: 'pending' }));
      finalSignal = init?.signal ?? undefined;
      if (result === 'timeout') return new Promise(() => {});
      if (result === 'error') return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({ status: result }));
    });
    const required = vi.fn();
    window.addEventListener('devices:authentication-required', required);
    render(<Verification />);
    await start();
    opened.closed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(result === 'timeout' ? 10500 : 500); });
    expect(statusCalls).toBe(3);
    expect(screen.getByRole('alert').textContent).toMatch(result === 'pending' ? /closed before completion/ : /not completed/);
    if (result === 'timeout') expect(finalSignal?.aborted).toBe(true);
    expect(required).not.toHaveBeenCalled();
    window.removeEventListener('devices:authentication-required', required);
  }
);

it.each(['cancel', 'scope', 'unmount'] as const)(
  'aborts and fences the final post-close check after %s', async action => {
    let statusCalls = 0;
    let releaseFinal!: (response: Response) => void;
    let finalSignal: AbortSignal | undefined;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url === '/auth/mfa/popup') return new Response(JSON.stringify({ authorizationUrl: 'https://identity.example.test/authorize' }));
      statusCalls++;
      if (statusCalls < 3) return new Response(JSON.stringify({ status: 'pending' }));
      finalSignal = init?.signal ?? undefined;
      return new Promise(resolve => { releaseFinal = resolve; });
    });
    const required = vi.fn();
    window.addEventListener('devices:authentication-required', required);
    const { rerender, unmount } = render(<Verification />);
    await start();
    opened.closed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(statusCalls).toBe(3);
    if (action === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'Cancel verification' }));
    else if (action === 'scope') rerender(<Verification scope="another-account:another-building" />);
    else unmount();
    expect(finalSignal?.aborted).toBe(true);
    await act(async () => releaseFinal(new Response(JSON.stringify({ status: 'completed' }))));
    expect(required).not.toHaveBeenCalled();
    expect(statusCalls).toBe(3);
    window.removeEventListener('devices:authentication-required', required);
  }
);

it.each([401, 403, 409, 503])('provides explicit recovery without claiming completion when polling returns %s', async status => {
  vi.mocked(fetch).mockImplementation(async url => url === '/auth/mfa/popup'
    ? new Response(JSON.stringify({ authorizationUrl: 'https://identity.example.test/authorize' }))
    : new Response('{}', { status }));
  const required = vi.fn();
  window.addEventListener('devices:authentication-required', required);
  render(<Verification />);
  await start();
  expect(screen.getByText(/Verification was not completed/)).toBeTruthy();
  expect(opened.close).toHaveBeenCalledOnce();
  expect(required).not.toHaveBeenCalled();
  window.removeEventListener('devices:authentication-required', required);
});

it('cancels initialization before its URL arrives without navigating the closed popup', async () => {
  let release!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValue(new Promise(resolve => { release = resolve; }));
  render(<Verification />);
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel verification' }));
  await act(async () => release(new Response(JSON.stringify({ authorizationUrl: 'https://identity.example.test' }))));
  expect(opened.location.replace).not.toHaveBeenCalled();
  expect(screen.getByText(/Verification cancelled/)).toBeTruthy();
});

it('preserves manual-close recovery while initialization is still pending', async () => {
  let release!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValue(new Promise(resolve => { release = resolve; }));
  render(<Verification />);
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  opened.closed = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(screen.getByText(/verification window closed before completion/)).toBeTruthy();
  await act(async () => release(new Response(JSON.stringify({ authorizationUrl: 'https://identity.example.test' }))));
  expect(opened.location.replace).not.toHaveBeenCalled();
});

describe('with the account boundary and session binding', () => {
  const userA = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  const userB = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
  const sessionA = 'A'.repeat(43);
  const sessionB = 'B'.repeat(43);
  const sessionC = 'C'.repeat(43);
  let server: { user: string; session: string; verified: boolean };
  let holdMe: boolean;
  let holdStatus: boolean;
  let holdContext: boolean;
  let releaseContext: Array<() => void>;
  let cookiePending: boolean;
  let contextCalls: number;
  let releaseMe: Array<() => void>;
  let releaseStatus: ((status: string) => void) | undefined;
  let statusHeaders: Array<string | null>;
  let meHeaders: Array<string | null>;
  let uninstall: () => void;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

  function BoundVerification({ userId, verified }: { userId: string; verified: boolean }) {
    const flow = useMfaPopup(`${userId}:building`, useAccountActive());
    return <><p>{`content:${userId}:${flow.status}`}</p><MfaVerification flow={flow} needed={!verified} /></>;
  }
  const flush = () => act(async () => { for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0); });
  const returnFocus = () => act(() => { window.dispatchEvent(new Event('focus')); });
  const failed = () => screen.queryByText(/Verification was not completed/);

  beforeEach(async () => {
    server = { user: userA, session: sessionA, verified: false };
    holdMe = false;
    holdStatus = false;
    holdContext = false;
    releaseContext = [];
    cookiePending = false;
    contextCalls = 0;
    releaseMe = [];
    releaseStatus = undefined;
    statusHeaders = [];
    meHeaders = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const expected = new Headers(init?.headers).get('X-Expected-Session');
      if (url === '/auth/session-context') {
        contextCalls++;
        const response = cookiePending ? json({}, 401) : json({ accountId: server.user, expectedSession: server.session });
        return holdContext ? new Promise<Response>(resolve => { releaseContext.push(() => resolve(response)); }) : response;
      }
      if (url === '/api/accounts/me') {
        meHeaders.push(expected);
        const respond = () => expected === server.session
          ? json({ userId: server.user, name: 'Ada', email: 'ada@example.test', emailVerified: true, status: 'active',
            permissions: server.verified ? ['mfa:verified'] : [] })
          : json({ code: 'session_context_mismatch' }, 409);
        return holdMe ? new Promise<Response>(resolve => { releaseMe.push(() => resolve(respond())); }) : respond();
      }
      if (url === '/auth/mfa/popup') return json({ authorizationUrl: 'https://identity.example.test/authorize' });
      statusHeaders.push(expected);
      if (expected !== server.session) return json({ code: 'session_context_mismatch' }, 409);
      if (!holdStatus) return json({ status: 'pending' });
      return new Promise<Response>(resolve => {
        releaseStatus = status => {
          // The server commits the same-account replacement before its response reaches the page.
          if (status === 'completed') Object.assign(server, { session: sessionB, verified: true });
          resolve(json({ status }));
        };
      });
    });
    uninstall = installSessionBinding();
    render(<AccountBoundary>{account =>
      <BoundVerification userId={account.userId} verified={account.permissions.includes('mfa:verified')} />}
    </AccountBoundary>);
    await flush();
    expect(screen.getByText(`content:${userA}:idle`)).toBeTruthy();
  });
  afterEach(() => {
    cleanup();
    uninstall();
  });

  it.each(['same-account', 'cancel', 'wrong-account', 'sign-out', 'timeout'] as const)(
    'rechecks a bootstrap 401 after the committed status cookie arrives: %s', async outcome => {
      holdStatus = true;
      await start();
      // Rotation has committed, but the status response carrying Set-Cookie is still in flight.
      Object.assign(server, { session: sessionB, verified: true });
      cookiePending = true;
      returnFocus();
      await flush();
      expect(contextCalls).toBe(2);
      expect(screen.queryByText(/Checking your account/)).toBeNull();
      expect(screen.getByText(`content:${userA}:pending`)).toBeTruthy();
      if (outcome === 'cancel')
        fireEvent.click(screen.getByRole('button', { name: 'Cancel verification', hidden: true }));
      if (outcome === 'sign-out') {
        // AccountBoundary's sign-out fence is exercised separately from popup cancellation.
        pauseBoundSessionForSignOut();
      }
      cookiePending = false;
      if (outcome === 'timeout') holdMe = true;
      await act(async () => {
        releaseStatus!('completed');
        if (outcome === 'wrong-account') Object.assign(server, { user: userB, session: sessionC, verified: false });
      });
      await flush();
      if (outcome === 'timeout') {
        await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
        holdMe = false;
        releaseMe.splice(0).forEach(release => release());
        await flush();
      }
      expect(statusHeaders).toEqual([sessionA]);
      if (outcome === 'same-account') {
        expect(screen.getByText(`content:${userA}:verified`)).toBeTruthy();
        expect(meHeaders.at(-1)).toBe(sessionB);
        expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
        expect(contextCalls).toBe(4);
      } else {
        expect(screen.queryByText(`content:${userA}:verified`)).toBeNull();
        if (outcome === 'wrong-account')
          expect(screen.getByText(`content:${userB}:idle`)).toBeTruthy();
        if (outcome === 'cancel' || outcome === 'sign-out') expect(contextCalls).toBe(2);
        if (outcome === 'timeout') expect(contextCalls).toBe(3);
      }
    }
  );

  it.each(['continue', 'cancel', 'signed-out'] as const)(
    'bounds the committed recheck when the earlier bootstrap 401 arrives last: %s', async outcome => {
      holdStatus = true;
      await start();
      Object.assign(server, { session: sessionB, verified: true });
      cookiePending = true;
      holdContext = true;
      returnFocus();
      await flush();
      expect(contextCalls).toBe(2);
      cookiePending = outcome === 'signed-out';
      await act(async () => releaseStatus!('completed'));
      await flush();
      expect(contextCalls).toBe(2);
      if (outcome === 'cancel')
        fireEvent.click(screen.getByRole('button', { name: 'Cancel verification', hidden: true }));
      holdContext = false;
      releaseContext.splice(0).forEach(release => release());
      await flush();
      if (outcome === 'continue') {
        expect(screen.getByText(`content:${userA}:verified`)).toBeTruthy();
        expect(contextCalls).toBe(4);
      } else {
        if (outcome === 'signed-out')
          await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
        expect(screen.getByText(`content:${userA}:${outcome === 'cancel' ? 'cancelled' : 'failed'}`)).toBeTruthy();
        expect(contextCalls).toBe(outcome === 'cancel' ? 2 : 3);
      }
      expect(statusHeaders).toEqual([sessionA]);
    }
  );

  it.each(['before', 'after'] as const)(
    'accepts a committed completion released %s the focus refresh rebinds the same account', async order => {
      holdStatus = true;
      await start();
      expect(statusHeaders).toEqual([sessionA]);
      holdMe = true;
      returnFocus();
      await flush();
      if (order === 'after') {
        releaseMe.splice(0).forEach(release => release());
        await flush();
      }
      holdMe = false;
      await act(async () => releaseStatus!('completed'));
      releaseMe.splice(0).forEach(release => release());
      await flush();
      expect(failed()).toBeNull();
      expect(statusHeaders).toEqual([sessionA]);
      expect(meHeaders.at(-1)).toBe(sessionB);
      expect(screen.getByText(`content:${userA}:verified`)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
      expect(screen.queryByRole('status')).toBeNull();
    }
  );

  it('defers a scheduled poll during the focus refresh instead of failing it', async () => {
    await start();
    expect(statusHeaders).toEqual([sessionA]);
    holdMe = true;
    returnFocus();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(statusHeaders).toEqual([sessionA]);
    holdMe = false;
    releaseMe.splice(0).forEach(release => release());
    await flush();
    expect(statusHeaders).toEqual([sessionA, sessionA]);
    expect(failed()).toBeNull();
    expect(screen.getByText(`content:${userA}:pending`)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel verification' })).toBeTruthy();
  });

  it.each(['cancel', 'timeout'] as const)('preserves %s while a committed result waits for rebinding', async action => {
    const required = vi.fn();
    holdStatus = true;
    await start();
    holdMe = true;
    returnFocus();
    await flush();
    await act(async () => releaseStatus!('completed'));
    window.addEventListener('devices:authentication-required', required);
    if (action === 'cancel')
      fireEvent.click(screen.getByRole('button', { name: 'Cancel verification', hidden: true }));
    else
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(screen.getByText(action === 'cancel' ? /Verification cancelled/ : /Verification was not completed/)).toBeTruthy();
    holdMe = false;
    releaseMe.splice(0).forEach(release => release());
    await flush();
    window.removeEventListener('devices:authentication-required', required);
    expect(screen.queryByText(/Checking your account/)).toBeNull();
    // A cancelled attempt is not reported as complete, but the next account check reflects the server's committed state.
    expect(screen.queryByText(action === 'cancel' ? /Verification cancelled/ : /Verification was not completed/) === null)
      .toBe(action === 'cancel');
    expect(screen.getByText(`content:${userA}:${action === 'cancel' ? 'cancelled' : 'failed'}`)).toBeTruthy();
    expect(statusHeaders).toEqual([sessionA]);
    expect(required.mock.calls.length).toBe(action === 'cancel' ? 1 : 0);
  });

  it('rejects a completed result when the focus refresh binds a different account', async () => {
    holdStatus = true;
    await start();
    holdMe = true;
    returnFocus();
    await flush();
    await act(async () => releaseStatus!('completed'));
    Object.assign(server, { user: userB, session: sessionC, verified: false });
    holdMe = false;
    releaseMe.splice(0).forEach(release => release());
    await flush();
    expect(screen.getByText(`content:${userB}:idle`)).toBeTruthy();
    expect(screen.queryByText(/Checking your account/)).toBeNull();
    expect(screen.getByText(/Verify in the secure sign-in window/)).toBeTruthy();
    expect(statusHeaders).toEqual([sessionA]);
  });
});