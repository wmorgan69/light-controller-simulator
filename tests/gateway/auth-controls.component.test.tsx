import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, waitFor } from '@testing-library/react';

interface FetchResponseFixture {
  ok: boolean;
  json: () => Promise<{ authenticated: boolean }>;
}

type AuthControlsFetch = (url: string, options?: RequestInit) => Promise<FetchResponseFixture>;

function requiredElement(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`Expected ${selector} to exist`);
  return element;
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

it('rechecks the chooser on focus and visible tab return after cross-tab sign-in and sign-out', async () => {
  document.body.innerHTML = '<a id="sign-in"></a><button id="sign-out" hidden></button><span id="signout-error" hidden></span>';
  let resolveInitial!: (response: FetchResponseFixture) => void;
  const initial = new Promise<FetchResponseFixture>(resolve => { resolveInitial = resolve; });
  let authenticated = false;
  const fetcher = vi.fn<AuthControlsFetch>(() => initial);
  fetcher.mockImplementation(async () => fetcher.mock.calls.length === 1
    ? initial
    : { ok: true, json: async () => ({ authenticated }) });
  vi.stubGlobal('fetch', fetcher);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  await import('../../src/gateway/wwwroot/auth-controls.js');
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  authenticated = true;
  fireEvent.focus(window);
  fireEvent(document, new Event('visibilitychange'));
  expect(fetcher).toHaveBeenCalledTimes(1);
  resolveInitial({ ok: true, json: async () => ({ authenticated: false }) });
  await waitFor(() => expect(requiredElement('#sign-out').hidden).toBe(false));
  expect(requiredElement('#sign-in').hidden).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(fetcher).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(false);
  authenticated = false;
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(requiredElement('#sign-in').hidden).toBe(false));
  expect(requiredElement('#sign-out').hidden).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(3);

  vi.useFakeTimers();
  let signal!: AbortSignal;
  fetcher.mockImplementationOnce((_url, options) => {
    if (!options?.signal) throw new Error('Expected request signal');
    signal = options.signal;
    return new Promise<FetchResponseFixture>(() => {});
  });
  authenticated = true;
  fireEvent.focus(window);
  fireEvent(document, new Event('visibilitychange'));
  expect(fetcher).toHaveBeenCalledTimes(4);
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(signal.aborted).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(requiredElement('#sign-out').hidden).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(fetcher).toHaveBeenCalledTimes(5);
});
