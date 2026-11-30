import assert from 'node:assert/strict';
import { test } from 'node:test';
import { endProviderSession, refreshAccountControls, signInHref, showSignOutFailure } from '../../src/gateway/wwwroot/auth-controls.js';

test('sign-in keeps the current local path and rejects external return paths', () => {
  assert.equal(
    signInHref('/instrumentation/', '?floor=3', '#events'),
    '/auth/login?returnUrl=%2Finstrumentation%2F%3Ffloor%3D3%23events'
  );
  assert.equal(signInHref('//attacker.invalid/'), '/auth/login?returnUrl=%2F');
  assert.equal(signInHref('/\\attacker.invalid/'), '/auth/login?returnUrl=%2F');
});

test('sign-out sends the CSRF header and navigates to the provider logout endpoint', async () => {
  let captured;
  let destination;
  const providerLogout = new URL('http://localhost:19090/logout');
  providerLogout.searchParams.set('client_id', 'test');
  providerLogout.searchParams.set('logout_hint', 'provider-session-id');
  providerLogout.searchParams.set('post_logout_redirect_uri', 'http://localhost:5080/auth/signed-out');
  providerLogout.searchParams.set('state', '/');
  await endProviderSession(
    async (url, options) => {
      captured = { url, options };
      return { ok: true, json: async () => ({ logoutUrl: providerLogout.toString() }) };
    },
    url => { destination = url; },
    'http://localhost:5080'
  );

  assert.equal(captured.url, '/auth/logout?returnUrl=%2F');
  assert.equal(captured.options.method, 'POST');
  assert.equal(captured.options.headers['X-CSRF'], '1');
  assert.equal(destination, providerLogout.toString());
  const parsed = new URL(destination);
  assert.equal(parsed.searchParams.get('logout_hint'), 'provider-session-id');
  assert.equal(parsed.searchParams.has('id_token_hint'), false);
  assert.equal(parsed.searchParams.get('post_logout_redirect_uri'), 'http://localhost:5080/auth/signed-out');
  assert.equal(parsed.searchParams.get('state'), '/');
  assert.equal(parsed.searchParams.has('returnTo'), false);
  assert.equal(parsed.searchParams.has('access_token'), false);
  assert.equal(parsed.searchParams.has('refresh_token'), false);
});

test('failed remote sign-out rechecks local state and explains manual provider sign-out', async () => {
  const signIn = { hidden: true };
  const signOut = { hidden: false };
  const error = { hidden: true, textContent: '' };
  await showSignOutFailure(
    async () => ({ ok: true, json: async () => ({ authenticated: false }) }),
    signIn, signOut, error);
  assert.equal(signIn.hidden, false);
  assert.equal(signOut.hidden, true);
  assert.match(error.textContent, /Signed out of this application/);
  assert.match(error.textContent, /Identity provider sign-out could not be completed/);
  assert.equal(error.hidden, false);
});

test('failed session recheck does not claim local sign-out', async () => {
  const signIn = { hidden: true };
  const signOut = { hidden: false };
  const error = { hidden: true, textContent: '' };
  await showSignOutFailure(async () => { throw new Error('offline'); }, signIn, signOut, error);
  assert.equal(signOut.hidden, false);
  assert.match(error.textContent, /could not be confirmed/);
});

test('a late initial session response cannot undo the post-logout state', async () => {
  let resolveInitial;
  const initial = new Promise(resolve => { resolveInitial = resolve; });
  const signIn = { hidden: true };
  const signOut = { hidden: false };
  const error = { hidden: true, textContent: '' };
  const old = refreshAccountControls(() => initial, signIn, signOut);
  const failure = showSignOutFailure(
    async () => ({ ok: true, json: async () => ({ authenticated: false }) }),
    signIn, signOut, error);
  resolveInitial({ ok: true, json: async () => ({ authenticated: true }) });
  await old;
  await failure;
  assert.equal(signIn.hidden, false);
  assert.equal(signOut.hidden, true);
});

test('sign-out refuses failed responses and insecure remote destinations', async () => {
  let navigated = false;
  await assert.rejects(() => endProviderSession(
    async () => ({ ok: false, json: async () => ({}) }),
    () => { navigated = true; },
    'https://devices.example'
  ));
  await assert.rejects(() => endProviderSession(
    async () => ({ ok: true, json: async () => ({ logoutUrl: 'http://attacker.invalid/logout' }) }),
    () => { navigated = true; },
    'https://devices.example'
  ));
  assert.equal(navigated, false);
});
