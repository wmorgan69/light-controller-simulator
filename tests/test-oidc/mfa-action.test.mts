import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { onExecutePostLogin } = require('../../deploy/auth0/auth0-mfa-action.cjs');
const mfaAcr = 'http://schemas.openid.net/pape/policies/2007/06/multi-factor';
const requiredClaim = ['https://devices.example/mfa_required', true];
const authenticatedClaim = ['https://devices.example/mfa_authenticated', true];

function harness() {
  const challenges: [string, { allowRememberBrowser: boolean }][] = [];
  const claims: [string, unknown][] = [];
  const denials: string[] = [];
  return {
    challenges,
    claims,
    denials,
    api: {
      multifactor: { enable: (...args: [string, { allowRememberBrowser: boolean }]) => challenges.push(args) },
      accessToken: { setCustomClaim: (...args: [string, unknown]) => claims.push(args) },
      access: { deny: (reason: string) => denials.push(reason) }
    }
  };
}

function event(roles: string[] | undefined, protocol = 'oidc-basic-profile', acrValues: string[] = []) {
  return {
    secrets: { DEVICES_GATEWAY_CLIENT_ID: 'gateway', DEVICES_MFA_ROLES: '["Devices Local Administrator","Editor"]' },
    client: { client_id: 'gateway' },
    authorization: roles === undefined ? undefined : { roles },
    transaction: { protocol, acr_values: acrValues }
  };
}

test('requires MFA and marks the access token for privileged login and step-up', async () => {
  for (const input of [event(['Devices Local Administrator']), event(['Editor']), event([], 'oidc-basic-profile', [mfaAcr])]) {
    const result = harness();
    await onExecutePostLogin(input, result.api);
    assert.deepEqual(result.challenges, [['any', { allowRememberBrowser: false }]]);
    assert.deepEqual(result.claims, [requiredClaim, authenticatedClaim]);
    assert.deepEqual(result.denials, []);
  }
});

test('requires an exact MFA ACR value in an array for step-up', async () => {
  const exact = harness();
  await onExecutePostLogin(event([], 'oidc-basic-profile', ['other', mfaAcr]), exact.api);
  assert.equal(exact.challenges.length, 1);
  assert.deepEqual(exact.claims, [requiredClaim, authenticatedClaim]);

  for (const acrValues of [[`https://attacker.example/${mfaAcr}`], [`${mfaAcr}.attacker.example`], mfaAcr]) {
    const result = harness();
    const input = event([]);
    await onExecutePostLogin({ ...input, transaction: { ...input.transaction, acr_values: acrValues } }, result.api);
    assert.deepEqual([result.challenges, result.claims, result.denials], [[], [], []]);
  }
});

test('reuses completed session MFA for ordinary, privileged, and step-up logins', async () => {
  for (const [input, required] of [
    [event([]), false],
    [event(['Editor']), true],
    [event([], 'oidc-basic-profile', [mfaAcr]), true]
  ] as const) {
    const result = harness();
    await onExecutePostLogin({
      ...input,
      authentication: { methods: [{ name: 'pwd' }, { name: 'mfa', type: 'otp' }] }
    }, result.api);
    assert.deepEqual(result.challenges, []);
    assert.deepEqual(result.claims, required ? [requiredClaim, authenticatedClaim] : [authenticatedClaim]);
    assert.deepEqual(result.denials, []);
  }
});

test('does not trust missing, malformed, or non-MFA authentication methods', async () => {
  for (const methods of [undefined, null, 'mfa', { name: 'mfa' }, [], [null, 'mfa', {}, { name: 'MFA' }, { name: 'pwd', type: 'mfa' }]]) {
    const ordinary = harness();
    await onExecutePostLogin({ ...event([]), authentication: { methods } }, ordinary.api);
    assert.deepEqual([ordinary.challenges, ordinary.claims, ordinary.denials], [[], [], []]);

    const privileged = harness();
    await onExecutePostLogin({ ...event(['Editor']), authentication: { methods } }, privileged.api);
    assert.deepEqual(privileged.challenges, [['any', { allowRememberBrowser: false }]]);
    assert.deepEqual(privileged.claims, [requiredClaim, authenticatedClaim]);
    assert.deepEqual(privileged.denials, []);
  }
});

test('leaves ordinary logins and unrelated applications unchanged', async () => {
  const ordinary = harness();
  await onExecutePostLogin(event(undefined), ordinary.api);
  assert.deepEqual([ordinary.challenges, ordinary.claims, ordinary.denials], [[], [], []]);

  const unrelated = event(['Devices Local Administrator'], 'oauth2-refresh-token');
  unrelated.client.client_id = 'other-client';
  unrelated.secrets.DEVICES_MFA_ROLES = '';
  const result = harness();
  await onExecutePostLogin(unrelated, result.api);
  assert.deepEqual([result.challenges, result.claims, result.denials], [[], [], []]);
});

test('denies all gateway refreshes instead of asserting unverified MFA', async () => {
  for (const roles of [['Devices Local Administrator'], [], undefined]) {
    const result = harness();
    await onExecutePostLogin({
      ...event(roles, 'oauth2-refresh-token', [mfaAcr]),
      authentication: { methods: [{ name: 'mfa', type: 'otp' }] }
    }, result.api);
    assert.equal(result.denials.length, 1);
    assert.deepEqual([result.challenges, result.claims], [[], []]);
  }
});

test('rejects invalid configuration and unsupported gateway authentication flows', async () => {
  for (const roles of ['', '[]', '[""]', '{"role":"admin"}']) {
    const input = event([]);
    input.secrets.DEVICES_MFA_ROLES = roles;
    const result = harness();
    await onExecutePostLogin(input, result.api);
    assert.equal(result.denials.length, 1);
    assert.deepEqual(result.claims, []);
  }
  const input = event([]);
  input.secrets.DEVICES_GATEWAY_CLIENT_ID = '';
  const missingGateway = harness();
  await onExecutePostLogin(input, missingGateway.api);
  assert.equal(missingGateway.denials.length, 1);

  const unsupported = harness();
  await onExecutePostLogin(event([], 'oauth2-password'), unsupported.api);
  assert.equal(unsupported.denials.length, 1);
  assert.deepEqual(unsupported.claims, []);

  const invalidRoles = harness();
  await onExecutePostLogin({ ...event([]), authorization: { roles: 'admin' } }, invalidRoles.api);
  assert.equal(invalidRoles.denials.length, 1);
  assert.deepEqual(invalidRoles.claims, []);
});
