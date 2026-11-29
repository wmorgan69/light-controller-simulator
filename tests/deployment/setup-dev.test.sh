#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
test_root="$repo/tests/.setup-test-$$-$RANDOM"
mkdir -- "$test_root"
trap 'rm -rf -- "$test_root"' EXIT
mkdir -p "$test_root/work/deploy" "$test_root/bin"
cp -- "$repo/deploy/docker-dev-setup.sh" "$test_root/work/deploy/docker-dev-setup.sh"
for command in bash dirname rm grep cut sort wc stat cmp cp openssl; do
    ln -s "$(command -v "$command")" "$test_root/bin/$command"
done
export PATH="$test_root/bin"
work="$test_root/work"

bash "$work/deploy/docker-dev-setup.sh" > "$test_root/output" 2>&1
[[ $(wc -l < "$work/.env") -eq 12 ]]
for key in POSTGRES_PASSWORD CONTROL_DB_PASSWORD CONTROL_MIGRATIONS_DB_PASSWORD \
    TELEMETRY_DB_PASSWORD TELEMETRY_MIGRATIONS_DB_PASSWORD ACCOUNTS_DB_PASSWORD \
    ACCOUNTS_MIGRATIONS_DB_PASSWORD GATEWAY_DB_PASSWORD GATEWAY_MIGRATIONS_DB_PASSWORD \
    MQTT_CONTROL_PASSWORD MQTT_TELEMETRY_PASSWORD DEV_GATEWAY_INGRESS_SECRET; do
    grep -Eq "^${key}=[0-9a-f]{64}$" "$work/.env"
done
[[ $(cut -d= -f2 "$work/.env" | sort -u | wc -l) -eq 12 ]]
if [[ $(stat -c '%a' "$work/.env") != 600 ]]; then
    if [[ "$repo" == /mnt/[a-zA-Z]/* ]]; then
        echo 'Skipping POSIX mode assertion on Windows-mounted filesystem; Windows ACLs apply.'
    else
        echo 'Credential file permissions are not 600.' >&2
        exit 1
    fi
fi
cp "$work/.env" "$test_root/original.env"
if bash "$work/deploy/docker-dev-setup.sh" > "$test_root/output" 2>&1; then
    echo 'Existing credentials overwritten' >&2
    exit 1
fi
cmp "$work/.env" "$test_root/original.env"
for argument in --add-phase2-database-secrets --add-phase3-database-secrets \
    --add-phase6-mqtt-cleanup-secret --add-gateway-ingress-secret; do
    if bash "$work/deploy/docker-dev-setup.sh" "$argument" > "$test_root/output" 2>&1; then
        echo "Obsolete compatibility option unexpectedly accepted: $argument" >&2
        exit 1
    fi
done
cmp "$work/.env" "$test_root/original.env"
rm -- "$work/.env"
rm -- "$test_root/bin/openssl"
if bash "$work/deploy/docker-dev-setup.sh" > "$test_root/output" 2>&1; then
    echo 'Missing OpenSSL ignored' >&2
    exit 1
fi
[[ ! -e "$work/.env" ]]
echo 'Linux fresh credential setup tests passed'
