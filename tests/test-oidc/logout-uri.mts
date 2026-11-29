export function getSignedOutRedirectUri(callbackUri: string): string {
  const uri = new URL(callbackUri);
  uri.pathname = '/auth/signed-out';
  uri.search = '';
  uri.hash = '';
  return uri.toString();
}

export function isValidLogoutRequest(
  url: URL,
  clientId: string,
  issuedSessionIds: ReadonlySet<string>,
  signedOutRedirectUri: string
): boolean {
  const sessionId = url.searchParams.get('logout_hint');
  return url.searchParams.get('client_id') === clientId &&
    !!sessionId && issuedSessionIds.has(sessionId) &&
    !url.searchParams.has('id_token_hint') &&
    !url.searchParams.has('access_token') &&
    !url.searchParams.has('refresh_token') &&
    url.searchParams.get('post_logout_redirect_uri') === signedOutRedirectUri &&
    url.searchParams.has('state');
}
