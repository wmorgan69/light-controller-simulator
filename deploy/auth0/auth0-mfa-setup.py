#!/usr/bin/env python3
import argparse
import getpass
import importlib.util
import json
from pathlib import Path
import sys
import time
from urllib.parse import urlencode


sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("auth0_setup", Path(__file__).with_name("auth0-dev-setup.py"))
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)

ACTION_NAME = "Devices Local MFA"
ACCOUNT_ACTION_NAME = "Devices Local Account ID"
BINDINGS = "/actions/triggers/post-login/bindings"


def action_list(api, path, key):
    results = []
    for page in range(100):
        response = api.request("GET", f"{path}?{urlencode({'page': page, 'per_page': 20})}")
        if not isinstance(response, dict) or not isinstance(response.get(key), list):
            raise setup.SetupError(f"Auth0 returned an unexpected {key} response")
        items = response[key]
        if not all(isinstance(item, dict) for item in items):
            raise setup.SetupError(f"Auth0 returned invalid {key}")
        results.extend(items)
        if len(items) < 20:
            return results
    raise setup.SetupError(f"Too many {key}; cannot safely inspect the entire list")


def validate_bindings(bindings, account_action_id):
    action_ids = []
    found_account = False
    ids = set()
    for binding in bindings:
        binding_id = setup.require_id(binding, "id", "login binding")
        action = binding.get("action")
        if not isinstance(action, dict):
            raise setup.SetupError("Auth0 returned a login binding without an action")
        action_id = setup.require_id(action, "id", "login action")
        if binding_id in ids:
            raise setup.SetupError("Auth0 returned duplicate login bindings")
        ids.add(binding_id)
        found_account |= action_id == account_action_id
        action_ids.append(action_id)
    if account_action_id is not None and not found_account:
        raise setup.SetupError("The specified account-ID Action is not bound to the Login flow")
    return action_ids


def privileged_role_names(api, audience):
    names = []
    roles = api.list_all("/roles")
    for role in roles:
        if not isinstance(role, dict):
            raise setup.SetupError("Auth0 returned an invalid role")
        role_id = setup.require_id(role, "id", "role")
        permissions = api.list_all(f"/roles/{setup.path_id(role_id)}/permissions")
        if not all(isinstance(item, dict) for item in permissions):
            raise setup.SetupError("Auth0 returned invalid role permissions")
        if any(item.get("resource_server_identifier") == audience and
               item.get("permission_name") in ("accounts:admin", "building:edit") for item in permissions):
            name = setup.require_id(role, "name", "privileged role")
            if name.strip() != name:
                raise setup.SetupError("A privileged role name contains leading or trailing whitespace")
            names.append(name)
    if not names or len(set(names)) != len(names):
        raise setup.SetupError("No privileged roles found, or privileged role names are ambiguous")
    return sorted(names)


def wait_for(api, action_id, name, deployed):
    path = f"/actions/actions/{setup.path_id(action_id)}"
    for attempt in range(60):
        action = api.request("GET", path)
        if not isinstance(action, dict):
            raise setup.SetupError("Auth0 returned an invalid Action response")
        if action.get("status") == "failed":
            raise setup.SetupError(f"Auth0 could not build {name}; inspect it in the dashboard")
        if deployed:
            version = action.get("deployed_version")
            if action.get("all_changes_deployed") is True and isinstance(version, dict) and version.get("deployed") is True:
                return action
        elif action.get("status") == "built":
            return action
        if attempt < 59:
            time.sleep(1)
    raise setup.SetupError(f"Timed out waiting for {name}; inspect its status before retrying")


def create_and_deploy(api, name, code, secrets=None):
    body = {"name": name, "supported_triggers": [{"id": "post-login"}], "code": code}
    if secrets is not None:
        body["secrets"] = secrets
    created = api.request("POST", "/actions/actions", body)
    if not isinstance(created, dict):
        raise setup.SetupError("Auth0 returned an invalid Action creation response")
    action_id = setup.require_id(created, "id", name)
    wait_for(api, action_id, name, False)
    api.request("POST", f"/actions/actions/{setup.path_id(action_id)}/deploy")
    wait_for(api, action_id, name, True)
    return action_id


