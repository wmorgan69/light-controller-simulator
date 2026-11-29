import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { onExecutePostLogin } = require('../../deploy/auth0-account-id-action.cjs');

test('post-login Action issues only the trusted application metadata account ID', async () => {
  const claims = [];
  const api = { accessToken: { setCustomClaim: (...args) => claims.push(args) } };
  await onExecutePostLogin({
    user: { app_metadata: { user_account_id: 'account-id' }, user_metadata: { user_account_id: 'forged' } }
  }, api);
  assert.deepEqual(claims, [['https://devices.example/user_account_id', 'account-id']]);
  claims.length = 0;
  await onExecutePostLogin({ user: { user_metadata: { user_account_id: 'forged' } } }, api);
  await onExecutePostLogin({ user: { app_metadata: { user_account_id: 123 } } }, api);
  assert.deepEqual(claims, []);
});

test('post-login Action pairs the provider email with its verified state', async () => {
  const claims = [];
  const api = { accessToken: { setCustomClaim: (...args) => claims.push(args) } };
  await onExecutePostLogin({
    user: { email: 'person@example.test', email_verified: true, user_metadata: { email_verified: false } }
  }, api);
  assert.deepEqual(claims, [
    ['https://devices.example/email', 'person@example.test'],
    ['https://devices.example/email_verified', true]
  ]);
  claims.length = 0;
  await onExecutePostLogin({ user: { email: 'person@example.test', email_verified: false } }, api);
  assert.deepEqual(claims, [
    ['https://devices.example/email', 'person@example.test'],
    ['https://devices.example/email_verified', false]
  ]);
  claims.length = 0;
  await onExecutePostLogin({ user: { email: 'person@example.test', email_verified: 'true' } }, api);
  await onExecutePostLogin({ user: { email_verified: true } }, api);
  assert.deepEqual(claims, []);
});
