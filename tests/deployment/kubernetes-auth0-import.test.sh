#!/usr/bin/env bash
set -Eeuo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
helper="$root/deploy/kubernetes/init-secrets.sh"
temporary="$(mktemp -d)"
chmod 700 "$temporary"
cleanup() { rm -rf -- "$temporary"; }
trap cleanup EXIT

write_env() {
    local path="$1"
    cat > "$path" <<EOF
# Non-secret settings and Auth0 client values for import tests only
AUTH0_DOMAIN=tenant.example.invalid
AUTH0_AUDIENCE=https://devices-api.example
AUTH0_CLIENT_ID=gateway-test-id
AUTH0_CLIENT_SECRET="client-secret-\$\$-quoted#"
AUTH0_MANAGEMENT_CLIENT_ID=management-test-id
AUTH0_MANAGEMENT_CLIENT_SECRET='management-secret#literal'
AUTH0_MANAGEMENT_AUDIENCE=https://tenant.example.invalid/api/v2/
AUTH0_DATABASE_CONNECTION=Username-Password-Authentication
AUTH0_ADMIN_ROLE_ID=rol_test
AUTH0_BUILDING_CREATOR_ROLE_ID=rol_creator_test
AUTH0_REVOCATION_CLIENT_ID=revocation-test-id
AUTH0_REVOCATION_CLIENT_SECRET=revocation-secret
AUTH0_INSTRUMENTATION_CLIENT_ID=instrumentation-test-id
AUTH0_INSTRUMENTATION_CLIENT_SECRET=instrumentation-secret
AUTH0_BUILDING_INVITATION_CLIENT_ID=invitation-test-id
AUTH0_BUILDING_INVITATION_CLIENT_SECRET=invitation-secret
BUILDING_LIMIT=7
MAPTILER_API_KEY=Abcdef1234567890
Map__TileUrl=https://tiles.example.invalid/{z}/{x}/{y}.png
POSTGRES_PASSWORD=must-not-be-imported-db
CONTROL_DB_PASSWORD=must-not-be-imported-control
MQTT_CONTROL_PASSWORD=must-not-be-imported-mqtt
DEV_GATEWAY_INGRESS_SECRET=must-not-be-imported-ingress
EOF
    chmod 600 "$path"
}

source_dir="$temporary/source"
mkdir -m 700 "$source_dir"
env_file="$source_dir/.env"
write_env "$env_file"
source_hash="$(sha256sum "$env_file" | awk '{print $1}')"

output_dir="$temporary/output"
mkdir -m 700 "$output_dir"
secret_file="$output_dir/secrets.env"
settings_file="$output_dir/settings.env"
output="$(bash "$helper" "$secret_file" --auth0-env-file "$env_file")"
[[ "$output" == *"Created protected Kubernetes files:"* ]]
[[ "$output" != *"client-secret"* && "$output" != *"management-secret"* ]]
[[ "$(stat -c '%a' "$secret_file")" == 600 ]]
[[ "$(stat -c '%a' "$settings_file")" == 600 ]]
grep -qx 'Auth0__Domain=tenant.example.invalid' "$settings_file"
grep -qx 'Security__Authority=https://tenant.example.invalid/' "$settings_file"
grep -qx 'Security__Audience=https://devices-api.example' "$settings_file"
grep -qx 'Auth0__BuildingCreatorRoleId=rol_creator_test' "$settings_file"
grep -qx 'BuildingControl__MaxBuildings=7' "$settings_file"
grep -qx 'Telemetry__MaxBuildings=7' "$settings_file"
grep -qx 'MAPTILER_API_KEY=Abcdef1234567890' "$settings_file"
grep -qx 'Map__TileUrl=https://tiles.example.invalid/{z}/{x}/{y}.png' "$settings_file"
! grep -q '^Map__AttributionText=' "$settings_file"
! grep -q '^Map__AttributionUrl=' "$settings_file"
grep -qx 'AUTH0_CLIENT_SECRET=client-secret-$-quoted#' "$secret_file"
grep -qx 'AUTH0_MANAGEMENT_CLIENT_SECRET=management-secret#literal' "$secret_file"
for forbidden in must-not-be-imported-db must-not-be-imported-control must-not-be-imported-mqtt must-not-be-imported-ingress; do
    ! grep -Fq "$forbidden" "$secret_file"
    ! grep -Fq "$forbidden" "$settings_file"
done
for key in POSTGRES_PASSWORD CONTROL_DB_PASSWORD CONTROL_MIGRATIONS_DB_PASSWORD \
    TELEMETRY_DB_PASSWORD TELEMETRY_MIGRATIONS_DB_PASSWORD ACCOUNTS_DB_PASSWORD \
    ACCOUNTS_MIGRATIONS_DB_PASSWORD GATEWAY_DB_PASSWORD GATEWAY_MIGRATIONS_DB_PASSWORD \
    MQTT_CONTROL_PASSWORD MQTT_TELEMETRY_PASSWORD DEV_GATEWAY_INGRESS_SECRET; do
    value="$(sed -n "s/^${key}=//p" "$secret_file")"
    [[ "$value" =~ ^[0-9a-f]{64}$ ]]
