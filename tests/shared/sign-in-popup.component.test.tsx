import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SignInPopupFeedback, signInPopupClickHandler, useSignInPopup } from '../../src/shared/frontend/sign-in-popup';
import { text } from '../../src/shared/frontend/localization.en';

function SignInFixture({ onAuthenticated = vi.fn() }: { onAuthenticated?: () => void }) {
  const flow = useSignInPopup(onAuthenticated);
  const href = '/auth/login?returnUrl=%2F%3FbuildingId%3Ddemo';
  return <>
    <a href={href} onClick={signInPopupClickHandler(flow.start, href)}>{text.signIn}</a>
    <SignInPopupFeedback status={flow.status} onRetry={() => flow.start(href)} onCancel={flow.cancel}
      onFocus={flow.focus} fallbackHref={href} />
  </>;
}

function createPopup() {
  let opener: Window | null = window;
  let closed = false;
  const popup = {
    location: { replace: vi.fn() },
    close: vi.fn(() => { closed = true; }),
    focus: vi.fn()
  };
  Object.defineProperties(popup, {
    opener: { get: () => opener, set: value => { opener = value; } },
    closed: { get: () => closed }
  });
  return popup as unknown as Window & { location: { replace: ReturnType<typeof vi.fn> } };
}

let popup: ReturnType<typeof createPopup>;
let authenticated: boolean;
let onAuthenticated: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  popup = createPopup();
  authenticated = false;
  onAuthenticated = vi.fn();
  vi.spyOn(window, 'open').mockReturnValue(popup);
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ authenticated })
  })));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('opens an isolated Auth0 login popup and refreshes the account after cookie-backed success', async () => {
  render(<SignInFixture onAuthenticated={onAuthenticated} />);
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));
  await act(async () => { await Promise.resolve(); });

  expect(window.open).toHaveBeenCalledWith('about:blank', '_blank', 'popup,width=520,height=720');
  expect(popup.opener).toBeNull();
  const destination = new URL(popup.location.replace.mock.calls[0]![0]);
  expect(destination.origin).toBe(window.location.origin);
  expect(destination.pathname).toBe('/auth/login');
  expect(destination.searchParams.get('popup')).toBe('1');
  expect(screen.getByRole('status').textContent).toContain(text.signInPopupPending);

  authenticated = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(onAuthenticated).toHaveBeenCalledOnce();
  expect(popup.close).toHaveBeenCalledOnce();
});

it('offers a full-page fallback when the popup is blocked', () => {
  vi.mocked(window.open).mockReturnValue(null);
  render(<SignInFixture onAuthenticated={onAuthenticated} />);
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));

  expect(screen.getByRole('alert').textContent).toContain(text.signInPopupBlocked);
  expect(screen.getByRole('link', { name: text.signInPopupContinueHere }).getAttribute('href'))
    .toBe('/auth/login?returnUrl=%2F%3FbuildingId%3Ddemo');
  expect(fetch).not.toHaveBeenCalled();
});

it('offers retry and full-page recovery if the popup is closed before sign-in completes', async () => {
  render(<SignInFixture onAuthenticated={onAuthenticated} />);
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));
  await act(async () => { await Promise.resolve(); });
  popup.close();

  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(screen.getByRole('alert').textContent).toContain(text.signInPopupClosed);
  expect(screen.getByRole('button', { name: text.signInPopupRetry })).toBeTruthy();
  expect(screen.getByRole('link', { name: text.signInPopupContinueHere })).toBeTruthy();
  expect(onAuthenticated).not.toHaveBeenCalled();
});

it('checks the session again when the popup closes before its first poll sees the new cookie', async () => {
  let resolveInitial!: (response: { ok: boolean; json: () => Promise<unknown> }) => void;
  const fetcher = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { resolveInitial = resolve; }))
    .mockResolvedValueOnce({ ok: true, json: async () => ({ authenticated: true }) });
  vi.stubGlobal('fetch', fetcher);
  render(<SignInFixture onAuthenticated={onAuthenticated} />);
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));
  await act(async () => { await Promise.resolve(); });
  popup.close();

  await act(async () => {
    resolveInitial({ ok: true, json: async () => ({ authenticated: false }) });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(onAuthenticated).toHaveBeenCalledOnce();
});

it('reports a failed session check and offers full-page recovery', async () => {
  vi.mocked(fetch).mockResolvedValue({ ok: false } as Response);
  render(<SignInFixture onAuthenticated={onAuthenticated} />);
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));
  await act(async () => { await Promise.resolve(); });

  expect(screen.getByRole('alert').textContent).toContain(text.signInPopupFailed);
  expect(screen.getByRole('link', { name: text.signInPopupContinueHere })).toBeTruthy();
  expect(onAuthenticated).not.toHaveBeenCalled();
});

it('rejects malformed session status instead of treating it as success', async () => {
  vi.mocked(fetch).mockResolvedValue({
    ok: true, json: async () => ({ authenticated: 'true' })
  } as Response);
  render(<SignInFixture onAuthenticated={onAuthenticated} />);
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));
  await act(async () => { await Promise.resolve(); });

  expect(screen.getByRole('alert').textContent).toContain(text.signInPopupFailed);
  expect(onAuthenticated).not.toHaveBeenCalled();
});

it('times out a popup that does not complete within the bounded sign-in window', async () => {
  render(<SignInFixture onAuthenticated={onAuthenticated} />);
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));
  await act(async () => { await Promise.resolve(); });
  vi.setSystemTime(Date.now() + 300000);

  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(screen.getByRole('alert').textContent).toContain(text.signInPopupTimeout);
  expect(popup.close).toHaveBeenCalledOnce();
  expect(onAuthenticated).not.toHaveBeenCalled();
});

it('cancels the popup and ignores late session success', async () => {
  let resolveSession!: (response: { ok: boolean; json: () => Promise<unknown> }) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { resolveSession = resolve; })));
  render(<SignInFixture onAuthenticated={onAuthenticated} />);
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));
  await act(async () => { await Promise.resolve(); });
  fireEvent.click(screen.getByRole('button', { name: text.signInPopupCancel }));

  expect(screen.getByRole('alert').textContent).toContain(text.signInPopupCancelled);
  expect(popup.close).toHaveBeenCalledOnce();
  resolveSession({ ok: true, json: async () => ({ authenticated: true }) });
  await act(async () => { await Promise.resolve(); });
  expect(onAuthenticated).not.toHaveBeenCalled();
});

it('closes the popup and aborts its session request when unmounted', async () => {
  let signal: AbortSignal | undefined;
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Promise(() => {});
  }));
  const { unmount } = render(<SignInFixture onAuthenticated={onAuthenticated} />);
  fireEvent.click(screen.getByRole('link', { name: text.signIn }));
  await act(async () => { await Promise.resolve(); });
  unmount();

  expect(popup.close).toHaveBeenCalledOnce();
  expect(signal?.aborted).toBe(true);
});