def configure(api, audience, account_action_id, code, account_code=None):
    clients = api.list_all("/clients")
    gateway = setup.one(clients, "name", setup.APP_NAMES["gateway"], "gateway application")
    if not gateway or gateway.get("app_type") != "regular_web":
        raise setup.SetupError("The Devices Local Gateway regular web application was not found")
    gateway_id = setup.require_id(gateway, "client_id", "gateway application")
    roles = privileged_role_names(api, audience)
    roles_json = json.dumps(roles, ensure_ascii=True)
    if len(roles_json) > 4096:
        raise setup.SetupError("The privileged role list exceeds the Auth0 Action secret limit")
    bindings = action_list(api, BINDINGS, "bindings")
    original_ids = validate_bindings(bindings, account_action_id)
    if len(bindings) + (1 if account_action_id else 2) > 20:
        raise setup.SetupError("The Login flow has insufficient room for the required Actions")
    actions = action_list(api, "/actions/actions", "actions")
    if setup.one(actions, "name", ACTION_NAME, "Action"):
        raise setup.SetupError("An Action named Devices Local MFA already exists; inspect it before proceeding")
    if account_action_id is None:
        if not account_code:
            raise setup.SetupError("Account-ID Action code is missing")
        if setup.one(actions, "name", ACCOUNT_ACTION_NAME, "Action"):
            raise setup.SetupError("An Action named Devices Local Account ID already exists; inspect it before proceeding")
    policies = api.request("GET", "/guardian/policies")
    if not isinstance(policies, list) or not all(isinstance(item, str) for item in policies):
        raise setup.SetupError("Auth0 returned invalid MFA policies")
    factor = api.request("PUT", "/guardian/factors/otp", {"enabled": True})
    if not isinstance(factor, dict) or factor.get("enabled") is not True:
        raise setup.SetupError("Auth0 did not confirm that OTP was enabled")
    created_account = account_action_id is None
    if created_account:
        account_action_id = create_and_deploy(api, ACCOUNT_ACTION_NAME, account_code, [
            {"name": "DEVICES_GATEWAY_CLIENT_ID", "value": gateway_id},
            {"name": "DEVICES_API_AUDIENCE", "value": audience},
        ])
    action_id = create_and_deploy(api, ACTION_NAME, code, [
        {"name": "DEVICES_GATEWAY_CLIENT_ID", "value": gateway_id},
        {"name": "DEVICES_MFA_ROLES", "value": roles_json},
    ])
    if created_account:
        print("In Auth0 Actions > Triggers > Post Login, attach Devices Local Account ID, then Devices Local MFA.")
    else:
        print("In Auth0 Actions > Triggers > Post Login, attach Devices Local MFA last, after the account-ID Action.")
    print("Keep all existing Actions in their current order and apply the flow.")
    if input("Type ATTACHED after applying the flow: ") != "ATTACHED":
        raise setup.SetupError("Login flow attachment was not confirmed")
    current = action_list(api, BINDINGS, "bindings")
    action_ids = validate_bindings(current, account_action_id)
    expected_ids = original_ids + ([account_action_id] if created_account else []) + [action_id]
    if action_ids != expected_ids:
        raise setup.SetupError("The Login flow does not match the requested order; inspect it immediately")
    return policies


def update_existing(api, account_action_id, code):
    actions = action_list(api, "/actions/actions", "actions")
    action = setup.one(actions, "name", ACTION_NAME, "Action")
    if not action:
        raise setup.SetupError("Devices Local MFA was not found; use initial setup instead")
    action_id = setup.require_id(action, "id", ACTION_NAME)
    if account_action_id is None:
        account = setup.one(actions, "name", ACCOUNT_ACTION_NAME, "Action")
        if not account:
            raise setup.SetupError("Account-ID Action was not found; specify --account-action-id")
        account_action_id = setup.require_id(account, "id", ACCOUNT_ACTION_NAME)
    bindings = action_list(api, BINDINGS, "bindings")
    original_ids = validate_bindings(bindings, account_action_id)
    if (account_action_id == action_id or original_ids.count(account_action_id) != 1 or
            original_ids.count(action_id) != 1 or original_ids[-1:] != [action_id]):
        raise setup.SetupError("The MFA Action must be bound exactly once, last, after the account-ID Action")
    path = f"/actions/actions/{setup.path_id(action_id)}"
    existing = api.request("GET", path)
    if not isinstance(existing, dict):
        raise setup.SetupError("Auth0 returned an invalid MFA Action response")
    if existing.get("all_changes_deployed") is not True:
        raise setup.SetupError("The MFA Action has undeployed changes; inspect them before updating")
    triggers = existing.get("supported_triggers")
    if not isinstance(triggers, list) or not any(
            isinstance(trigger, dict) and trigger.get("id") == "post-login" for trigger in triggers):
        raise setup.SetupError("The MFA Action does not support the Post Login trigger")
    secrets = existing.get("secrets")
    required_secrets = {"DEVICES_GATEWAY_CLIENT_ID", "DEVICES_MFA_ROLES"}
    if not isinstance(secrets, list) or not required_secrets.issubset(
            {secret.get("name") for secret in secrets if isinstance(secret, dict) and
             isinstance(secret.get("name"), str)}):
        raise setup.SetupError("The MFA Action is missing required secret configuration; inspect it before updating")
    api.request("PATCH", path, {"code": code})
    built = wait_for(api, action_id, ACTION_NAME, False)
    if built.get("code") != code:
        raise setup.SetupError("The MFA Action code changed during the update; deployment stopped")
    deployed = api.request("POST", f"{path}/deploy")
    if not isinstance(deployed, dict):
        raise setup.SetupError("Auth0 returned an invalid MFA deployment response")
    version_id = setup.require_id(deployed, "id", "MFA deployment")
    current = wait_for(api, action_id, ACTION_NAME, True)
    if current.get("code") != code or current["deployed_version"].get("id") != version_id:
        raise setup.SetupError("The deployed MFA Action does not match this update; inspect it immediately")
    current_bindings = action_list(api, BINDINGS, "bindings")
    current_ids = validate_bindings(current_bindings, account_action_id)
    if current_ids != original_ids or [item["id"] for item in current_bindings] != [item["id"] for item in bindings]:
        raise setup.SetupError("The Login flow changed during the update; inspect it immediately")


