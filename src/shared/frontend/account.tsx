import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { ThemeProvider, createTheme, useTheme } from '@mui/material/styles';
import { Button, Menu, MenuItem } from '@mui/material';
import type { Theme } from '@mui/material/styles';
import { subscribeToBuildingSelectionChanges } from './building-selection.js';
import { text } from './localization.en.js';
import { isNavigationInstalled, navigationEvent } from './navigation.js';
import {
  committedSessionRecheck, pauseBoundSessionForSignOut, readBoundAccount, revalidateBoundSession, suspendBoundSession
} from './session-binding.js';
import './account.css';

export interface Account {
  userId: string;
  name: string;
  email: string;
  emailVerified: boolean;
  status: string;
  permissions: string[];
}

type AccountState =
  | { kind: 'loading' | 'signed-out' | 'forbidden' | 'error' }
  | { kind: 'ready'; account: Account };

interface ProtectedContext {
  active: boolean;
  container: () => HTMLElement | null;
  focusFallback?: (scope: HTMLElement, target: HTMLElement) => boolean;
}

const protectedContext = createContext<ProtectedContext | null>(null);

export function useAccountActive(): boolean {
  return useContext(protectedContext)?.active ?? true;
}

export function useProtectedFocusFallback(): ProtectedContext['focusFallback'] {
  return useContext(protectedContext)?.focusFallback;
}

function protectedTheme(theme: Theme, context: ProtectedContext): Theme {
  return createTheme(theme, {
    components: {
      MuiModal: { defaultProps: {
        container: context.container, disableEnforceFocus: !context.active,
        disableAutoFocus: !context.active, disableRestoreFocus: !context.active
      } },
      MuiPopover: { defaultProps: { container: context.container } },
      MuiPopper: { defaultProps: { container: context.container } }
    }
  });
}

export function useAccountTheme(theme: Theme): Theme {
  const context = useContext(protectedContext);
  return useMemo(() => context ? protectedTheme(theme, context) : theme, [theme, context]);
}

export function ProtectedContent({ active, children, rootRef, focusFallback }: {
  active: boolean; children: ReactNode; rootRef: RefObject<HTMLDivElement | null>;
  focusFallback?: ProtectedContext['focusFallback'];
}): React.JSX.Element {
  const outerTheme = useTheme();
  const inheritedFallback = useContext(protectedContext)?.focusFallback;
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const setContainer = useCallback((element: HTMLDivElement | null) => {
    rootRef.current = element;
    setRoot(element);
  }, [rootRef]);
  const container = useCallback(() => root, [root]);
  const context = useMemo(() => ({ active, container, focusFallback: focusFallback ?? inheritedFallback }),
    [active, container, focusFallback, inheritedFallback]);
  const theme = useMemo(() => protectedTheme(outerTheme, context), [outerTheme, context]);
  return <div ref={setContainer} className="protected-content" data-protected-content
    hidden={!active} inert={!active} aria-hidden={!active}>
    {root && <protectedContext.Provider value={context}><ThemeProvider theme={theme}>
      {children}
    </ThemeProvider></protectedContext.Provider>}
  </div>;
}

function isAccount(value: unknown): value is Account {
  if (!value || typeof value !== 'object') return false;
  const account = value as Record<string, unknown>;
  return typeof account.userId === 'string' && typeof account.name === 'string' &&
    typeof account.email === 'string' && typeof account.emailVerified === 'boolean' &&
    account.status === 'active' && Array.isArray(account.permissions) &&
    account.permissions.every(permission => typeof permission === 'string');
}

export async function readAccount(signal: AbortSignal): Promise<AccountState> {
  try {
    const response = await readBoundAccount(signal, isAccount);
    if (response.status === 401) return { kind: 'signed-out' };
    if (response.status === 403) return { kind: 'forbidden' };
    if (!response.ok) return { kind: 'error' };
    const account: unknown = await response.json();
    return isAccount(account) ? { kind: 'ready', account } : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

export function loginHref(path: string, stepUp = false): string {
  const local = path.startsWith('/') && !path.startsWith('//') && !path.includes('\\') &&
    !/[\u0000-\u001f\u007f]/.test(path) ? path : '/';
  return `/auth/login?returnUrl=${encodeURIComponent(local)}${stepUp ? '&stepUp=mfa' : ''}`;
}

export async function boundedRequest<T>(
  url: string, init: RequestInit, read: (response: Response) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let abort = (): void => {};
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => {
      controller.abort();
      reject(new DOMException('Request aborted', 'AbortError'));
    };
    if (init.signal?.aborted) abort();
    else init.signal?.addEventListener('abort', abort, { once: true });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetch(url, { ...init, signal: controller.signal }).then(read),
      cancelled,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('Request timed out')); }, 10000);
      })
    ]);
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', abort);
  }
}