done

settings_before="$(sha256sum "$settings_file" | awk '{print $1}')"
bash "$helper" "$output_dir/secrets-second.env" --auth0-env-file "$env_file" >/dev/null
[[ "$(sha256sum "$settings_file" | awk '{print $1}')" == "$settings_before" ]]
[[ -f "$output_dir/secrets-second.env" ]]

external_env="$source_dir/auth0-source.env"
cp "$env_file" "$external_env"
chmod 600 "$external_env"
bash "$helper" "$output_dir/secrets-external.env" --auth0-env-file "$external_env" >/dev/null
[[ -f "$output_dir/secrets-external.env" ]]
[[ "$(sha256sum "$settings_file" | awk '{print $1}')" == "$settings_before" ]]

manual_dir="$temporary/manual"
mkdir -m 700 "$manual_dir"
printf '%s\n' manual-client manual-management manual-revocation manual-instrumentation manual-invitation |
    bash "$helper" "$manual_dir/secrets.env" >/dev/null 2>&1
[[ -f "$manual_dir/secrets.env" && ! -e "$manual_dir/settings.env" ]]
[[ "$(sed -n 's/^AUTH0_CLIENT_SECRET=//p' "$manual_dir/secrets.env")" == manual-client ]]

missing_secrets_dir="$temporary/missing-auth0-secrets"
mkdir -m 700 "$missing_secrets_dir"
grep -Ev '^AUTH0_.*_SECRET=' "$env_file" > "$missing_secrets_dir/.env"
chmod 600 "$missing_secrets_dir/.env"
printf '%s\n' prompt-client prompt-management prompt-revocation prompt-instrumentation prompt-invitation |
    bash "$helper" "$missing_secrets_dir/secrets.env" \
      --auth0-env-file "$missing_secrets_dir/.env" >/dev/null 2>&1
[[ "$(sed -n 's/^AUTH0_CLIENT_SECRET=//p' "$missing_secrets_dir/secrets.env")" == prompt-client ]]
[[ "$(sed -n 's/^AUTH0_BUILDING_INVITATION_CLIENT_SECRET=//p' "$missing_secrets_dir/secrets.env")" == prompt-invitation ]]

conflict_dir="$temporary/conflict"
mkdir -m 700 "$conflict_dir"
printf 'Auth0__Domain=conflicting.example.invalid\n' > "$conflict_dir/settings.env"
chmod 600 "$conflict_dir/settings.env"
if bash "$helper" "$conflict_dir/secrets.env" --auth0-env-file "$env_file" >/dev/null 2>&1; then
    printf '%s\n' "Expected conflicting existing settings.env to be preserved and rejected" >&2
    exit 1
fi
[[ ! -e "$conflict_dir/secrets.env" ]]
grep -qx 'Auth0__Domain=conflicting.example.invalid' "$conflict_dir/settings.env"

invalid_dir="$temporary/invalid"
mkdir -m 700 "$invalid_dir"
cp "$env_file" "$invalid_dir/.env"
chmod 644 "$invalid_dir/.env"
if bash "$helper" "$invalid_dir/secrets.env" --auth0-env-file "$invalid_dir/.env" >/dev/null 2>&1; then
    printf '%s\n' "Expected a group/other-readable .env source to be rejected" >&2
    exit 1
fi

missing_dir="$temporary/missing"
mkdir -m 700 "$missing_dir"
grep -v '^AUTH0_CLIENT_ID=' "$env_file" > "$missing_dir/.env"
chmod 600 "$missing_dir/.env"
error="$(bash "$helper" "$missing_dir/secrets.env" --auth0-env-file "$missing_dir/.env" 2>&1 || true)"
[[ "$error" == *"AUTH0_CLIENT_ID"* ]]
[[ "$error" != *"client-secret"* ]]
[[ ! -e "$missing_dir/secrets.env" && ! -e "$missing_dir/settings.env" ]]

attack_dir="$temporary/attack"
mkdir -m 700 "$attack_dir"
{
    grep -v '^POSTGRES_PASSWORD=' "$env_file"
    printf 'POSTGRES_PASSWORD=$(touch %s/canary)\n' "$attack_dir"
} > "$attack_dir/.env"
chmod 600 "$attack_dir/.env"
bash "$helper" "$attack_dir/secrets.env" --auth0-env-file "$attack_dir/.env" >/dev/null
[[ ! -e "$attack_dir/canary" ]]

if bash "$helper" "$temporary/unnecessary.env" --auth0-env-file "$root/.env.example" >/dev/null 2>&1; then
    printf '%s\n' "Expected tracked/non-.env example input to be rejected" >&2
    exit 1
fi
[[ "$(sha256sum "$env_file" | awk '{print $1}')" == "$source_hash" ]]

printf '%s\n' "Kubernetes explicit Auth0 import tests passed"
