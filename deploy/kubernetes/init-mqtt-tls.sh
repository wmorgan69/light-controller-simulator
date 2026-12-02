#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $- == *x* ]]; then
    printf '%s\n' "Refusing to run with shell tracing enabled." >&2
    exit 2
fi

destination="${1:-}"
if [[ -z "$destination" || "$destination" == --help ]]; then
    printf '%s\n' "Usage: deploy/kubernetes/init-mqtt-tls.sh /absolute/linux/path/mqtt-tls"
    printf '%s\n' "Creates a private development CA and a broker certificate for mqtt and mqtt.devices-local.svc."
    [[ "$destination" == --help ]] && exit 0
    exit 2
fi
[[ "$destination" == /* ]] || { printf '%s\n' "Use an absolute Linux filesystem path." >&2; exit 2; }
[[ ! -e "$destination" && ! -L "$destination" ]] || { printf '%s\n' "Refusing to overwrite an existing directory." >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || { printf '%s\n' "openssl is required." >&2; exit 1; }
parent_dir="$(cd -- "$(dirname -- "$destination")" && pwd -P)"
[[ "$parent_dir" != /mnt/[a-zA-Z]/* ]] || { printf '%s\n' "Store TLS keys on the WSL Linux filesystem." >&2; exit 1; }
[[ "$(stat -c '%a' -- "$parent_dir")" == 700 ]] || {
    printf '%s\n' "The destination parent directory must have mode 700." >&2
    exit 1
}
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
case "$parent_dir/" in
    "$repo_root/"*) printf '%s\n' "Store TLS keys outside the repository." >&2; exit 1 ;;
esac

temporary="$(mktemp -d "$parent_dir/.devices-kubernetes-mqtt.XXXXXXXX")"
chmod 700 "$temporary"
cleanup() {
    if [[ -n "${temporary:-}" && -d "$temporary" ]]; then
        rm -rf -- "$temporary"
    fi
}
trap cleanup EXIT HUP INT TERM
umask 077

openssl req -x509 -newkey rsa:3072 -nodes -days 365 \
    -keyout "$temporary/ca.key" -out "$temporary/ca.crt" \
    -subj "/CN=Devices Kiri Development CA" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign"
openssl req -new -newkey rsa:3072 -nodes \
    -keyout "$temporary/broker.key" -out "$temporary/broker.csr" \
    -subj "/CN=mqtt"
printf '%s\n' \
    "basicConstraints=critical,CA:FALSE" \
    "keyUsage=critical,digitalSignature,keyEncipherment" \
    "extendedKeyUsage=serverAuth" \
    "subjectAltName=DNS:mqtt,DNS:mqtt.devices-local.svc" \
    > "$temporary/broker.ext"
openssl x509 -req -in "$temporary/broker.csr" \
    -CA "$temporary/ca.crt" -CAkey "$temporary/ca.key" -CAcreateserial \
    -out "$temporary/broker.crt" -days 365 -sha256 -extfile "$temporary/broker.ext"
openssl verify -CAfile "$temporary/ca.crt" "$temporary/broker.crt" >/dev/null
openssl x509 -in "$temporary/broker.crt" -noout -checkhost mqtt >/dev/null
openssl x509 -in "$temporary/broker.crt" -noout -checkhost mqtt.devices-local.svc >/dev/null
chmod 600 "$temporary/ca.key" "$temporary/broker.key"
chmod 644 "$temporary/ca.crt" "$temporary/broker.crt"
rm -f -- "$temporary/broker.csr" "$temporary/broker.ext" "$temporary/ca.srl"
mv -- "$temporary" "$destination"
temporary=""
printf 'Created protected MQTT CA and broker certificate directory: %s\n' "$destination"
printf '%s\n' "Mount only ca.crt in application pods; keep ca.key outside Kubernetes."
