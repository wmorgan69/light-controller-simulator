#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
directory="$root/.secrets/mqtt"
command -v openssl >/dev/null 2>&1 || { echo 'OpenSSL is required.' >&2; exit 1; }
umask 077
mkdir -p -- "$root/.secrets"
if ! mkdir -- "$directory"; then
    echo 'MQTT certificates already exist; do not overwrite them. Rotate them deliberately.' >&2
    exit 1
fi
complete=0
cleanup() {
    if [[ $complete == 0 ]]; then
        rm -f -- "$directory/ca.key" "$directory/ca.crt" "$directory/broker.key" \
            "$directory/broker.csr" "$directory/broker.crt" "$directory/extensions.cnf" "$directory/ca.srl"
        rmdir -- "$directory"
    fi
}
trap cleanup EXIT
openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 3650 \
    -subj '/CN=Devices development MQTT CA' -addext 'basicConstraints=critical,CA:TRUE' \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout "$directory/ca.key" -out "$directory/ca.crt" >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -nodes -sha256 -subj '/CN=mqtt' \
    -keyout "$directory/broker.key" -out "$directory/broker.csr" >/dev/null 2>&1
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature,keyEncipherment' \
    'extendedKeyUsage=serverAuth' 'subjectAltName=DNS:mqtt,DNS:localhost' > "$directory/extensions.cnf"
openssl x509 -req -sha256 -days 825 -in "$directory/broker.csr" \
    -CA "$directory/ca.crt" -CAkey "$directory/ca.key" -CAcreateserial \
    -extfile "$directory/extensions.cnf" -out "$directory/broker.crt" >/dev/null 2>&1
rm -- "$directory/broker.csr" "$directory/extensions.cnf" "$directory/ca.srl"
chmod 644 "$directory/ca.crt" "$directory/broker.crt"
complete=1
echo 'Created development-only MQTT CA and broker certificate in .secrets/mqtt. Protect the private keys.'
