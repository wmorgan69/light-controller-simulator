import { useEffect, useRef } from 'react';
import { text } from './localization.en.js';

type GuardState = 'clean' | 'dirty' | 'pending';
type GuardEntry = { state: GuardState; scope?: string };
type GuardEvent = CustomEvent<{ states: GuardEntry[] }>;

const guardEvent = 'devices:navigation-guard';
const navigationRequestEvent = 'devices:navigation-request';
interface NavigationRequest {
  path: string;
  mode: 'push' | 'replace';
  result?: boolean;
}
export const navigationEvent = 'devices:navigation';
const indexKey = 'devicesNavigationIndex';

export function useNavigationGuard(state: GuardState, scope?: string): void {
  const current = useRef(state);
  current.current = state;
  useEffect(() => {
    const guard = (event: Event) => {
      if (event instanceof CustomEvent) (event as GuardEvent).detail.states.push({ state: current.current, scope });
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (current.current !== 'clean') {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener(guardEvent, guard);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener(guardEvent, guard);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [scope]);
}

function guardStates(): GuardEntry[] {
  const detail: { states: GuardEntry[] } = { states: [] };
  window.dispatchEvent(new CustomEvent(guardEvent, { detail }));
  return detail.states;
}

export function hasPendingNavigation(scope: string): boolean {
  return guardStates().some(entry => entry.scope === scope && entry.state === 'pending');
}

export function canNavigate(): boolean {
  const states = guardStates();
  if (states.some(entry => entry.state === 'pending')) {
    window.alert(text.navigationPending);
    return false;
  }
  return !states.some(entry => entry.state === 'dirty') || window.confirm(text.navigationDiscard);
}

function historyState(index: number): Record<string, unknown> {
  const state: unknown = window.history.state;
  return { ...(state && typeof state === 'object' ? state : {}), [indexKey]: index };
}

function historyIndex(): number | null {
  const state: unknown = window.history.state;
  if (!state || typeof state !== 'object' || !(indexKey in state)) return null;
  const value = (state as Record<string, unknown>)[indexKey];
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

let index = 0;
let currentUrl = '';
let restoringIndex: number | null = null;
let installed = false;

export function isNavigationInstalled(): boolean {
  return installed;
}

function emitNavigation(): void {
  window.dispatchEvent(new Event(navigationEvent));
}

export function navigate(path: string, mode: 'push' | 'replace' = 'push'): boolean {
  const url = new URL(path, window.location.href);
  if (url.origin !== window.location.origin) throw new TypeError('Navigation must stay on the same origin.');
  const target = `${url.pathname}${url.search}${url.hash}`;
  if (target === `${window.location.pathname}${window.location.search}${window.location.hash}`) return true;
  if (!installed) {
    // Microsite bundles share DOM events, not the shell's module-local history index.
    const detail: NavigationRequest = { path: target, mode };
    window.dispatchEvent(new CustomEvent(navigationRequestEvent, { detail }));
    if (detail.result !== undefined) return detail.result;
  }
  if (!canNavigate()) return false;
  if (mode === 'push') {
    index++;
    window.history.pushState(historyState(index), '', target);
  } else {
    window.history.replaceState(historyState(index), '', target);
  }
  currentUrl = target;
  emitNavigation();
  return true;
}

function isPagePath(path: string): boolean {
  return !/^\/(?:api|auth|internal|dist|map|assets|static|images|fonts|icons)(?:\/|$)/i.test(path) &&
    (!/(?:^|\/)[^/]+\.[^/]+$/.test(path) || /\.html?$/i.test(path));
}

export function installNavigation(): () => void {
  if (installed) throw new Error('SPA navigation is already installed.');
  installed = true;
  index = historyIndex() ?? 0;
  currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  window.history.replaceState(historyState(index), '', currentUrl);
  const requested = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    const detail = event.detail as NavigationRequest | null;
    if (!detail || typeof detail.path !== 'string' || (detail.mode !== 'push' && detail.mode !== 'replace')) return;
    detail.result = navigate(detail.path, detail.mode);
  };
  const click = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
        event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
    const link = event.target.closest('a[href]');
    if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download') ||
        (link.target && link.target !== '_self')) return;
    const url = new URL(link.href, window.location.href);
    if (url.origin !== window.location.origin || !isPagePath(url.pathname)) return;
    event.preventDefault();
    navigate(`${url.pathname}${url.search}${url.hash}`);
  };
  const pop = (event: PopStateEvent) => {
    if (restoringIndex !== null) {
      const restored = historyIndex() === restoringIndex;
      restoringIndex = null;
      if (restored) {
        event.stopImmediatePropagation();
        return;
      }
    }
    const nextIndex = historyIndex();
    if (!canNavigate()) {
      event.stopImmediatePropagation();
      if (nextIndex !== null && nextIndex !== index) {
        restoringIndex = index;
        window.history.go(index - nextIndex);
      } else {
        window.history.replaceState(historyState(index), '', currentUrl);
      }
      return;
    }
    index = nextIndex ?? index;
    currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    emitNavigation();
  };
  document.addEventListener('click', click);
  window.addEventListener(navigationRequestEvent, requested);
  window.addEventListener('popstate', pop, true);
  return () => {
    installed = false;
    restoringIndex = null;
    document.removeEventListener('click', click);
    window.removeEventListener(navigationRequestEvent, requested);
    window.removeEventListener('popstate', pop, true);
  };
}
