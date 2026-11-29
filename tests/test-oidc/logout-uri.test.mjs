import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getSignedOutRedirectUri, isValidLogoutRequest } from './logout-uri.mjs';

test('uses the configured public callback origin for the signed-out redirect', () => {
  assert.equal(
    getSignedOutRedirectUri('http://127.0.0.1:53781/auth/callback?state=ignored#fragment'),
    'http://127.0.0.1:53781/auth/signed-out');
});

test('requires a current provider session hint and rejects ID tokens and unknown sessions', () => {
  const url = new URL('http://localhost:19090/logout');
  url.searchParams.set('client_id', 'gateway');
  url.searchParams.set('logout_hint', 'session-1');
  url.searchParams.set('post_logout_redirect_uri', 'http://localhost:53781/auth/signed-out');
  url.searchParams.set('state', '/');
  const sessions = new Set(['session-1']);
  const isValid = () => isValidLogoutRequest(url, 'gateway', sessions, 'http://localhost:53781/auth/signed-out');
  assert.equal(isValid(), true);
  url.searchParams.set('id_token_hint', 'unexpected-token');
  assert.equal(isValid(), false);
  url.searchParams.delete('id_token_hint');
  url.searchParams.set('logout_hint', 'not-issued');
  assert.equal(isValid(), false);
});
