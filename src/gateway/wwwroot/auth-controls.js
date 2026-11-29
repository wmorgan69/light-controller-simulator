function safeReturnPath(candidate) {
  if (typeof candidate !== 'string' || !candidate.startsWith('/') ||
      candidate.startsWith('//') || candidate.includes('\\') ||
      /[\u0000-\u001f\u007f]/.test(candidate))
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

export function signInHref(pathname, search = '', hash = '') {
  const returnPath = safeReturnPath(`${pathname}${search}${hash}`);
  return `/auth/login?returnUrl=${encodeURIComponent(returnPath)}`;
}

export async function endProviderSession(fetcher, navigate, origin) {
  const response = await fetcher('/auth/logout?returnUrl=%2F', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'X-CSRF': '1' }
  });
  if (!response.ok)
    throw new Error('Sign-out request failed');

  const value = await response.json();
  if (!value || typeof value !== 'object' || typeof value.logoutUrl !== 'string')
    throw new Error('Sign-out response was invalid');

  const logout = new URL(value.logoutUrl, origin);
  const localHttp = logout.protocol === 'http:' &&
    (logout.hostname === 'localhost' || logout.hostname === '127.0.0.1');
  if (logout.protocol !== 'https:' && !localHttp)
    throw new Error('Sign-out destination was not secure');
  navigate(logout.toString());
}

const sessionChecks = new WeakMap();

async function readSessionState(fetcher) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetcher('/auth/session', {
          cache: 'no-store', credentials: 'same-origin', signal: controller.signal
        });
        if (!response.ok) return null;
        const session = await response.json();
        return typeof session?.authenticated === 'boolean' ? session.authenticated : null;
      })(),
      new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(null); }, 10000);
      })
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function refreshAccountControls(fetcher, signIn, signOut) {
  let state = sessionChecks.get(signIn);
  if (!state) {
    state = { version: 0, running: null, rerun: false, fetcher };
    sessionChecks.set(signIn, state);
  }
  state.version++;
  state.fetcher = fetcher;
  if (state.running) {
    state.rerun = true;
    return state.running;
  }
  const task = (async () => {
    let result = null;
    do {
      state.rerun = false;
      const version = state.version;
      result = await readSessionState(state.fetcher);
      if (version === state.version && result !== null) {
        signIn.hidden = result;
        signOut.hidden = !result;
      } else {
        result = null;
      }
    } while (state.rerun);
    return result;
  })();
  state.running = task;
  void task.finally(() => { state.running = null; });
  return task;
}

export async function showSignOutFailure(fetcher, signIn, signOut, error) {
  let authenticated = null;
  try {
    authenticated = await refreshAccountControls(fetcher, signIn, signOut);
  } catch {
    // Keep the existing controls when session status cannot be determined.
  }
  error.textContent = authenticated === false
    ? 'Signed out of this application. Identity provider sign-out could not be completed; sign out there separately.'
    : 'Sign-out could not be confirmed. Check your session and sign out of your identity provider separately if needed.';
  error.hidden = false;
}

if (typeof document !== 'undefined') {
  const signIn = document.querySelector('#sign-in');
  const signOut = document.querySelector('#sign-out');
  const signOutError = document.querySelector('#signout-error');

  if (signIn && signOut && signOutError) {
    signIn.href = signInHref(location.pathname, location.search, location.hash);
    refreshAccountControls(fetch, signIn, signOut)
      .catch(() => {});
    window.addEventListener('focus', () => { void refreshAccountControls(fetch, signIn, signOut); });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void refreshAccountControls(fetch, signIn, signOut);
    });

    signOut.addEventListener('click', async () => {
      signOutError.hidden = true;
      try {
        await endProviderSession(fetch, url => location.assign(url), location.origin);
      } catch {
        await showSignOutFailure(fetch, signIn, signOut, signOutError);
      }
    });
  }
}
