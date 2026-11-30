import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { onExecutePostLogin } = require('../../deploy/auth0/auth0-account-id-action.cjs');
const context = {
  secrets: { DEVICES_GATEWAY_CLIENT_ID: 'gateway', DEVICES_API_AUDIENCE: 'audience' },
  client: { client_id: 'gateway' },
  resource_server: { identifier: 'audience' }
};

test('post-login Action issues only the trusted application metadata account ID', async () => {
  const claims: [string, unknown][] = [];
  const api = { accessToken: { setCustomClaim: (...args: [string, unknown]) => claims.push(args) } };
  await onExecutePostLogin({
    ...context,
    user: { app_metadata: { user_account_id: 'account-id' }, user_metadata: { user_account_id: 'forged' } }
  }, api);
  assert.deepEqual(claims, [['https://devices.example/user_account_id', 'account-id']]);
  claims.length = 0;
  await onExecutePostLogin({ ...context, user: { user_metadata: { user_account_id: 'forged' } } }, api);
  await onExecutePostLogin({ ...context, user: { app_metadata: { user_account_id: 123 } } }, api);
  assert.deepEqual(claims, []);
});

test('post-login Action pairs the provider email with its verified state', async () => {
  const claims: [string, unknown][] = [];
  const api = { accessToken: { setCustomClaim: (...args: [string, unknown]) => claims.push(args) } };
  await onExecutePostLogin({
    ...context,
    user: { email: 'person@example.test', email_verified: true, user_metadata: { email_verified: false } }
  }, api);
  assert.deepEqual(claims, [
    ['https://devices.example/email', 'person@example.test'],
    ['https://devices.example/email_verified', true]
  ]);
  claims.length = 0;
  await onExecutePostLogin({ ...context, user: { email: 'person@example.test', email_verified: false } }, api);
  assert.deepEqual(claims, [
    ['https://devices.example/email', 'person@example.test'],
    ['https://devices.example/email_verified', false]
  ]);
  claims.length = 0;
  await onExecutePostLogin({ ...context, user: { email: 'person@example.test', email_verified: 'true' } }, api);
  await onExecutePostLogin({ ...context, user: { email_verified: true } }, api);
  assert.deepEqual(claims, []);
});

test('post-login Action omits identity claims outside the configured client and audience', async () => {
  const claims: [string, unknown][] = [];
  const api = { accessToken: { setCustomClaim: (...args: [string, unknown]) => claims.push(args) } };
  const user = { app_metadata: { user_account_id: 'account-id' }, email: 'person@example.test', email_verified: true };
  for (const other of [
    { ...context, client: { client_id: 'other' } },
    { ...context, resource_server: { identifier: 'other' } },
    { ...context, resource_server: undefined },
    { ...context, secrets: {} },
    { ...context, secrets: { DEVICES_GATEWAY_CLIENT_ID: 'gateway' } }
  ]) {
    await onExecutePostLogin({ ...other, user }, api);
  }
  assert.deepEqual(claims, []);
});
