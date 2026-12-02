const headerName = 'X-Expected-Session';
const authenticationRequired = 'devices:authentication-required';
export const committedSessionRecheck = 'devices:committed-session-recheck';

interface SessionContext {
  accountId: string;
  expectedSession: string;
}

interface RebindWaiter {
  accountId: string;
  resolve: () => void;
  reject: (reason: unknown) => void;
}

let originalFetch: typeof fetch | null = null;
let session: SessionContext | null = null;
let generation = 0;
// Advances only when in-flight requests can no longer be trusted (mismatch, sign-out, or uninstall).
let fence = 0;
let signingOut = false;
let resumableAccount: string | null = null;
const rebindWaiters = new Set<RebindWaiter>();

function sessionChanged(): DOMException {
  return new DOMException('Session changed', 'AbortError');
}

function sameAccount(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function fenceBoundSession(): void {
  fence++;
  resumableAccount = null;
  for (const waiter of [...rebindWaiters]) waiter.reject(sessionChanged());
}

function settleRebindWaiters(context: SessionContext): void {
  for (const waiter of [...rebindWaiters]) {
    if (sameAccount(waiter.accountId, context.accountId)) waiter.resolve();
    else waiter.reject(sessionChanged());
  }
}

function waitForRebind(accountId: string, signal: AbortSignal | null | undefined): Promise<void> {
  if (signal?.aborted || signingOut) return Promise.reject(sessionChanged());
  if (session && !signingOut)
    return sameAccount(session.accountId, accountId) ? Promise.resolve() : Promise.reject(sessionChanged());
  return new Promise((resolve, reject) => {
    const abort = (): void => waiter.reject(sessionChanged());
    const settle = (): void => {
      rebindWaiters.delete(waiter);
      signal?.removeEventListener('abort', abort);
    };
    const waiter: RebindWaiter = {
      accountId,
      resolve: () => { settle(); resolve(); },
      reject: reason => { settle(); reject(reason); }
    };
    rebindWaiters.add(waiter);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function isSessionContext(value: unknown): value is SessionContext {
  if (!value || typeof value !== 'object') return false;
  const context = value as Record<string, unknown>;
  return typeof context.accountId === 'string' && context.accountId.length > 0 &&
    typeof context.expectedSession === 'string' && /^[A-Za-z0-9_-]{43}$/.test(context.expectedSession);
}

async function isSessionMismatch(response: Response): Promise<boolean> {
  if (response.status !== 409) return false;
  const problem: unknown = await response.clone().json().catch(() => null);
  return !!problem && typeof problem === 'object' && 'code' in problem &&
    problem.code === 'session_context_mismatch';
}

export function suspendBoundSession(): void {
  generation++;
  fenceBoundSession();
  session = null;
  signingOut = false;
}

/** Re-verifies the browser session while letting resumable requests finish for the same account. */
export function revalidateBoundSession(): void {
  generation++;
  if (session) resumableAccount = session.accountId;
  session = null;
  signingOut = false;
}

export function pauseBoundSessionForSignOut(): void {
  generation++;
  fenceBoundSession();
  signingOut = true;
}

export async function readBoundAccount(signal: AbortSignal, validate: (value: unknown) => boolean): Promise<Response> {
  if (!originalFetch) return fetch('/api/accounts/me', { credentials: 'same-origin', cache: 'no-store', signal });
  const requestGeneration = generation;
  const contextResponse = await originalFetch('/auth/session-context', {
    credentials: 'same-origin', cache: 'no-store', signal
  });
  if (!contextResponse.ok) return contextResponse;
  const context: unknown = await contextResponse.json();
  if (!isSessionContext(context)) throw new Error('Invalid session context.');
  const response = await originalFetch('/api/accounts/me', {
    credentials: 'same-origin', cache: 'no-store', signal,
    headers: { [headerName]: context.expectedSession }
  });
  if (await isSessionMismatch(response) && !signal.aborted && generation === requestGeneration)
    window.dispatchEvent(new Event(authenticationRequired));
  if (!response.ok) return response;
  const account: unknown = await response.clone().json();
  if (!validate(account) || !account || typeof account !== 'object' || !('userId' in account) ||
      typeof account.userId !== 'string' || account.userId.toLowerCase() !== context.accountId.toLowerCase())
    throw new Error('Session context did not match the account.');
  if (signal.aborted || generation !== requestGeneration) throw new DOMException('Session changed', 'AbortError');
  session = context;
  signingOut = false;
  resumableAccount = context.accountId;
  settleRebindWaiters(context);
  return response;
}

export function installSessionBinding(): () => void {
  if (originalFetch) throw new Error('Session binding is already installed.');
  const fetcher = window.fetch.bind(window);
  originalFetch = fetcher;
  const boundFetch: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' || input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl, window.location.href);
    const path = url.pathname.toLowerCase().replace(/\/+$/, '') || '/';
    const logout = path === '/auth/logout';
    const protectedRequest = url.origin === window.location.origin &&
      (path === '/api' || path.startsWith('/api/') || logout ||
        path === '/auth/mfa/popup' || path === '/auth/mfa/popup/status');
    if (!protectedRequest) return fetcher(input, init);
    // Popup status can commit a same-account session replacement, so a routine account refresh must not discard it.
    const resumable = path === '/auth/mfa/popup/status';
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (resumable && !session && !signingOut && resumableAccount)
      await waitForRebind(resumableAccount, signal);
    const expected = session;
    if (!expected || (signingOut && !logout)) throw new Error('The account session is being verified.');
    const requestGeneration = generation;
    const requestFence = fence;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(headerName, expected.expectedSession);
    const response = await fetcher(input, { ...init, headers });
    const mismatch = await isSessionMismatch(response);
    if (requestGeneration !== generation) {
      if (!resumable || mismatch || response.status === 401 || requestFence !== fence || signal?.aborted)
        throw sessionChanged();
      if (!session && response.ok) {
        const completion: unknown = await response.clone().json().catch(() => null);
        if (requestFence !== fence || signal?.aborted) throw sessionChanged();
        // Rotation can invalidate a focus bootstrap before this response delivers its replacement cookie.
        // Recheck identity once now that the committed response has arrived; never replay the status POST.
        if (completion && typeof completion === 'object' && 'status' in completion &&
            completion.status === 'completed')
          window.dispatchEvent(new CustomEvent(committedSessionRecheck, { detail: signal }));
      }
      await waitForRebind(expected.accountId, signal);
      if (requestFence !== fence || signal?.aborted) throw sessionChanged();
      return response;
    }
    if (mismatch || response.status === 401) {
      suspendBoundSession();
      window.dispatchEvent(new Event(authenticationRequired));
    }
    return response;
  };
  window.fetch = boundFetch;
  return () => {
    suspendBoundSession();
    window.fetch = fetcher;
    originalFetch = null;
  };
}
