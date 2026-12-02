const MFA_ACR = 'http://schemas.openid.net/pape/policies/2007/06/multi-factor';
const MFA_CLAIM = 'https://devices.example/mfa_required';
const MFA_AUTHENTICATED_CLAIM = 'https://devices.example/mfa_authenticated';

exports.onExecutePostLogin = async (event, api) => {
  const gatewayId = event.secrets?.DEVICES_GATEWAY_CLIENT_ID;
  if (typeof gatewayId !== 'string' || gatewayId.trim() === '') {
    api.access.deny('The MFA Action is missing its gateway client configuration.');
    return;
  }
  if (event.client?.client_id !== gatewayId) return;

  let privilegedRoles;
  try {
    privilegedRoles = JSON.parse(event.secrets?.DEVICES_MFA_ROLES ?? '');
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    api.access.deny('The MFA Action has invalid privileged role configuration.');
    return;
  }
  if (!Array.isArray(privilegedRoles) || privilegedRoles.length === 0 ||
      !privilegedRoles.every(role => typeof role === 'string' && role.trim() === role && role.length > 0)) {
    api.access.deny('The MFA Action has invalid privileged role configuration.');
    return;
  }

  const roles = event.authorization?.roles;
  if (roles != null && (!Array.isArray(roles) || !roles.every(role => typeof role === 'string'))) {
    api.access.deny('The MFA Action received invalid role information.');
    return;
  }
  const privileged = roles?.some(role => privilegedRoles.includes(role)) ?? false;
  const protocol = event.transaction?.protocol;
  if (protocol === 'oauth2-refresh-token') {
    api.access.deny('Sign in again to continue.');
    return;
  }
  if (protocol !== 'oidc-basic-profile') {
    api.access.deny('The MFA Action received an unsupported authentication flow.');
    return;
  }

  const stepUp = Array.isArray(event.transaction.acr_values) &&
    event.transaction.acr_values.some(acr => acr === MFA_ACR);
  const methods = event.authentication?.methods;
  const completedMfa = Array.isArray(methods) &&
    methods.some(method => method != null && typeof method === 'object' && method.name === 'mfa');
  if (privileged || stepUp) {
    if (!completedMfa) {
      api.multifactor.enable('any', { allowRememberBrowser: false });
    }
    api.accessToken.setCustomClaim(MFA_CLAIM, true);
  }
  // An enabled challenge is deferred until the end of the flow; tokens require its completion.
  if (completedMfa || privileged || stepUp) {
    api.accessToken.setCustomClaim(MFA_AUTHENTICATED_CLAIM, true);
  }
};
