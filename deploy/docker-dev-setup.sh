#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
env_path="$root/.env"
keys=(
    POSTGRES_PASSWORD
    CONTROL_DB_PASSWORD
    CONTROL_MIGRATIONS_DB_PASSWORD
    TELEMETRY_DB_PASSWORD
    TELEMETRY_MIGRATIONS_DB_PASSWORD
    ACCOUNTS_DB_PASSWORD
    ACCOUNTS_MIGRATIONS_DB_PASSWORD
    GATEWAY_DB_PASSWORD
    GATEWAY_MIGRATIONS_DB_PASSWORD
    MQTT_CONTROL_PASSWORD
    MQTT_TELEMETRY_PASSWORD
    DEV_GATEWAY_INGRESS_SECRET
)

if [[ $# != 0 ]]; then
    echo 'Usage: bash deploy/docker-dev-setup.sh' >&2
    exit 1
fi
if [[ -e "$env_path" || -L "$env_path" ]]; then
    echo 'The local .env already exists. Back it up and remove it explicitly before provisioning fresh credentials.' >&2
    exit 1
fi
if ! command -v openssl >/dev/null 2>&1; then
    echo 'OpenSSL is required to provision local development credentials.' >&2
    exit 1
fi

secrets=()
for key in "${keys[@]}"; do
    value=$(openssl rand -hex 32)
    if [[ ! "$value" =~ ^[0-9a-f]{64}$ ]]; then
        echo "Could not generate $key." >&2
        exit 1
    fi
    secrets+=("$key=$value")
done

umask 077
created_env=0
cleanup() {
    if [[ $created_env == 1 ]]; then rm -f -- "$env_path"; fi
}
trap cleanup EXIT
set -o noclobber
: > "$env_path"
created_env=1
printf '%s\n' "${secrets[@]}" >| "$env_path"
trap - EXIT
echo 'Created local development credentials. Keep .env private and out of source control.'
