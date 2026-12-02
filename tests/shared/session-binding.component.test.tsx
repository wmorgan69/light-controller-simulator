import { afterEach, expect, it, vi } from 'vitest';
import {
  installSessionBinding, pauseBoundSessionForSignOut, readBoundAccount, revalidateBoundSession, suspendBoundSession
} from '../../src/shared/frontend/session-binding';

const id = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const expected = 'A'.repeat(43);

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('binds requests and logout to the verified session and suspends on a mismatch without replay', async () => {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url === '/auth/session-context') return json({ accountId: id, expectedSession: expected });
    if (url === '/api/accounts/me') {
      expect(new Headers(init?.headers).get('X-Expected-Session')).toBe(expected);
      return json({ userId: id });
    }
    expect(new Headers(init?.headers).get('X-Expected-Session')).toBe(expected);
    return url === '/auth/logout' ? json({ code: 'session_context_mismatch' }, 409) : json({});
  });
  vi.stubGlobal('fetch', fetcher);
  const uninstall = installSessionBinding();
  const required = vi.fn();
  window.addEventListener('devices:authentication-required', required);
  await expect(fetch('/api/test')).rejects.toThrow('being verified');
  await readBoundAccount(new AbortController().signal, () => true);
  expect((await fetch('/api/test')).status).toBe(200);
  expect((await fetch('/auth/logout', { method: 'POST' })).status).toBe(409);
  expect(required).toHaveBeenCalledOnce();
  await expect(fetch('/api/test')).rejects.toThrow('being verified');
  expect(fetcher.mock.calls.filter(([url]) => url === '/auth/logout')).toHaveLength(1);
  window.removeEventListener('devices:authentication-required', required);
  uninstall();
});

it('rejects a mismatched account and fences responses from an earlier verification', async () => {
  let release: ((response: Response) => void) | undefined;
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    if (input === '/auth/session-context') return json({ accountId: id, expectedSession: expected });
    if (input === '/api/accounts/me') return json({ userId: id });
    return new Promise<Response>(resolve => { release = resolve; });
  });
  vi.stubGlobal('fetch', fetcher);
  const uninstall = installSessionBinding();
  await expect(readBoundAccount(new AbortController().signal, () => false)).rejects.toThrow('did not match');
  await expect(fetch('/api/test')).rejects.toThrow('being verified');
  await readBoundAccount(new AbortController().signal, () => true);
  const pending = fetch('/api/test');
  pauseBoundSessionForSignOut();
  await expect(fetch('/api/new-request')).rejects.toThrow('being verified');
  if (!release) throw new Error('Expected request to be in flight');
  release(json({}));
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  suspendBoundSession();
  uninstall();
});

it('rechecks identity when the cookie changes during account bootstrap', async () => {
  const fetcher = vi.fn(async (input: RequestInfo | URL) =>
    input === '/auth/session-context'
      ? json({ accountId: id, expectedSession: expected })
      : json({ code: 'session_context_mismatch' }, 409));
  vi.stubGlobal('fetch', fetcher);
  const uninstall = installSessionBinding();
  const required = vi.fn();
  window.addEventListener('devices:authentication-required', required);
  expect((await readBoundAccount(new AbortController().signal, () => true)).status).toBe(409);
  expect(required).toHaveBeenCalledOnce();
  await expect(fetch('/AUTH/LOGOUT/', { method: 'POST' })).rejects.toThrow('being verified');
  window.removeEventListener('devices:authentication-required', required);
  uninstall();
});

it.each(['/auth/mfa/popup', '/auth/mfa/popup/status'])('binds %s and retains mismatch handling without replay', async path => {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (input === '/auth/session-context') return json({ accountId: id, expectedSession: expected });
    if (input === '/api/accounts/me') return json({ userId: id });
    expect(new Headers(init?.headers).get('X-Expected-Session')).toBe(expected);
    expect(new Headers(init?.headers).get('X-CSRF')).toBe('1');
    return json({ code: 'session_context_mismatch' }, 409);
  });
  vi.stubGlobal('fetch', fetcher);
  const uninstall = installSessionBinding();
  const required = vi.fn();
  window.addEventListener('devices:authentication-required', required);
  try {
    await expect(fetch(path, { method: 'POST' })).rejects.toThrow('being verified');
    await readBoundAccount(new AbortController().signal, () => true);
    expect((await fetch(path, { method: 'POST', headers: { 'X-CSRF': '1' } })).status).toBe(409);
    expect(required).toHaveBeenCalledOnce();
    await expect(fetch(path, { method: 'POST' })).rejects.toThrow('being verified');
    expect(fetcher.mock.calls.filter(([url]) => url === path)).toHaveLength(1);
  } finally {
    window.removeEventListener('devices:authentication-required', required);
    uninstall();
  }
});

it('fences popup status across a routine revalidation only for sign-out, account change, or abort', async () => {
  let accountId = id;
  const releases: Array<() => void> = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    if (input === '/auth/session-context') return json({ accountId, expectedSession: expected });
    if (input === '/api/accounts/me') return json({ userId: accountId });
    return new Promise<Response>(resolve => { releases.push(() => resolve(json({ status: 'completed' }))); });
  });
  vi.stubGlobal('fetch', fetcher);
  const uninstall = installSessionBinding();
  const status = (signal?: AbortSignal) => fetch('/auth/mfa/popup/status', { method: 'POST', signal });
  const settle = () => new Promise(resolve => setTimeout(resolve));
  try {
    await readBoundAccount(new AbortController().signal, () => true);
    const sameAccount = status();
    await settle();
    revalidateBoundSession();
    releases.splice(0).forEach(release => release());
    await expect(fetch('/api/test')).rejects.toThrow('being verified');
    await readBoundAccount(new AbortController().signal, () => true);
    // A same-account response is withheld until rebinding but not replayed.
    expect((await sameAccount).status).toBe(200);

    const signedOut = status();
    await settle();
    revalidateBoundSession();
    releases.splice(0).forEach(release => release());
    pauseBoundSessionForSignOut();
    await expect(signedOut).rejects.toMatchObject({ name: 'AbortError' });
    await readBoundAccount(new AbortController().signal, () => true);

    const otherAccount = status();
    await settle();
    revalidateBoundSession();
    releases.splice(0).forEach(release => release());
    const controller = new AbortController();
    const deferred = status(controller.signal);
    controller.abort();
    await expect(deferred).rejects.toMatchObject({ name: 'AbortError' });
    accountId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
    await readBoundAccount(new AbortController().signal, () => true);
    await expect(otherAccount).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher.mock.calls.filter(([url]) => url === '/auth/mfa/popup/status')).toHaveLength(3);
  } finally {
    uninstall();
  }
});