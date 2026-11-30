#!/bin/sh
set -eu

for port in "${DEV_CONTROL_PORT:-}"; do
    case "$port" in
        *[!0-9]*|'') echo "Development ports must be numbers" >&2; exit 1 ;;
    esac
    if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
        echo "Development ports must be between 1 and 65535" >&2
        exit 1
    fi
done

case "${DEV_GATEWAY_INGRESS_SECRET:-}" in
    *[!0-9a-f]*|'') echo "Gateway ingress secret must be 64 lowercase hexadecimal characters" >&2; exit 1 ;;
esac
if [ "${#DEV_GATEWAY_INGRESS_SECRET}" -ne 64 ]; then
    echo "Gateway ingress secret must be 64 lowercase hexadecimal characters" >&2
    exit 1
fi