export async function boundedFetch(url: string, init: RequestInit): Promise<Response> {
  return boundedRequest(url, init, async response => response);
}

export async function signOut(): Promise<string> {
  const { response, value } = await boundedRequest('/auth/logout?returnUrl=%2F', {
    method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF': '1' }
  }, async response => ({ response, value: response.ok ? await response.json() as unknown : null }));
  if (!response.ok) throw new Error('Sign-out failed');
  if (!value || typeof value !== 'object' || !('logoutUrl' in value) ||
      typeof value.logoutUrl !== 'string') throw new Error('Invalid sign-out response');
  const url = new URL(value.logoutUrl, window.location.origin);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1')))
    throw new Error('Invalid sign-out destination');
  return url.toString();
}

function buildingsHref(): string {
  const search = new URLSearchParams(window.location.search);
  const buildingId = search.get('buildingId');
  if (buildingId !== null) return `/?${new URLSearchParams({ buildingId })}`;
  return search.get('buildingSelection') === 'none' ? '/?buildingSelection=none' : '/';
}

export function AccountBoundary({ permission, publicContent, signedOutContent, children }: {
  permission?: string;
  publicContent?: ReactNode;
  signedOutContent?: (signInHref: string) => ReactNode;
  children: (account: Account) => ReactNode;
}): React.JSX.Element {
  const [state, setState] = useState<AccountState>({ kind: 'loading' });
  const [failure, setFailure] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [retainedAccount, setRetainedAccount] = useState<Account | null>(null);
  const [homeHref, setHomeHref] = useState(buildingsHref);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const version = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const queued = useRef(false);
  const committedRecheck = useRef<{ signal?: AbortSignal | null } | null>(null);
  const signOutPending = useRef(false);
  const protectedRoot = useRef<HTMLDivElement | null>(null);
  const homeLink = useRef<HTMLAnchorElement | null>(null);
  const suspendedFocus = useRef<{ element: HTMLElement; userId: string | null } | null>(null);
  const pendingFallback = useRef<{ previous: NonNullable<typeof suspendedFocus.current>; scope: HTMLElement } | null>(null);
  const visibleUser = useRef<string | null>(null);

  const focusFallback = useCallback((scope: HTMLElement, target: HTMLElement) => {
    const previous = suspendedFocus.current;
    if (!previous || document.activeElement !== homeLink.current || !target.isConnected) {
      pendingFallback.current = null;
      return true;
    }
    if (!scope.contains(previous.element) &&
        (pendingFallback.current?.previous !== previous || pendingFallback.current.scope !== scope)) return true;
    pendingFallback.current = { previous, scope };
    if (target.closest('[hidden], [inert]')) return false;
    suspendedFocus.current = null;
    pendingFallback.current = null;
    target.focus();
    return true;
  }, []);

  useEffect(() => subscribeToBuildingSelectionChanges(() => setHomeHref(buildingsHref())), []);

  useEffect(() => {
    const abandon = (event: FocusEvent): void => {
      if (suspendedFocus.current && event.target !== homeLink.current) {
        suspendedFocus.current = null;
        pendingFallback.current = null;
      }
    };
    document.addEventListener('focusin', abandon);
    return () => document.removeEventListener('focusin', abandon);
  }, []);

  const suspend = useCallback(() => {
    const root = protectedRoot.current;
    if (!root || root.hidden) return;
    const containedFocus = root.contains(document.activeElement);
    if (containedFocus && document.activeElement instanceof HTMLElement)
      suspendedFocus.current = { element: document.activeElement, userId: visibleUser.current };
    root.inert = true;
    root.hidden = true;
    if (containedFocus) homeLink.current?.focus();
  }, []);

  const refresh = useCallback(() => {
    if (signOutPending.current) return;
    if (controller.current && !controller.current.signal.aborted) {
      queued.current = true;
      return;
    }
    const current = ++version.current;
    committedRecheck.current = null;
    revalidateBoundSession();
    const next = new AbortController();
    controller.current = next;
    suspend();
    setState({ kind: 'loading' });
    const timeout = window.setTimeout(() => {
      next.abort();
      if (current === version.current) {
        controller.current = null;
        committedRecheck.current = null;
        if (queued.current) { queued.current = false; refresh(); }
        else setState({ kind: 'error' });
      }
    }, 10000);
    next.signal.addEventListener('abort', () => window.clearTimeout(timeout), { once: true });
    void readAccount(next.signal).then(result => {
      window.clearTimeout(timeout);
      if (current === version.current && !next.signal.aborted) {
        controller.current = null;
        const recheck = committedRecheck.current;
        committedRecheck.current = null;
        if (queued.current || (result.kind === 'signed-out' && recheck && !recheck.signal?.aborted)) {
          queued.current = false;
          refresh();
        } else {
          setState(result);
          if (result.kind === 'ready') setFailure(null);
        }
      }
    });
  }, [suspend]);

  useEffect(() => {
    const requestVersion = version;
    const requestController = controller;
    refresh();
    const onVisible = () => { if (!document.hidden) refresh(); };
    const onFocus = () => refresh();
    const onRequired = () => {
      if (signOutPending.current) queued.current = true;
      else refresh();
    };
    const onCommittedRecheck = (event: Event) => {
      const signal = (event as CustomEvent<AbortSignal | null | undefined>).detail;
      if (signOutPending.current || signal?.aborted) return;
      // A successful in-flight bootstrap already rebinds; retry only if it observed the pre-cookie 401.
      if (controller.current && !controller.current.signal.aborted)
        committedRecheck.current = { signal };
      else refresh();
    };
    let path = window.location.pathname;
    const onNavigation = () => {
      if (path !== window.location.pathname) {
        path = window.location.pathname;
        refresh();
      }
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('devices:authentication-required', onRequired);
    window.addEventListener(committedSessionRecheck, onCommittedRecheck);
    window.addEventListener(navigationEvent, onNavigation);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      requestVersion.current++;
      queued.current = false;
      committedRecheck.current = null;
      requestController.current?.abort();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('devices:authentication-required', onRequired);
      window.removeEventListener(committedSessionRecheck, onCommittedRecheck);
      window.removeEventListener(navigationEvent, onNavigation);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  useEffect(() => {
    if (state.kind !== 'ready') return;
    if (!permission || state.account.permissions.includes(permission))
      setRetainedAccount(state.account);
    else
      setRetainedAccount(previous =>
        previous?.userId === state.account.userId ? previous : null);
  }, [state, permission]);

  const doSignOut = async () => {
    if (signOutPending.current) return;
    const popup = window.open('about:blank', '_blank');
    if (!popup) {
      setFailure(text.signOutPopupBlocked);
      return;
    }
    popup.opener = null;
    signOutPending.current = true;
    version.current++;
    queued.current = false;
    controller.current?.abort();
    suspend();
    pauseBoundSessionForSignOut();
    setSigningOut(true);
    setFailure(null);
    try {
      const url = await signOut();
      suspendBoundSession();
      popup.location.replace(url);
      setState({ kind: 'signed-out' });
      setFailure(text.signOutOtherTab);
    } catch {
      popup.close();
      try {
        const session = await boundedRequest('/auth/session', {
          cache: 'no-store', credentials: 'same-origin'
        }, async response => response.ok ? await response.json() as unknown : null);
        const locallySignedOut = session !== null && typeof session === 'object' &&
          'authenticated' in session && session.authenticated === false;
        setFailure(locallySignedOut ? text.signedOutLocally : text.signOutFailed);
        setState({ kind: locallySignedOut ? 'signed-out' : 'error' });
      } catch {
        setFailure(text.signOutFailed);
        setState({ kind: 'error' });
      }
    } finally {
      signOutPending.current = false;
      setSigningOut(false);
      if (queued.current) { queued.current = false; refresh(); }
    }
  };

  const returnPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const account = state.kind === 'ready' ? state.account : null;
  const authorized = !!account && (!permission || account.permissions.includes(permission));
  const retained = account && retainedAccount && account.userId !== retainedAccount.userId
    ? (authorized ? account : null)
    : retainedAccount ?? (authorized ? account : null);
  const visible = !signingOut && authorized && !!retained;
  visibleUser.current = visible && account ? account.userId : retained?.userId ?? null;
  useEffect(() => {
    if (!visible && protectedRoot.current?.contains(document.activeElement))
      homeLink.current?.focus();
    if (!visible || !suspendedFocus.current || !protectedRoot.current) return;
    const root = protectedRoot.current;
    const restore = (): void => {
      const previous = suspendedFocus.current;
      if (!previous) return;
      if (previous.userId !== account?.userId || document.activeElement !== homeLink.current) {
        suspendedFocus.current = null;
        pendingFallback.current = null;
        return;
      }
      if (!previous.element.isConnected || !root.contains(previous.element)) {
        if (pendingFallback.current?.previous === previous) return;
        suspendedFocus.current = null;
        return;
      }
      if (previous.element.closest('[hidden], [inert]')) return;
      suspendedFocus.current = null;
      pendingFallback.current = null;
      previous.element.focus();
    };
    restore();
    if (!suspendedFocus.current) return;
    const observer = new MutationObserver(restore);
    observer.observe(root, { attributes: true, attributeFilter: ['hidden', 'inert'], childList: true, subtree: true });
    return () => observer.disconnect();
  }, [visible, account?.userId]);
  const newTab = !!retained;
  const linkProps = newTab
    ? { target: '_blank', rel: 'noopener noreferrer', 'aria-describedby': 'account-new-tab-note' }
    : {};
  const siteLinkProps = isNavigationInstalled() ? {} : linkProps;
  return <>
    <header className="shared-account-header">
      <a ref={homeLink} href={homeHref} {...siteLinkProps}>{text.title}</a>
      <a href={homeHref} {...siteLinkProps}>{text.home}</a>
      {newTab && <span id="account-new-tab-note" className="account-sr-only">{text.opensNewTab}</span>}
      <nav aria-label={text.accountNavigation}>
        {account && <>
          <Button aria-label={text.accountMenu} aria-haspopup="menu" aria-expanded={Boolean(menuAnchor)}
            onClick={event => setMenuAnchor(event.currentTarget)}><span className="account-name">{account.name}</span>
            <span aria-hidden="true">▾</span></Button>
          <Menu anchorEl={menuAnchor} open={Boolean(menuAnchor)} onClose={() => setMenuAnchor(null)}>
            <MenuItem component="a" href={`/people${homeHref.slice(1)}`} {...siteLinkProps}
              onClick={() => setMenuAnchor(null)}>{text.peopleAccess}</MenuItem>
            <MenuItem disabled={signingOut} onClick={() => { setMenuAnchor(null); void doSignOut(); }}>{text.signOut}</MenuItem>
          </Menu>
        </>}
        {state.kind === 'signed-out' && <a href={loginHref(returnPath)} {...linkProps}>{text.signIn}</a>}
      </nav>
    </header>
    {failure && <p className="account-notice" role="alert">{failure}</p>}
    {!publicContent && signingOut && <main className="account-state" role="status">{text.signingOut}</main>}
    {!publicContent && !signingOut && state.kind === 'loading' && <main className="account-state" role="status">{text.loading}</main>}
    {!publicContent && !signingOut && state.kind === 'signed-out' && signedOutContent && !newTab
      ? signedOutContent(loginHref(returnPath))
      : !publicContent && !signingOut && state.kind === 'signed-out' && <main className="account-state"><h1>{text.title}</h1>
      <p>{text.signedOut}</p><a className="shared-button" href={loginHref(returnPath)} {...linkProps}>{text.signIn}</a>
      {newTab && <p>{text.reauthOtherTab}</p>}</main>}
    {!publicContent && !signingOut && (state.kind === 'forbidden' || (account && permission && !account.permissions.includes(permission))) &&
      <main className="account-state" role="alert"><p>{text.forbidden}</p>
        <button type="button" onClick={() => refresh()}>{text.retry}</button>
        <a className="shared-button" href={loginHref(returnPath)} {...linkProps}>{text.signIn}</a></main>}
    {!publicContent && !signingOut && state.kind === 'error' && <main className="account-state" role="alert"><p>{text.accountError}</p>
      <button type="button" onClick={() => refresh()}>{text.retry}</button></main>}
    {publicContent}
    {!publicContent && retained && <ProtectedContent key={retained.userId} rootRef={protectedRoot} active={visible}
      focusFallback={focusFallback}>
      {children(visible && account ? account : retained)}
    </ProtectedContent>}
  </>;
}
