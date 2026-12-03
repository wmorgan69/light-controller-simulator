#!/usr/bin/env python3
import argparse
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
import getpass
import json
import math
import os
import re
import signal
import sys
import time
import warnings
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

if os.name == "posix":
    import termios


PERMISSIONS = (
    "telemetry:read", "simulator:read", "simulator:mutate", "building:edit",
    "accounts:admin", "sessions:revoke", "buildings:create", "accounts:invite",
)
MANAGEMENT_SCOPES = (
    "read:users", "create:users", "update:users", "read:roles",
    "read:role_members", "create:role_members",
)
APP_NAMES = {
    "gateway": "Devices Local Gateway",
    "management": "Devices Local Accounts Management",
    "revocation": "Devices Local Session Revocation",
    "instrumentation": "Devices Local Instrumentation",
    "building_invitation": "Devices Local Building Invitations",
}


class SetupError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def rate_limit_delay(headers, attempt):
    headers = headers or {}
    delays = [2 ** attempt]
    retry_after = headers.get("Retry-After")
    if retry_after:
        if re.fullmatch(r"[0-9]+", retry_after):
            delays.append(int(retry_after) if len(retry_after) <= 12 else 61)
        else:
            try:
                date = parsedate_to_datetime(retry_after)
                if date.tzinfo is not None:
                    delays.append(math.ceil(date.timestamp() - time.time()))
            except (TypeError, ValueError, OverflowError):
                pass
    reset = headers.get("X-RateLimit-Reset", "")
    if re.fullmatch(r"[0-9]+", reset):
        delays.append(math.ceil(int(reset) - time.time()) + 1 if len(reset) <= 12 else 61)
    return max(delays)


