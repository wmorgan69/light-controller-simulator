import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Stack } from '@mui/material';
import {
  currentReturnPath, endProviderSession, authenticationRequiredEvent, authenticationRestoredEvent, readSessionState, signInHref
} from './auth-session.js';
import { t } from './localization.en.js';

export default function AccountActions(): React.JSX.Element {
  const [authenticated, setAuthenticated] = useState(false);
  const [authenticationRequired, setAuthenticationRequired] = useState(false);
  const [signOutFailure, setSignOutFailure] = useState<'local' | 'unknown' | null>(null);
  const sessionRequest = useRef({
    version: 0, running: null as Promise<boolean | null> | null, rerun: false, active: false,
    authenticated: false, needsAuthentication: false, successObserved: false, checkAfterSuccess: false,
    retryTimer: null as ReturnType<typeof setTimeout> | null, retryDelay: 1000, retry: null as (() => void) | null
  });

  const refreshSession = useCallback((invalidate = false, afterSuccess = false): Promise<boolean | null> => {
    const state = sessionRequest.current;
    if (state.retryTimer !== null) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    if (invalidate) {
      state.version++;
      if (state.running) state.rerun = true;
    }
    if (state.running) return state.running;
    const task = (async () => {
      let result: boolean | null = null;
      state.checkAfterSuccess = afterSuccess;
      do {
        state.rerun = false;
        state.successObserved = false;
        const version = state.version;
        result = await readSessionState();
        if (version === state.version && state.active && result !== null) {
          state.authenticated = result;
          if (result) {
            state.needsAuthentication = false;
            state.retryDelay = 1000;
          }
          setAuthenticated(result);
          if (result) setAuthenticationRequired(false);
        } else {
          result = null;
        }
        const afterObservedSuccess = state.successObserved;
        if (result !== true && afterObservedSuccess) {
          if (!state.checkAfterSuccess) {
            state.rerun = true;
          } else if (!state.rerun && state.active) {
            const delay = state.retryDelay;
            state.retryDelay = Math.min(delay * 2, 30000);
            state.retryTimer = setTimeout(() => {
              state.retryTimer = null;
              if (state.active) state.retry?.();
            }, delay);
          }
        }
        state.checkAfterSuccess = afterObservedSuccess;
      } while (state.active && state.rerun);
      return result;
    })();
    state.running = task;
    void task.finally(() => { state.running = null; });
    return task;
  }, []);

  useEffect(() => {
    const state = sessionRequest.current;
    state.active = true;
    state.retry = () => { void refreshSession(false, true); };
    const handleAuthenticationRequired = () => {
      const firstFailure = !state.needsAuthentication;
      state.needsAuthentication = true;
      setAuthenticationRequired(true);
      if (firstFailure) void refreshSession(true);
      else if (!state.running && state.retryTimer === null) void refreshSession();
    };
    const handleAuthenticationRestored = () => {
      if (!state.authenticated || state.needsAuthentication) {
        if (state.running) {
          state.successObserved = true;
        } else if (state.retryTimer === null) {
          void refreshSession(false, true);
        }
      }
    };
    const handleVisibility = () => {
      if (!document.hidden) void refreshSession(true);
    };
    void refreshSession(true);
    window.addEventListener(authenticationRequiredEvent, handleAuthenticationRequired);
    window.addEventListener(authenticationRestoredEvent, handleAuthenticationRestored);
    const handleFocus = () => { void refreshSession(true); };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener(authenticationRequiredEvent, handleAuthenticationRequired);
      window.removeEventListener(authenticationRestoredEvent, handleAuthenticationRestored);
      state.active = false;
      state.version++;
      state.rerun = false;
      state.retry = null;
      if (state.retryTimer !== null) {
        clearTimeout(state.retryTimer);
        state.retryTimer = null;
      }
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [refreshSession]);

  const signOut = async (): Promise<void> => {
    setSignOutFailure(null);
    try {
      await endProviderSession(
        fetch,
        url => window.location.assign(url),
        window.location.origin);
    } catch {
      const authenticated = await refreshSession(true);
      setSignOutFailure(authenticated === false ? 'local' : 'unknown');
    }
  };

  const login = signInHref(currentReturnPath());
  return <Stack className="account-actions" direction="row" spacing={1} sx={{ alignItems: 'center' }}>
    {authenticationRequired && <Alert severity="warning" className="authentication-required">
      {t('authenticationRequired')}
    </Alert>}
    {authenticated
      ? <Button color="inherit" size="small" onClick={() => void signOut()}>{t('signOut')}</Button>
      : <Button component="a" href={login} color="inherit" size="small">{t('signIn')}</Button>}
    {signOutFailure && <span role="alert">{t(signOutFailure === 'local' ? 'signOutRemoteFailed' : 'signOutFailed')}</span>}
  </Stack>;
}
