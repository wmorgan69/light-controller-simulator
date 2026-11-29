#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
test_root="$repo/tests/.mqtt-setup-test-$$-$RANDOM"
mkdir -- "$test_root"
trap 'rm -rf -- "$test_root"' EXIT
mkdir -p "$test_root/work/deploy"
cp -- "$repo/deploy/mqtt-tls-setup.sh" "$test_root/work/deploy/"
bash "$test_root/work/deploy/mqtt-tls-setup.sh"
certs="$test_root/work/.secrets/mqtt"
openssl verify -CAfile "$certs/ca.crt" -verify_hostname mqtt "$certs/broker.crt"
openssl verify -CAfile "$certs/ca.crt" -verify_hostname localhost "$certs/broker.crt"
if openssl verify -CAfile "$certs/ca.crt" -verify_hostname wrong.example "$certs/broker.crt" >/dev/null 2>&1; then
    echo 'Unexpectedly accepted a mismatched hostname.' >&2
    exit 1
fi
cp "$certs/broker.key" "$test_root/original.key"
if bash "$test_root/work/deploy/mqtt-tls-setup.sh" >/dev/null 2>&1; then
    echo 'Existing certificates were overwritten.' >&2
    exit 1
fi
cmp "$certs/broker.key" "$test_root/original.key"
echo 'MQTT TLS provisioning tests passed'
