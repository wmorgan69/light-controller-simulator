export const authenticationRequiredEvent = 'devices:authentication-required';
export const authenticationRestoredEvent = 'devices:authentication-restored';

export class AuthenticationRequiredError extends Error {}

export async function readSessionState(): Promise<boolean | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch('/auth/session', {
          cache: 'no-store', credentials: 'same-origin', signal: controller.signal
        });
        if (!response.ok) return null;
        const value: unknown = await response.json();
        return value !== null && typeof value === 'object' && 'authenticated' in value &&
          typeof value.authenticated === 'boolean' ? value.authenticated : null;
      })(),
      new Promise<null>(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(null); }, 10000);
      })
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function signalAuthenticationRequired(response: Pick<Response, 'status'>): void {
  if (typeof window === 'undefined') return;
  if (response.status === 401)
    window.dispatchEvent(new Event(authenticationRequiredEvent));
  else if (response.status >= 200 && response.status < 300)
    window.dispatchEvent(new Event(authenticationRestoredEvent));
}

export async function fetchWithAuthentication(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const response = await fetch(input, init);
  if (init?.signal?.aborted) throw init.signal.reason;
  signalAuthenticationRequired(response);
  return response;
}

export function responseError(response: Pick<Response, 'status'>, fallbackMessage: string): Error {
  if (response.status === 401) {
    signalAuthenticationRequired(response);
    return new AuthenticationRequiredError('Authentication required');
  }
  return new Error(fallbackMessage);
}

export function safeReturnPath(candidate: string): string {
  if (!candidate.startsWith('/') || candidate.startsWith('//') ||
      candidate.includes('\\') || /[\u0000-\u001f\u007f]/.test(candidate))
    return '/';
  try {
    const parsed = new URL(candidate, 'http://gateway.invalid');
    return parsed.origin === 'http://gateway.invalid'
      ? `${parsed.pathname}${parsed.search}${parsed.hash}`
      : '/';
  } catch {
    return '/';
  }
}

export function signInHref(candidate: string): string {
  return `/auth/login?returnUrl=${encodeURIComponent(safeReturnPath(candidate))}`;
}

export function currentReturnPath(): string {
  return safeReturnPath(`${window.location.pathname}${window.location.search}${window.location.hash}`);
}

export async function endProviderSession(
  fetcher: typeof fetch,
  navigate: (url: string) => void,
  origin: string
): Promise<void> {
  const response = await fetcher('/auth/logout?returnUrl=%2F', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'X-CSRF': '1' }
  });
  if (!response.ok)
    throw new Error('Sign-out request failed');

  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || !('logoutUrl' in value) ||
      typeof value.logoutUrl !== 'string')
    throw new Error('Sign-out response was invalid');

  const logout = new URL(value.logoutUrl, origin);
  const localHttp = logout.protocol === 'http:' &&
    (logout.hostname === 'localhost' || logout.hostname === '127.0.0.1');
  if (logout.protocol !== 'https:' && !localHttp)
    throw new Error('Sign-out destination was not secure');
  navigate(logout.toString());
}
