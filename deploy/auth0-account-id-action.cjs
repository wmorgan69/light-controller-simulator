// Add this as a separate post-login Action without replacing the MFA and email-verification Action.
exports.onExecutePostLogin = async (event, api) => {
  const accountId = event.user.app_metadata?.user_account_id;
  if (typeof accountId === 'string' && accountId.length > 0) {
    api.accessToken.setCustomClaim('https://devices.example/user_account_id', accountId);
  }
  if (typeof event.user.email === 'string' && event.user.email.length > 0 &&
      typeof event.user.email_verified === 'boolean') {
    api.accessToken.setCustomClaim('https://devices.example/email', event.user.email);
    api.accessToken.setCustomClaim('https://devices.example/email_verified', event.user.email_verified);
  }
};
