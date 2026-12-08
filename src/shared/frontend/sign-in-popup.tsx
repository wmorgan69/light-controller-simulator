import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEventHandler } from 'react';
import { text } from './localization.en.js';

export type SignInPopupStatus = 'idle' | 'pending' | 'refreshing' | 'blocked' | 'closed' | 'failed' | 'timeout' | 'cancelled';

interface SignInAttempt {
  popup: Window;
  controller: AbortController | undefined;
  timer: number | undefined;
  requestTimeout: number | undefined;
  deadline: number;
  active: boolean;
}

export function useSignInPopup(onAuthenticated: () => void) {
  const [status, setStatus] = useState<SignInPopupStatus>('idle');
  const attempt = useRef<SignInAttempt | null>(null);
  const origin = useRef<HTMLElement | null>(null);
  const authenticated = useRef(onAuthenticated);
  authenticated.current = onAuthenticated;

  const stop = useCallback((closePopup: boolean) => {
    const current = attempt.current;
    attempt.current = null;
    if (!current) return;
    current.active = false;
    current.controller?.abort();
    window.clearTimeout(current.timer);
    window.clearTimeout(current.requestTimeout);
    if (closePopup && !current.popup.closed) current.popup.close();
  }, []);

  useEffect(() => () => stop(true), [stop]);

  const start = useCallback((href: string) => {
    if (attempt.current) return;
    origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let popup: Window | null;
    try {
      popup = window.open('about:blank', '_blank', 'popup,width=520,height=720');
    } catch {
      popup = null;
    }
    if (!popup) {
      setStatus('blocked');
      return;
    }

    try {
      popup.opener = null;
      if (popup.opener !== null) throw new Error('The sign-in window could not be isolated.');
      const url = new URL(href, window.location.origin);
      if (url.origin !== window.location.origin || url.pathname !== '/auth/login')
        throw new Error('Invalid sign-in destination.');
      url.searchParams.set('popup', '1');
      popup.location.replace(url.href);
    } catch {
      popup.close();
      setStatus('failed');
      return;
    }

    const current: SignInAttempt = {
      popup, controller: undefined, timer: undefined, requestTimeout: undefined,
      deadline: Date.now() + 300000, active: true
    };
    attempt.current = current;
    setStatus('pending');

    const finish = (next: SignInPopupStatus): void => {
      if (attempt.current !== current) return;
      stop(true);
      setStatus(next);
      if (next === 'refreshing') authenticated.current();
      else origin.current?.focus();
    };

    const poll = async (finalCheck = false): Promise<void> => {
      if (attempt.current !== current || !current.active) return;
      if (Date.now() >= current.deadline) {
        finish('timeout');
        return;
      }

      const controller = new AbortController();
      current.controller = controller;
      current.requestTimeout = window.setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch('/auth/session', {
          cache: 'no-store', credentials: 'same-origin', signal: controller.signal
        });
        if (!response.ok) throw new Error('Could not check the sign-in session.');
        const value: unknown = await response.json();
        if (!value || typeof value !== 'object' || !('authenticated' in value) ||
            typeof value.authenticated !== 'boolean')
          throw new Error('Invalid sign-in session response.');
        if (value.authenticated) {
          finish('refreshing');
          return;
        }
      } catch {
        if (attempt.current === current && current.active) {
          finish('failed');
          return;
        }
      } finally {
        window.clearTimeout(current.requestTimeout);
        current.requestTimeout = undefined;
        if (current.controller === controller) current.controller = undefined;
      }

      if (attempt.current !== current || !current.active) return;
      if (popup.closed) {
        if (finalCheck) finish('closed');
        else void poll(true);
        return;
      }
      current.timer = window.setTimeout(() => { void poll(); }, 500);
    };

    void poll();
  }, [stop]);

  const cancel = useCallback(() => {
    if (!attempt.current) return;
    stop(true);
    setStatus('cancelled');
    origin.current?.focus();
  }, [stop]);

  const focus = useCallback(() => attempt.current?.popup.focus(), []);
  const reset = useCallback(() => {
    stop(true);
    setStatus('idle');
  }, [stop]);
  const abandon = useCallback(() => {
    const hadAttempt = attempt.current !== null;
    stop(true);
    setStatus(hadAttempt ? 'failed' : 'idle');
  }, [stop]);

  return { status, start, cancel, focus, reset, abandon };
}

export function SignInPopupFeedback({
  status, onRetry, onCancel, onFocus, fallbackHref
}: {
  status: SignInPopupStatus;
  onRetry: () => void;
  onCancel: () => void;
  onFocus: () => void;
  fallbackHref: string;
}): React.JSX.Element | null {
  if (status === 'idle') return null;
  const pending = status === 'pending';
  const refreshing = status === 'refreshing';
  const message: Record<Exclude<SignInPopupStatus, 'idle'>, string> = {
    pending: text.signInPopupPending,
    refreshing: text.signInPopupRefreshing,
    blocked: text.signInPopupBlocked,
    closed: text.signInPopupClosed,
    failed: text.signInPopupFailed,
    timeout: text.signInPopupTimeout,
    cancelled: text.signInPopupCancelled
  };
  return <section className="account-sign-in-flow" role={pending || refreshing ? 'status' : 'alert'}>
    <p>{message[status]}</p>
    <div className="account-sign-in-actions">
      {pending ? <>
        <button type="button" onClick={onFocus}>{text.signInPopupReturn}</button>
        <button type="button" onClick={onCancel}>{text.signInPopupCancel}</button>
      </> : !refreshing && <>
        <button type="button" onClick={onRetry}>{text.signInPopupRetry}</button>
        <a className="shared-button" href={fallbackHref}>{text.signInPopupContinueHere}</a>
      </>}
    </div>
  </section>;
}

export function signInPopupClickHandler(start: (href: string) => void, href: string): MouseEventHandler<HTMLAnchorElement> {
  return event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    start(href);
  };
}