def main():
    parser = argparse.ArgumentParser(description="Configure a development Auth0 tenant's MFA Action.")
    parser.add_argument("--domain", required=True, help="Auth0 tenant hostname ending in .auth0.com")
    parser.add_argument("--account-action-id", help="reuse an existing bound account-ID Action by its ID")
    parser.add_argument("--audience", default="https://devices-api.example", help="API audience for initial setup")
    parser.add_argument("--update-existing", action="store_true",
                        help="update and deploy only the existing MFA Action code, preserving its settings and flow")
    args = parser.parse_args()
    if not setup.valid_domain(args.domain):
        parser.error("--domain must be an Auth0 tenant hostname ending in .auth0.com")
    if args.account_action_id is not None and (
            not args.account_action_id or any(char.isspace() or char in "/?#" for char in args.account_action_id)):
        parser.error("--account-action-id must be a single Action ID")
    if not args.audience or any(char in args.audience for char in "\r\n\0"):
        parser.error("--audience must be a non-empty single-line identifier")
    try:
        code = Path(__file__).with_name("auth0-mfa-action.cjs").read_text(encoding="utf-8")
        if args.update_existing:
            print(f"This replaces and deploys Devices Local MFA code in {args.domain}. Use a development tenant only.")
            print("Existing Action secrets, settings, Login bindings and tenant MFA policies are preserved.")
            print("Avoid concurrent tenant changes. The Action affects every application using the Login flow.")
            if input(f"Type UPDATE {args.domain} to confirm: ") != f"UPDATE {args.domain}":
                raise setup.SetupError("MFA update was not confirmed")
            token = setup.read_management_token()
            update_existing(setup.Auth0(args.domain, token), args.account_action_id, code)
            print("MFA Action code was deployed and the existing Login flow was verified.")
            print("Sign out and sign in again, then verify API MFA capabilities and a protected save.")
            return 0
        account_code = Path(__file__).with_name("auth0-account-id-action.cjs").read_text(encoding="utf-8")
        print(f"This creates Auth0 Actions and enables OTP in {args.domain}. Use a development tenant only.")
        print("You must attach the Actions to the Login flow manually when prompted.")
        print("It denies gateway refreshes and affects every application using the Login flow.")
        if input(f"Type CONFIGURE {args.domain} to confirm: ") != f"CONFIGURE {args.domain}":
            raise setup.SetupError("MFA setup was not confirmed")
        token = setup.read_management_token()
        policies = configure(setup.Auth0(args.domain, token), args.audience, args.account_action_id,
                             code, account_code)
        print("OTP and the MFA Action are configured. Existing Login Actions remain before it.")
        if policies:
            print("The existing tenant-wide MFA policy was preserved; it may prompt other users.")
        print("Verify role assignment, sign-in, MFA, denied refresh and editor access in the development tenant.")
    except (setup.SetupError, EOFError, KeyboardInterrupt, getpass.GetPassWarning, OSError) as error:
        message = str(error or "input cancelled").rstrip(".")
        operation = "update" if args.update_existing else "setup"
        print(f"Auth0 MFA {operation} failed: {message}. Changes may be partial; inspect the tenant before retrying.",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
