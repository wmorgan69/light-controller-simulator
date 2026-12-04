import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { URL } from 'node:url';
import { getSignedOutRedirectUri, isValidLogoutRequest } from './logout-uri.mts';

type TestUser = {
  user_id: string;
  name: string;
  email: string;
  email_verified: boolean;
  blocked: boolean;
  app_metadata: Record<string, unknown>;
  identities: { connection: string }[];
};

type AuthorizationCode = {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string | null;
  audience: string;
};

const issuer = process.env.TEST_OIDC_ISSUER ?? 'http://test-oidc:8080/';
const authorizationUrl = process.env.TEST_OIDC_AUTHORIZATION_URL ?? 'http://localhost:19090/authorize';
const logoutUrl = process.env.TEST_OIDC_LOGOUT_URL ?? 'http://localhost:19090/logout';
const callbackUri = process.env.TEST_OIDC_CALLBACK_URI ?? 'http://localhost:5080/auth/callback';
const signedOutRedirectUri = getSignedOutRedirectUri(callbackUri);
const gatewayClientId = 'ci-gateway';
const clients = new Map([
  [gatewayClientId, 'ci-gateway-secret'],
  ['ci-management', 'ci-management-secret'],
  ['ci-revoker', 'ci-revoker-secret'],
  ['ci-instrumentation', 'ci-instrumentation-secret'],
  ['ci-building-invitation', 'ci-building-invitation-secret']
]);
const users = new Map<string, TestUser>([['auth0|ci-admin', {
  user_id: 'auth0|ci-admin',
  name: 'CI Administrator',
  email: 'ci-admin@example.invalid',
  email_verified: true,
  blocked: false,
  app_metadata: {},
  identities: [{ connection: 'Username-Password-Authentication' }]
}]]);
const roleUsers = new Map<string, Set<string>>();
const adminPermissions = ['accounts:admin', 'buildings:create'];
const codes = new Map<string, AuthorizationCode>();
const refreshTokens = new Map<string, boolean>();
const issuedSessionIds = new Set<string>();
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyId = randomBytes(12).toString('hex');
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: keyId, use: 'sig', alg: 'RS256' };

function jwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: keyId })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const signature = sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url');
  return `${unsigned}.${signature}`;
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function tokenFor(subject: string, audience: string | undefined, permissions: string[] = []): string {
  const now = Math.floor(Date.now() / 1000);
  const user = users.get(subject);
  const accountId = user?.app_metadata?.user_account_id;
  return jwt({
    iss: issuer,
    sub: subject,
    aud: audience,
    iat: now,
    exp: now + 600,
    name: 'CI Administrator',
    email: 'ci-admin@example.invalid',
    email_verified: true,
    permissions,
    ...(typeof accountId === 'string' ? { 'https://devices.example/user_account_id': accountId } : {}),
    ...(user ? {
      'https://devices.example/email': user.email,
      'https://devices.example/email_verified': user.email_verified
    } : {}),
    amr: ['pwd', 'mfa']
  });
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const server = createServer(async (request, response) => {
  if (!request.url) {
    response.writeHead(400);
    return response.end('Missing request URL');
  }
  const url = new URL(request.url, issuer);
  if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
    return json(response, 200, {
      issuer,
      authorization_endpoint: authorizationUrl,
      token_endpoint: `${issuer}oauth/token`,
      jwks_uri: `${issuer}jwks`,
      end_session_endpoint: logoutUrl,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      token_endpoint_auth_methods_supported: ['client_secret_post'],
      code_challenge_methods_supported: ['S256']
    });
  }
  if (request.method === 'GET' && url.pathname === '/jwks')
    return json(response, 200, { keys: [jwk] });
  if (request.method === 'GET' && url.pathname === '/authorize') {
    const clientId = url.searchParams.get('client_id');
    const redirectUri = url.searchParams.get('redirect_uri');
    const challenge = url.searchParams.get('code_challenge');
    if (clientId !== gatewayClientId ||
        !clients.has(clientId) ||
        redirectUri !== callbackUri ||
        url.searchParams.get('code_challenge_method') !== 'S256' ||
        !challenge ||
        url.searchParams.get('response_type') !== 'code' ||
        ![null, 'query'].includes(url.searchParams.get('response_mode'))) {
      response.writeHead(400);
      return response.end('Invalid test authorization request');
    }
    const code = randomBytes(24).toString('base64url');
    codes.set(code, {
      clientId,
      redirectUri,
      challenge,
      nonce: url.searchParams.get('nonce'),
      audience: url.searchParams.get('audience') ?? 'https://devices-api.test'
    });
    const destination = new URL(redirectUri);
    destination.searchParams.set('code', code);
    destination.searchParams.set('state', url.searchParams.get('state') ?? '');
    response.writeHead(302, { location: destination.toString() });
    return response.end();
  }
  if (request.method === 'POST' && url.pathname === '/oauth/token') {
    const raw = await body(request);
    const form: Partial<Record<string, string>> = request.headers['content-type']?.includes('application/json')
      ? JSON.parse(raw)
      : Object.fromEntries(new URLSearchParams(raw));
    const clientId = form.client_id;
    if (!clientId || clients.get(clientId) !== form.client_secret) {
      return json(response, 401, { error: 'invalid_client' });
    }

    if (form.grant_type === 'client_credentials') {
      if (clientId === 'ci-management')
        return json(response, 200, { access_token: 'ci-management-token', token_type: 'Bearer', expires_in: 600 });
      if (clientId === 'ci-revoker') {
        return json(response, 200, {
          access_token: tokenFor('ci-revoker@clients', form.audience, ['sessions:revoke']),
          token_type: 'Bearer',
          expires_in: 600
        });
      }
      if (clientId === 'ci-instrumentation') {
        return json(response, 200, {
          access_token: tokenFor('ci-instrumentation@clients', form.audience, ['simulator:read']),
          token_type: 'Bearer',
          expires_in: 600
        });
      }
      if (clientId === 'ci-building-invitation') {
        return json(response, 200, {
          access_token: tokenFor('ci-building-invitation@clients', form.audience, ['accounts:invite']),
          token_type: 'Bearer',
          expires_in: 600
        });
      }
      return json(response, 401, { error: 'unauthorized_client' });
    }

    if (form.grant_type === 'refresh_token') {
      if (!form.refresh_token || !refreshTokens.has(form.refresh_token))
        return json(response, 400, { error: 'invalid_grant' });
      const refreshed = randomBytes(24).toString('base64url');
      refreshTokens.set(refreshed, true);
      return json(response, 200, {
        access_token: tokenFor('auth0|ci-admin', 'https://devices-api.test', adminPermissions),
        refresh_token: refreshed,
        token_type: 'Bearer',
        expires_in: 600
      });
    }

    if (form.grant_type !== 'authorization_code')
      return json(response, 400, { error: 'unsupported_grant_type' });
    const code = form.code ? codes.get(form.code) : undefined;
    if (form.code) codes.delete(form.code);
    if (!code || code.clientId !== clientId || code.redirectUri !== form.redirect_uri)
      return json(response, 400, { error: 'invalid_grant' });
    const actualChallenge = createHash('sha256')
      .update(form.code_verifier ?? '')
      .digest('base64url');
    if (actualChallenge !== code.challenge)
      return json(response, 400, { error: 'invalid_grant' });

    const now = Math.floor(Date.now() / 1000);
    const refresh = randomBytes(24).toString('base64url');
    refreshTokens.set(refresh, true);
    const sessionId = randomBytes(24).toString('base64url');
    const idToken = jwt({
      iss: issuer,
      sub: 'auth0|ci-admin',
      aud: gatewayClientId,
      iat: now,
      exp: now + 600,
      nonce: code.nonce,
      sid: sessionId,
      name: 'CI Administrator',
      email: 'ci-admin@example.invalid',
      email_verified: true
    });
    issuedSessionIds.add(sessionId);
    return json(response, 200, {
      access_token: tokenFor('auth0|ci-admin', code.audience, adminPermissions),
      id_token: idToken,
      refresh_token: refresh,
      token_type: 'Bearer',
      expires_in: 600,
      scope: 'openid profile email offline_access'
    });
  }
  if (request.method === 'GET' &&
      url.pathname === '/api/v2/roles/rol-ci-building-creator/permissions')
    return json(response, 200, [{
      resource_server_identifier: 'https://devices-api.test',
      permission_name: 'buildings:create'
    }]);
  if (request.method === 'GET' && url.pathname === '/api/v2/roles/rol-ci-admin/users')
    return json(response, 200, [...(roleUsers.get('rol-ci-admin') ?? [])].map(user_id => ({ user_id })));
  if (request.method === 'GET' && url.pathname.startsWith('/api/v2/users-by-email')) {
    const email = url.searchParams.get('email')?.toLowerCase();
    return json(response, 200, [...users.values()].filter(user => user.email.toLowerCase() === email));
  }
  if (request.method === 'GET' && url.pathname.startsWith('/api/v2/users/')) {
    const userId = decodeURIComponent(url.pathname.slice('/api/v2/users/'.length));
    const user = users.get(userId);
    if (!user) return json(response, 404, { error: 'not_found' });
    return json(response, 200, user);
  }
  if (request.method === 'POST' && url.pathname === '/api/v2/users') {
    const value: {
      name: string;
      email: string;
      app_metadata?: Record<string, unknown>;
      connection: string;
    } = JSON.parse(await body(request));
    const userId = `auth0|${randomBytes(12).toString('hex')}`;
    const user = {
      user_id: userId,
      name: value.name,
      email: value.email,
      email_verified: false,
      blocked: false,
      app_metadata: value.app_metadata ?? {},
      identities: [{ connection: value.connection }]
    };
    users.set(userId, user);
    return json(response, 201, user);
  }
  if (request.method === 'PATCH' && url.pathname.startsWith('/api/v2/users/')) {
    const userId = decodeURIComponent(url.pathname.slice('/api/v2/users/'.length));
    const user = users.get(userId);
    if (!user) return json(response, 404, { error: 'not_found' });
    const patch: Partial<TestUser> = JSON.parse(await body(request));
    if (patch.app_metadata)
      user.app_metadata = { ...user.app_metadata, ...patch.app_metadata };
    if ('blocked' in patch && patch.blocked !== undefined) user.blocked = patch.blocked;
    return json(response, 200, user);
  }
  if (request.method === 'POST' && url.pathname.startsWith('/api/v2/users/') && url.pathname.endsWith('/roles')) {
    const userId = decodeURIComponent(url.pathname.slice('/api/v2/users/'.length, -'/roles'.length));
    if (!users.has(userId)) return json(response, 404, { error: 'not_found' });
    const assignment: { roles: string[] } = JSON.parse(await body(request));
    if (!Array.isArray(assignment.roles) || assignment.roles.length === 0)
      return json(response, 400, { error: 'invalid_roles' });
    for (const roleId of assignment.roles) {
      const members = roleUsers.get(roleId) ?? new Set<string>();
      members.add(userId);
      roleUsers.set(roleId, members);
    }
    response.writeHead(204);
    return response.end();
  }
  if (request.method === 'POST' && url.pathname.includes('/revoke-refresh-tokens')) {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end('{}');
  }
  if (request.method === 'POST' && url.pathname === '/dbconnections/change_password') {
    const value: { client_id: string; email: string; connection: string } = JSON.parse(await body(request));
    const matching = value.client_id === gatewayClientId && [...users.values()].some(user =>
      user.email.toLowerCase() === value.email.toLowerCase() &&
      user.identities.some(identity => identity.connection === value.connection));
    response.writeHead(matching ? 200 : 400, { 'content-type': 'text/plain' });
    return response.end(matching ? 'password-change email queued' : 'unknown user');
  }
  if (request.method === 'GET' && url.pathname === '/logout') {
    const sessionId = url.searchParams.get('logout_hint');
    const state = url.searchParams.get('state');
    if (sessionId === null || state === null ||
        !isValidLogoutRequest(url, gatewayClientId, issuedSessionIds, signedOutRedirectUri)) {
      response.writeHead(400);
      return response.end('Invalid OIDC end-session request');
    }
    const destination = new URL(signedOutRedirectUri);
    issuedSessionIds.delete(sessionId);
    destination.searchParams.set('state', state);
    response.writeHead(302, { location: destination.toString() });
    return response.end();
  }
  response.writeHead(404);
  response.end();
});

server.listen(8080, '0.0.0.0');
