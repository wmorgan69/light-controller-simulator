#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $- == *x* ]]; then
    printf '%s\n' "Refusing to run with shell tracing enabled." >&2
    exit 2
fi

usage() {
    printf '%s\n' "Usage: deploy/kubernetes/init-secrets.sh /absolute/linux/path/secrets.env [--auth0-env-file /path/.env|/path/auth0-source.env]"
    printf '%s\n' "Creates independent Kubernetes database/MQTT/ingress credentials."
    printf '%s\n' "Compose Auth0 import is opt-in; only allow-listed Auth0 values are copied."
}

destination="${1:-}"
if [[ -z "$destination" || "$destination" == --help ]]; then
    usage
    [[ "$destination" == --help ]] && exit 0
    exit 2
fi
shift

auth0_env_file=""
while (($#)); do
    case "$1" in
        --auth0-env-file)
            (($# >= 2)) || { printf '%s\n' "Missing path after --auth0-env-file." >&2; exit 2; }
            auth0_env_file="$2"
            shift 2
            ;;
        *)
            printf 'Unknown option: %s\n' "$1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

[[ "$destination" == /* ]] || { printf '%s\n' "Use an absolute Linux filesystem path." >&2; exit 2; }
[[ ! -e "$destination" && ! -L "$destination" ]] || { printf '%s\n' "Refusing to overwrite an existing credential file." >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || { printf '%s\n' "openssl is required." >&2; exit 1; }

parent_dir="$(cd -- "$(dirname -- "$destination")" && pwd -P)"
[[ "$parent_dir" != /mnt/[a-zA-Z]/* ]] || { printf '%s\n' "Store secrets on the WSL/Linux filesystem." >&2; exit 1; }
mode="$(stat -c '%a' -- "$parent_dir")"
[[ "$mode" == 700 ]] || { printf '%s\n' "The destination directory must have mode 700." >&2; exit 1; }
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
case "$parent_dir/" in
    "$repo_root/"*) printf '%s\n' "Store secrets outside the repository." >&2; exit 1 ;;
esac

settings_destination="$parent_dir/settings.env"
reuse_settings=false
if [[ -n "$auth0_env_file" ]]; then
    command -v python3 >/dev/null 2>&1 || { printf '%s\n' "python3 is required for the explicit Auth0 import." >&2; exit 1; }
    command -v realpath >/dev/null 2>&1 || { printf '%s\n' "realpath is required for the explicit Auth0 import." >&2; exit 1; }
    command -v cmp >/dev/null 2>&1 || { printf '%s\n' "cmp is required for the explicit Auth0 import." >&2; exit 1; }
    source_name="$(basename -- "$auth0_env_file")"
    [[ "$source_name" == .env || "$source_name" == auth0-source.env ]] ||
        { printf '%s\n' "The explicit Auth0 import source must be named .env or auth0-source.env." >&2; exit 2; }
    [[ -f "$auth0_env_file" && ! -L "$auth0_env_file" ]] ||
        { printf '%s\n' "The explicit .env source must be a regular file, not a symlink." >&2; exit 1; }
    auth0_env_file="$(realpath -e -- "$auth0_env_file")" ||
        { printf '%s\n' "Cannot resolve the explicit .env source." >&2; exit 1; }
    [[ "$auth0_env_file" != /mnt/[a-zA-Z]/* ]] ||
        { printf '%s\n' "The explicit .env source must be on the WSL/Linux filesystem." >&2; exit 1; }
    env_mode="$(stat -c '%a' -- "$auth0_env_file")"
    env_owner="$(stat -c '%u' -- "$auth0_env_file")"
    [[ "$env_owner" == "$(id -u)" && ( "$env_mode" == 400 || "$env_mode" == 600 ) ]] ||
        { printf '%s\n' "The explicit source must be user-owned with mode 400 or 600; for a Windows-mounted .env, make a protected copy on the Linux filesystem rather than changing the source permissions." >&2; exit 1; }
    case "$auth0_env_file" in
        "$repo_root"/*)
            [[ "$auth0_env_file" == "$repo_root/.env" ]] ||
                { printf '%s\n' "Only the ignored repository-root .env may be imported from within the repository." >&2; exit 1; }
            git -C "$repo_root" check-ignore -q -- .env ||
                { printf '%s\n' "Refusing an Auth0 import from a tracked or non-ignored .env." >&2; exit 1; }
            ;;
    esac
    if [[ -e "$settings_destination" || -L "$settings_destination" ]]; then
        [[ -f "$settings_destination" && ! -L "$settings_destination" ]] ||
            { printf '%s\n' "Existing settings.env must be a regular file, not a symlink." >&2; exit 1; }
        settings_mode="$(stat -c '%a' -- "$settings_destination")"
        settings_owner="$(stat -c '%u' -- "$settings_destination")"
        [[ "$settings_owner" == "$(id -u)" && ( "$settings_mode" == 400 || "$settings_mode" == 600 ) ]] ||
            { printf '%s\n' "Existing settings.env must be owned by the current user with mode 400 or 600." >&2; exit 1; }
        reuse_settings=true
    fi
    [[ "$destination" != "$settings_destination" ]] ||
        { printf '%s\n' "The secrets and settings destination paths must differ." >&2; exit 2; }
fi

temporary="$(mktemp "$parent_dir/.devices-kubernetes-secrets.XXXXXXXX")"
settings_temporary=""
auth0_secrets_temporary=""
created_secrets=0
created_settings=0
cleanup() {
    local status=$?
    trap - EXIT
    if ((status != 0)); then
        ((created_secrets == 0)) || rm -f -- "$destination"
        ((created_settings == 0)) || rm -f -- "$settings_destination"
    fi
    [[ -z "$temporary" || ! -e "$temporary" ]] || rm -f -- "$temporary"
    [[ -z "$settings_temporary" || ! -e "$settings_temporary" ]] || rm -f -- "$settings_temporary"
    [[ -z "$auth0_secrets_temporary" || ! -e "$auth0_secrets_temporary" ]] || rm -f -- "$auth0_secrets_temporary"
    exit "$status"
}
trap cleanup EXIT
chmod 600 "$temporary"
umask 077

for key in POSTGRES_PASSWORD CONTROL_DB_PASSWORD CONTROL_MIGRATIONS_DB_PASSWORD \
    TELEMETRY_DB_PASSWORD TELEMETRY_MIGRATIONS_DB_PASSWORD ACCOUNTS_DB_PASSWORD \
    ACCOUNTS_MIGRATIONS_DB_PASSWORD GATEWAY_DB_PASSWORD GATEWAY_MIGRATIONS_DB_PASSWORD \
    MQTT_CONTROL_PASSWORD MQTT_TELEMETRY_PASSWORD; do
    value="$(openssl rand -hex 32)"
    printf '%s=%s\n' "$key" "$value" >> "$temporary"
    unset value
done
value="$(openssl rand -hex 32)"
printf 'DEV_GATEWAY_INGRESS_SECRET=%s\n' "$value" >> "$temporary"
unset value

if [[ -n "$auth0_env_file" ]]; then
    settings_temporary="$(mktemp "$parent_dir/.devices-kubernetes-settings.XXXXXXXX")"
    auth0_secrets_temporary="$(mktemp "$parent_dir/.devices-kubernetes-auth0-secrets.XXXXXXXX")"
    chmod 600 "$settings_temporary" "$auth0_secrets_temporary"
    python3 - "$auth0_env_file" "$settings_temporary" "$auth0_secrets_temporary" <<'PY'
import re
import sys

source, settings_path, secrets_path = sys.argv[1:]
setting_map = {
    "AUTH0_DOMAIN": "Auth0__Domain",
    "AUTH0_AUDIENCE": "Security__Audience",
    "AUTH0_CLIENT_ID": "Auth0__ClientId",
    "AUTH0_MANAGEMENT_CLIENT_ID": "Auth0__ManagementClientId",
    "AUTH0_MANAGEMENT_AUDIENCE": "Auth0__ManagementAudience",
    "AUTH0_DATABASE_CONNECTION": "Auth0__DatabaseConnection",
    "AUTH0_ADMIN_ROLE_ID": "Auth0__AdminRoleId",
    "AUTH0_BUILDING_CREATOR_ROLE_ID": "Auth0__BuildingCreatorRoleId",
    "AUTH0_REVOCATION_CLIENT_ID": "Auth0__SessionRevocationClientId",
    "AUTH0_INSTRUMENTATION_CLIENT_ID": "Auth0__InstrumentationClientId",
    "AUTH0_BUILDING_INVITATION_CLIENT_ID": "Auth0__BuildingInvitationClientId",
}
secret_keys = (
    "AUTH0_CLIENT_SECRET",
    "AUTH0_MANAGEMENT_CLIENT_SECRET",
    "AUTH0_REVOCATION_CLIENT_SECRET",
    "AUTH0_INSTRUMENTATION_CLIENT_SECRET",
    "AUTH0_BUILDING_INVITATION_CLIENT_SECRET",
)
allowed = set(setting_map) | set(secret_keys) | {"BUILDING_LIMIT", "Map__TileUrl", "MAPTILER_API_KEY"}
values = {}

def fail(message):
    raise ValueError(message)

def decode_value(raw, key):
    raw = raw.strip()
    if raw.startswith("'"):
        if len(raw) < 2 or not raw.endswith("'"):
            fail(f"unsupported quoting for {key}")
        value = raw[1:-1].replace("\\'", "'")
    elif raw.startswith('"'):
        if len(raw) < 2 or not raw.endswith('"'):
            fail(f"unsupported quoting for {key}")
        value = raw[1:-1]
        out = []
        index = 0
        while index < len(value):
            char = value[index]
            if char == "\\":
                index += 1
                if index >= len(value) or value[index] not in ('\\', '"', 'n', 'r', 't'):
                    fail(f"unsupported escape in {key}")
                out.append({"n": "\n", "r": "\r", "t": "\t"}.get(value[index], value[index]))
            elif char == "$":
                if index + 1 < len(value) and value[index + 1] == "$":
                    out.append("$")
                    index += 1
                else:
                    fail(f"interpolation is not accepted for {key}")
            else:
                out.append(char)
            index += 1
        value = "".join(out)
    else:
        comment = re.search(r"\s+#", raw)
        if comment:
            raw = raw[:comment.start()]
        value = raw.strip().replace("$$", "$")
        if "$" in value:
            fail(f"interpolation is not accepted for {key}")
    if "\n" in value or "\r" in value or "\x00" in value:
        fail(f"multiline values are not accepted for {key}")
    return value

try:
    with open(source, encoding="utf-8") as file:
        for line in file:
            line = line.rstrip("\n")
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            match = re.fullmatch(r"\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*", line)
            if not match:
                fail("unsupported .env syntax")
            key, raw = match.groups()
            if key not in allowed:
                continue
            if key in values:
                fail(f"duplicate allow-listed key {key}")
            values[key] = decode_value(raw, key)

    required = list(setting_map)
    missing = [key for key in required if not values.get(key)]
    if missing:
        fail("missing or empty allow-listed key(s): " + ", ".join(missing))

    domain = values["AUTH0_DOMAIN"]
    if not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?", domain):
        fail("invalid AUTH0_DOMAIN")
    audience = values["AUTH0_AUDIENCE"]
    if not audience.startswith("https://"):
        fail("AUTH0_AUDIENCE must use HTTPS")
    management_audience = values["AUTH0_MANAGEMENT_AUDIENCE"]
    if management_audience != f"https://{domain}/api/v2/":
        fail("AUTH0_MANAGEMENT_AUDIENCE must match AUTH0_DOMAIN")
    limit = values.get("BUILDING_LIMIT") or "10"
    if not re.fullmatch(r"[1-9][0-9]?", limit) or int(limit) > 10:
        fail("BUILDING_LIMIT must be 1 through 10")
    tile_url = values.get("Map__TileUrl")
    if tile_url is None:
        tile_url = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"

    settings = [
        ("Auth0__Domain", domain),
        ("Security__Authority", f"https://{domain}/"),
        ("Security__Audience", audience),
        ("Auth0__ClientId", values["AUTH0_CLIENT_ID"]),
        ("Auth0__ManagementClientId", values["AUTH0_MANAGEMENT_CLIENT_ID"]),
        ("Auth0__ManagementAudience", management_audience),
        ("Auth0__DatabaseConnection", values["AUTH0_DATABASE_CONNECTION"]),
        ("Auth0__AdminRoleId", values["AUTH0_ADMIN_ROLE_ID"]),
        ("Auth0__BuildingCreatorRoleId", values["AUTH0_BUILDING_CREATOR_ROLE_ID"]),
        ("Auth0__SessionRevocationClientId", values["AUTH0_REVOCATION_CLIENT_ID"]),
        ("Auth0__InstrumentationClientId", values["AUTH0_INSTRUMENTATION_CLIENT_ID"]),
        ("Auth0__BuildingInvitationClientId", values["AUTH0_BUILDING_INVITATION_CLIENT_ID"]),
        ("BuildingControl__MaxBuildings", limit),
        ("Telemetry__MaxBuildings", limit),
        ("Map__TileUrl", tile_url),
    ]
    if values.get("MAPTILER_API_KEY"):
        settings.append(("MAPTILER_API_KEY", values["MAPTILER_API_KEY"]))
    with open(settings_path, "w", encoding="utf-8", newline="\n") as file:
        for key, value in settings:
            file.write(f"{key}={value}\n")
    with open(secrets_path, "w", encoding="utf-8", newline="\n") as file:
        for key in secret_keys:
            value = values.get(key, "")
            if value:
                file.write(f"{key}={value}\n")
except (OSError, UnicodeError, ValueError) as error:
    print(f"init-secrets: {error}", file=sys.stderr)
    raise SystemExit(1)
PY
    chmod 600 "$settings_temporary" "$auth0_secrets_temporary"
    if [[ "$reuse_settings" == true ]]; then
        cmp -s -- "$settings_temporary" "$settings_destination" ||
            { printf '%s\n' "Existing settings.env conflicts with the explicit allow-listed import; refusing to overwrite it." >&2; exit 1; }
        rm -f -- "$settings_temporary"
        settings_temporary=""
    fi
    for key in AUTH0_CLIENT_SECRET AUTH0_MANAGEMENT_CLIENT_SECRET AUTH0_REVOCATION_CLIENT_SECRET \
        AUTH0_INSTRUMENTATION_CLIENT_SECRET AUTH0_BUILDING_INVITATION_CLIENT_SECRET; do
        if grep -q "^${key}=" "$auth0_secrets_temporary"; then continue; fi
        printf 'Enter %s (input hidden): ' "$key" >&2
        IFS= read -r -s value
        printf '\n' >&2
        [[ -n "$value" ]] || { unset value; printf '%s\n' "A required Auth0 credential was empty." >&2; exit 1; }
        printf '%s=%s\n' "$key" "$value" >> "$auth0_secrets_temporary"
        unset value
    done
    chmod 600 "$auth0_secrets_temporary"
    cat -- "$auth0_secrets_temporary" >> "$temporary"
else
    for key in AUTH0_CLIENT_SECRET AUTH0_MANAGEMENT_CLIENT_SECRET AUTH0_REVOCATION_CLIENT_SECRET \
        AUTH0_INSTRUMENTATION_CLIENT_SECRET AUTH0_BUILDING_INVITATION_CLIENT_SECRET; do
        printf 'Enter %s (input hidden): ' "$key" >&2
        IFS= read -r -s value
        printf '\n' >&2
        [[ -n "$value" ]] || { unset value; printf '%s\n' "A required Auth0 credential was empty." >&2; exit 1; }
        printf '%s=%s\n' "$key" "$value" >> "$temporary"
        unset value
    done
fi

chmod 600 "$temporary"
mv -n -- "$temporary" "$destination"
[[ ! -e "$temporary" ]] || { printf '%s\n' "Credential destination changed; refusing to overwrite." >&2; exit 1; }
temporary=""
created_secrets=1

if [[ -n "$auth0_env_file" ]]; then
    if [[ -n "$settings_temporary" ]]; then
        chmod 600 "$settings_temporary"
        mv -n -- "$settings_temporary" "$settings_destination"
        [[ ! -e "$settings_temporary" ]] || { printf '%s\n' "Settings destination changed; refusing to overwrite." >&2; exit 1; }
        settings_temporary=""
        created_settings=1
    fi
fi

if [[ -n "$auth0_env_file" ]]; then
    printf 'Created protected Kubernetes files: %s and %s\n' "$destination" "$settings_destination"
else
    printf 'Created protected Kubernetes credential file: %s\n' "$destination"
fi
