#!/bin/sh
set -eu
umask 077

if [ "${1:-}" != prepare ]; then
    echo "Expected the prepare subcommand." >&2
    exit 2
fi

: "${MQTT_CONTROL_PASSWORD:?MQTT_CONTROL_PASSWORD is required}"
: "${MQTT_TELEMETRY_PASSWORD:?MQTT_TELEMETRY_PASSWORD is required}"
mkdir -p /run/mosquitto
temporary=/run/mosquitto/passwords.plain
hashed=/run/mosquitto/passwords
trap 'rm -f "$temporary"' EXIT HUP INT TERM
printf 'control:%s\ntelemetry:%s\n' "$MQTT_CONTROL_PASSWORD" "$MQTT_TELEMETRY_PASSWORD" > "$temporary"
mosquitto_passwd -U "$temporary"
chmod 600 "$temporary"
mv -f "$temporary" "$hashed"
chmod 600 "$hashed"
cp /opt/kubernetes/acl /run/mosquitto/acl
chmod 600 /run/mosquitto/acl