class Auth0:
    def __init__(self, domain, token):
        self.base = f"https://{domain}/api/v2"
        self.token = token
        self.opener = build_opener(NoRedirect)

    def request(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        request = Request(
            self.base + path, data=data, method=method,
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
        )
        for attempt in range(6):
            try:
                with self.opener.open(request, timeout=30) as response:
                    content = response.read()
                break
            except HTTPError as error:
                try:
                    if error.code == 429:
                        delay = rate_limit_delay(error.headers, attempt)
                        if attempt < 5 and delay <= 60:
                            print(f"Auth0 rate limit reached; retrying in {delay} seconds.", file=sys.stderr)
                        else:
                            raise SetupError(
                                f"Auth0 {method} {path.split('?')[0]} failed (HTTP 429); "
                                "rate limit retry limit or maximum wait exceeded. Check tenant rate limits before rerunning."
                            ) from None
                    elif error.code == 400:
                        try:
                            details = json.loads(error.read(4096))
                        except (ValueError, UnicodeDecodeError, OSError, RecursionError):
                            details = None
                        if isinstance(details, dict) and details.get("errorCode") == "Bearer":
                            raise SetupError(
                                "Auth0 rejected the authentication header. Copy the Management API access token "
                                "from API Explorer, not a client ID, client secret, or full HTTP header."
                            ) from None
                        if method == "POST" and path.split("?")[0] == "/users":
                            if isinstance(details, dict) and details.get("errorCode") == "PasswordStrengthError":
                                raise SetupError(
                                    "Auth0 rejected the password (HTTP 400). Check the database connection's password policy."
                                ) from None
                            raise SetupError(
                                "Auth0 rejected user creation (HTTP 400). Check the database connection and its "
                                "password policy; inspect Auth0 tenant logs for the specific reason."
                            ) from None
                        raise SetupError(f"Auth0 {method} {path.split('?')[0]} failed (HTTP {error.code}).") from None
                    else:
                        raise SetupError(f"Auth0 {method} {path.split('?')[0]} failed (HTTP {error.code}).") from None
                finally:
                    error.close()
                time.sleep(delay)
            except (URLError, TimeoutError, OSError):
                raise SetupError(f"Auth0 {method} {path.split('?')[0]} failed to connect.") from None
        if not content:
            return None
        try:
            return json.loads(content)
        except (ValueError, UnicodeDecodeError):
            raise SetupError(f"Auth0 {method} {path.split('?')[0]} returned invalid JSON.") from None

    def list_all(self, path, **filters):
        results = []
        for page in range(100):
            query = urlencode({**filters, "page": page, "per_page": 100})
            items = self.request("GET", f"{path}?{query}")
            if not isinstance(items, list):
                raise SetupError(f"Auth0 returned an unexpected list for {path}.")
            results.extend(items)
            if len(items) < 100:
                return results
        raise SetupError(f"Too many results for {path}; setup stopped without assuming the list is complete.")


def one(items, field, value, label):
    matches = [item for item in items if item.get(field) == value]
    if len(matches) > 1:
        raise SetupError(f"Multiple {label} entries match {value!r}; resolve the ambiguity before retrying.")
    return matches[0] if matches else None


def require_id(item, key, label):
    value = item.get(key)
    if not isinstance(value, str) or not value:
        raise SetupError(f"Auth0 did not return {key} for {label}.")
    return value


def path_id(value):
    return quote(value, safe="")


def ensure_client(api, clients, name, app_type, settings=None):
    existing = one(clients, "name", name, "application")
    if existing:
        client_id = require_id(existing, "client_id", name)
        client = api.request("GET", f"/clients/{path_id(client_id)}")
        if client.get("app_type") != app_type:
            raise SetupError(f"Existing application {name!r} has the wrong type.")
        if settings:
            merged = dict(settings)
            for key in ("callbacks", "allowed_logout_urls", "web_origins"):
                if key in settings:
                    merged[key] = list(dict.fromkeys((client.get(key) or []) + settings[key]))
            api.request("PATCH", f"/clients/{path_id(client_id)}", merged)
    else:
        body = {"name": name, "app_type": app_type, "is_first_party": True}
        body.update(settings or {})
        client = api.request("POST", "/clients", body)
        client_id = require_id(client, "client_id", name)
    client = api.request("GET", f"/clients/{path_id(client_id)}?fields=client_id,client_secret&include_fields=true")
    secret = require_id(client, "client_secret", name)
    return client_id, secret


def ensure_grant(api, client_id, audience, scopes):
    grants = api.list_all("/client-grants", client_id=client_id, audience=audience)
    grants = [grant for grant in grants if grant.get("client_id") == client_id and grant.get("audience") == audience]
    if len(grants) > 1:
        raise SetupError("Multiple matching client grants exist; resolve them before retrying.")
    if grants:
        grant = grants[0]
        if grant.get("allow_all_scopes") or set(grant.get("scope") or []) != set(scopes):
            raise SetupError("An existing client grant has different permissions; review it before retrying.")
        return
    api.request("POST", "/client-grants", {"client_id": client_id, "audience": audience, "scope": list(scopes)})


def provision(api, domain, audience, connection_name, port, adopt_existing=False):
    clients = api.list_all("/clients")
    resources = api.list_all("/resource-servers")
    roles = api.list_all("/roles")
    connections = api.list_all("/connections", strategy="auth0")
    connection = one(connections, "name", connection_name, "database connection")
    if not connection:
        raise SetupError(f"Database connection {connection_name!r} not found.")
    connection_id = require_id(connection, "id", connection_name)
    resource = one(resources, "identifier", audience, "API")
    if resource and resource.get("name") != "Devices Local API":
        raise SetupError("The API identifier is already used by another API; choose a different audience.")
    existing_clients = [one(clients, "name", name, "application") for name in APP_NAMES.values()]
    role = one(roles, "name", "Devices Local Administrator", "role")
    creator_role = one(roles, "name", "Building Creator", "role")
    if not adopt_existing and (resource or role or creator_role or any(existing_clients)):
        raise SetupError("Matching resources already exist; review them and use --adopt-existing to reuse them.")
    if creator_role:
        creator_id = require_id(creator_role, "id", "Building Creator role")
        creator_permissions = api.list_all(f"/roles/{path_id(creator_id)}/permissions")
        if (len(creator_permissions) != 1 or
                not isinstance(creator_permissions[0], dict) or
                creator_permissions[0].get("resource_server_identifier") != audience or
                creator_permissions[0].get("permission_name") != "buildings:create"):
            raise SetupError("The existing Building Creator role has different permissions; review it before retrying.")
    existing_scopes = resource.get("scopes") if resource else []
    if not isinstance(existing_scopes, list) or not all(isinstance(scope, dict) for scope in existing_scopes):
        raise SetupError("Auth0 returned invalid API scopes.")
    existing_scope_values = {scope.get("value") for scope in existing_scopes}
    if resource and (resource.get("enforce_policies") is not True or
                     resource.get("token_dialect") != "access_token_authz" or
                     resource.get("allow_offline_access") is not True or
                     resource.get("signing_alg") != "RS256" or
                     not set(PERMISSIONS).issubset(existing_scope_values)):
        raise SetupError(
            "The existing API lacks required permissions or security settings; review direct and role "
            "assignments and configure the API separately before retrying."
        )
    if role:
        role_id = require_id(role, "id", "administrator role")
        role_permissions = api.list_all(f"/roles/{path_id(role_id)}/permissions")
        has_admin = any(item.get("resource_server_identifier") == audience and
                        item.get("permission_name") == "accounts:admin" for item in role_permissions)
        if not has_admin and api.list_all(f"/roles/{path_id(role_id)}/users"):
            raise SetupError("The existing administrator role has members; review them before adding accounts:admin.")

    scopes = [{"value": value, "description": value} for value in PERMISSIONS]
    if not resource:
        api.request("POST", "/resource-servers", {
            "name": "Devices Local API", "identifier": audience, "signing_alg": "RS256",
            "scopes": scopes, "enforce_policies": True, "token_dialect": "access_token_authz",
            "allow_offline_access": True,
        })

    if not role:
        role = api.request("POST", "/roles", {
            "name": "Devices Local Administrator", "description": "Local accounts administrator",
        })
    role_id = require_id(role, "id", "administrator role")
    role_permissions = api.list_all(f"/roles/{path_id(role_id)}/permissions")
    if not any(item.get("resource_server_identifier") == audience and
               item.get("permission_name") == "accounts:admin" for item in role_permissions):
        api.request("POST", f"/roles/{path_id(role_id)}/permissions", {
            "permissions": [{"resource_server_identifier": audience, "permission_name": "accounts:admin"}],
        })

    if not creator_role:
        creator_role = api.request("POST", "/roles", {
            "name": "Building Creator", "description": "Create local buildings",
        })
        creator_id = require_id(creator_role, "id", "Building Creator role")
        if api.list_all(f"/roles/{path_id(creator_id)}/users"):
            raise SetupError("The new Building Creator role has members; review them before adding buildings:create.")
        api.request("POST", f"/roles/{path_id(creator_id)}/permissions", {
            "permissions": [{"resource_server_identifier": audience, "permission_name": "buildings:create"}],
        })

    origin = f"http://localhost:{port}"
    gateway_settings = {
        "callbacks": [origin + "/auth/callback"],
        "allowed_logout_urls": [origin + "/auth/signed-out"],
        "web_origins": [origin],
        "grant_types": ["authorization_code", "refresh_token"],
        "refresh_token": {"rotation_type": "rotating", "expiration_type": "expiring"},
        "oidc_conformant": True, "token_endpoint_auth_method": "client_secret_post",
    }
    machine_settings = {"grant_types": ["client_credentials"], "token_endpoint_auth_method": "client_secret_post"}
    gateway_id, gateway_secret = ensure_client(api, clients, APP_NAMES["gateway"], "regular_web", gateway_settings)
    management_id, management_secret = ensure_client(api, clients, APP_NAMES["management"], "non_interactive", machine_settings)
    revocation_id, revocation_secret = ensure_client(api, clients, APP_NAMES["revocation"], "non_interactive", machine_settings)
    instrumentation_id, instrumentation_secret = ensure_client(api, clients, APP_NAMES["instrumentation"], "non_interactive", machine_settings)
    invitation_id, invitation_secret = ensure_client(api, clients, APP_NAMES["building_invitation"], "non_interactive", machine_settings)
    management_audience = f"https://{domain}/api/v2/"
    ensure_grant(api, management_id, management_audience, MANAGEMENT_SCOPES)
    ensure_grant(api, revocation_id, audience, ("sessions:revoke",))
    ensure_grant(api, instrumentation_id, audience, ("simulator:read",))
    ensure_grant(api, invitation_id, audience, ("accounts:invite",))

    api.request("PATCH", f"/connections/{path_id(connection_id)}/clients", [
        {"client_id": gateway_id, "status": True},
        {"client_id": management_id, "status": True},
    ])

    return {
        "AUTH0_DOMAIN": domain, "AUTH0_AUDIENCE": audience,
        "AUTH0_CLIENT_ID": gateway_id, "AUTH0_CLIENT_SECRET": gateway_secret,
        "AUTH0_MANAGEMENT_CLIENT_ID": management_id, "AUTH0_MANAGEMENT_CLIENT_SECRET": management_secret,
        "AUTH0_MANAGEMENT_AUDIENCE": management_audience,
        "AUTH0_DATABASE_CONNECTION": connection_name, "AUTH0_ADMIN_ROLE_ID": role_id,
        "AUTH0_BUILDING_CREATOR_ROLE_ID": creator_id,
        "AUTH0_REVOCATION_CLIENT_ID": revocation_id, "AUTH0_REVOCATION_CLIENT_SECRET": revocation_secret,
        "AUTH0_INSTRUMENTATION_CLIENT_ID": instrumentation_id,
        "AUTH0_INSTRUMENTATION_CLIENT_SECRET": instrumentation_secret,
        "AUTH0_BUILDING_INVITATION_CLIENT_ID": invitation_id,
        "AUTH0_BUILDING_INVITATION_CLIENT_SECRET": invitation_secret,
    }


def dotenv_value(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9._~:/?@!%&*+=,;()\-]+", value):
        raise SetupError("An Auth0 value cannot be safely printed unquoted in a .env file.")
    return value


def valid_domain(value):
    return bool(re.fullmatch(
        r"[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.auth0\.com",
        value, re.IGNORECASE))


@contextmanager
def hidden_input_mode():
    if os.name != "posix":
        yield
        return
    try:
        fd = os.open("/dev/tty", os.O_RDWR)
    except OSError:
        raise SetupError("A terminal is required for hidden token input") from None
    handlers = {}
    original = None
    restoring = False
    pending_signal = None
    try:
        def terminate(signum, frame):
            nonlocal restoring, pending_signal
            if restoring:
                pending_signal = signum
                return
            restoring = True
            if signum == signal.SIGINT:
                raise KeyboardInterrupt
            raise SystemExit(128 + signum)

        try:
            for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
                handlers[signum] = signal.signal(signum, terminate)
            try:
                original = termios.tcgetattr(fd)
            except (termios.error, OSError):
                raise SetupError("Could not read terminal settings for hidden token input") from None
            settings = list(original)
            settings[6] = list(original[6])
            settings[3] &= ~(termios.ECHO | termios.ICANON)
            settings[6][termios.VMIN] = 1
            settings[6][termios.VTIME] = 0
            try:
                termios.tcsetattr(fd, termios.TCSANOW, settings)
            except (termios.error, OSError):
                raise SetupError("Could not enable hidden token input") from None
            yield
        finally:
            restoring = True
    finally:
        try:
            if original is not None:
                try:
                    termios.tcsetattr(fd, termios.TCSANOW, original)
                except (termios.error, OSError):
                    raise SetupError("Could not restore terminal settings") from None
        finally:
            try:
                for signum, handler in handlers.items():
                    signal.signal(signum, handler)
            finally:
                os.close(fd)
        if pending_signal is not None:
            if pending_signal == signal.SIGINT:
                raise KeyboardInterrupt
            raise SystemExit(128 + pending_signal)


def read_management_token():
    with hidden_input_mode(), warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        token = getpass.getpass("Auth0 Management API token (input hidden): ").strip()
    if token.startswith("\x1b[200~") and token.endswith("\x1b[201~"):
        token = token[6:-6].strip()
    token = re.sub(r"^Bearer[ \t]+", "", token, flags=re.IGNORECASE)
    if not re.fullmatch(r"[A-Za-z0-9._~+/\-=]+", token):
        raise SetupError("Paste only the Management API access token, without quotes or HTTP header text.")
    return token


def main():
    parser = argparse.ArgumentParser(description="Provision Auth0 resources for local development.")
    parser.add_argument("--domain", required=True, help="Auth0 tenant hostname ending in .auth0.com")
    parser.add_argument("--audience", default="https://devices-api.example")
    parser.add_argument("--connection", default="Username-Password-Authentication")
    parser.add_argument("--port", type=int, default=5080)
    parser.add_argument("--adopt-existing", action="store_true",
                        help="allow updating existing matching development resources after reviewing them")
    args = parser.parse_args()
    if not valid_domain(args.domain):
        parser.error("--domain must be an Auth0 tenant hostname ending in .auth0.com, without a scheme or path")
    if not args.audience or any(char in args.audience for char in "\r\n\0"):
        parser.error("--audience must be a non-empty single-line identifier")
    if not args.connection or any(char in args.connection for char in "\r\n\0"):
        parser.error("--connection must be a non-empty single-line connection name")
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    try:
        token = read_management_token()
        print("Provisioning Auth0 development resources; existing dedicated resources may be updated.", file=sys.stderr)
        values = provision(Auth0(args.domain, token), args.domain, args.audience, args.connection, args.port,
                           args.adopt_existing)
        output = [f"{key}={dotenv_value(value)}" for key, value in values.items()]
        print("The following output contains secrets. Copy it privately to .env; never commit or share it.", file=sys.stderr)
        print("\n".join(output))
        print("Complete the manual MFA, login Action, email and administrator steps in the development guide.", file=sys.stderr)
    except (SetupError, EOFError, KeyboardInterrupt, getpass.GetPassWarning) as error:
        message = str(error or "input cancelled").rstrip(".")
        print(f"Auth0 setup failed: {message}. No .env values were printed; rerun after resolving the error.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
