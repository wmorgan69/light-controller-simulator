import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { boundedRequest } from './account.js';
import { text } from './localization.en.js';

type Status = 'idle' | 'pending' | 'refreshing' | 'verified' | 'blocked' | 'failed' | 'cancelled' | 'closed' | 'timeout';

export function useMfaPopup(scope: string, active: boolean) {
  const [status, setStatus] = useState<Status>('idle');
  const attempt = useRef<{ popup: Window; controller: AbortController; stop: () => void } | null>(null);
  const origin = useRef<HTMLElement | null>(null);
  const suspended = useRef(false);
  const accountActive = useRef(active);
  accountActive.current = active;
  const stop = useCallback(() => {
    const current = attempt.current;
    attempt.current = null;
    current?.controller.abort();
    current?.stop();
    current?.popup.close();
  }, []);
  const cancel = useCallback(() => {
    if (!attempt.current) return;
    stop();
    setStatus('cancelled');
    origin.current?.focus();
  }, [stop]);
  useLayoutEffect(() => {
    setStatus('idle');
    return stop;
  }, [scope, stop]);
  useEffect(() => {
    if (status !== 'refreshing') return;
    if (!active) suspended.current = true;
    else if (suspended.current) setStatus('verified');
  }, [active, status]);

  const start = () => {
    if (!active || attempt.current || status === 'refreshing') return;
    origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const popup = window.open('about:blank', '_blank', 'popup,width=520,height=720');
    if (!popup) { setStatus('blocked'); return; }
    // Apply noopener before any provider navigation while retaining local focus/close controls.
    try {
      popup.opener = null;
      if (popup.opener !== null) throw new Error('The verification window could not be isolated');
    } catch { popup.close(); setStatus('failed'); return; }
    const controller = new AbortController();
    const current = { popup, controller, stop: () => {} };
    attempt.current = current;
    setStatus('pending');
    const finish = (next: Status) => {
      if (attempt.current !== current) return;
      stop();
      if (next === 'refreshing') {
        suspended.current = !accountActive.current;
        // Commit suspension before a fast bootstrap can batch loading and ready together.
        flushSync(() => {
          setStatus(next);
          window.dispatchEvent(new Event('devices:authentication-required'));
        });
      } else {
        setStatus(next);
        origin.current?.focus();
      }
    };
    let requestId: string;
    try {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      requestId = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    } catch { finish('failed'); return; }
    let initializing = true;
    const closed = window.setInterval(() => {
      if (initializing && popup.closed) finish('closed');
    }, 500);
    let polling: number | undefined;
    const poll = async (finalCheck = false) => {
      if (attempt.current !== current) return;
      try {
        const status = await boundedRequest('/auth/mfa/popup/status', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
          headers: { 'X-CSRF': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId })
        }, async response => {
          if (!response.ok) throw new Error('Verification polling failed');
          const value: unknown = await response.json();
          if (!value || typeof value !== 'object' || !('status' in value) ||
              typeof value.status !== 'string' || !['pending', 'completed', 'failed'].includes(value.status))
            throw new Error('Invalid verification status');
          return value.status;
        });
        if (attempt.current !== current) return;
        if (status === 'completed') finish('refreshing');
        else if (status === 'failed') finish('failed');
        else if (finalCheck) finish('closed');
        // A pending response may have been produced before the popup completed and closed.
        else if (popup.closed) void poll(true);
        else polling = window.setTimeout(() => { void poll(); }, 500);
      } catch { finish('failed'); }
    };
    const timeout = window.setTimeout(() => finish('timeout'), 120000);
    current.stop = () => {
      window.clearTimeout(polling);
      window.clearInterval(closed);
      window.clearTimeout(timeout);
    };
    void boundedRequest('/auth/mfa/popup', {
      method: 'POST', credentials: 'same-origin', signal: controller.signal,
      headers: { 'X-CSRF': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId })
    }, async response => {
      if (!response.ok) throw new Error('Verification could not start');
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || !('authorizationUrl' in body) ||
          typeof body.authorizationUrl !== 'string') throw new Error('Invalid verification destination');
      const url = new URL(body.authorizationUrl);
      if (url.username || url.password || (url.protocol !== 'https:' &&
          !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
        throw new Error('Invalid verification destination');
      return url.href;
    }).then(url => {
      if (attempt.current === current) {
        initializing = false;
        window.clearInterval(closed);
        if (popup.closed) { finish('closed'); return; }
        popup.location.replace(url);
        void poll();
      }
    }).catch(() => finish('failed'));
  };
  return { status, start, cancel, focus: () => attempt.current?.popup.focus() };
}

export type MfaPopup = ReturnType<typeof useMfaPopup>;

export function MfaVerification({ flow, needed }: { flow: MfaPopup; needed: boolean }): React.JSX.Element | null {
  const verify = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (needed && !['idle', 'pending', 'refreshing'].includes(flow.status)) verify.current?.focus();
  }, [needed, flow.status]);
  if (!needed && flow.status !== 'pending' && flow.status !== 'refreshing') return null;
  const pending = flow.status === 'pending';
  const refreshing = flow.status === 'refreshing';
  const message = {
    idle: text.mfaPopupNeeded, pending: text.mfaPopupPending, refreshing: text.mfaPopupRefreshing,
    verified: text.mfaPopupMissingProof, blocked: text.mfaPopupBlocked, failed: text.mfaPopupFailed,
    cancelled: text.mfaPopupCancelled, closed: text.mfaPopupClosed, timeout: text.mfaPopupTimeout
  }[flow.status];
  return <div role={pending || refreshing ? 'status' : 'alert'}>
    <p>{message}</p>
    <div className="building-form-actions">
      {pending ? <>
        <button type="button" onClick={flow.focus}>{text.mfaPopupReturn}</button>
        <button type="button" onClick={flow.cancel}>{text.mfaPopupCancel}</button>
      </> : !refreshing && <button ref={verify} type="button" onClick={flow.start}>{text.mfaPopupVerify}</button>}
    </div>
  </div>;
}
