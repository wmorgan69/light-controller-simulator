#!/bin/sh
set -eu

test -n "${MQTT_CONTROL_PASSWORD:?MQTT_CONTROL_PASSWORD is required}"
test -n "${MQTT_TELEMETRY_PASSWORD:?MQTT_TELEMETRY_PASSWORD is required}"
test -r /opt/mqtt-tls/broker.crt
test -r /opt/mqtt-tls/broker.key
config_dir=/mosquitto/data/runtime-config
mkdir -p "$config_dir"
cp /opt/mqtt-tls/broker.crt "$config_dir/broker.crt"
cp /opt/mqtt-tls/broker.key "$config_dir/broker.key"
rm -f "$config_dir/passwords"
mosquitto_passwd -b -c "$config_dir/passwords" control "$MQTT_CONTROL_PASSWORD"
mosquitto_passwd -b "$config_dir/passwords" telemetry "$MQTT_TELEMETRY_PASSWORD"
cat > "$config_dir/acl" <<'EOF'
user control
topic read buildings/+/controllers/+/commands
topic write buildings/+/controllers/+/telemetry
topic write buildings/+/controllers/+/commands/+/ack

user telemetry
topic read buildings/+/controllers/+/telemetry

EOF
cat > "$config_dir/mosquitto.conf" <<'EOF'
listener 8883
certfile /mosquitto/data/runtime-config/broker.crt
keyfile /mosquitto/data/runtime-config/broker.key
allow_anonymous false
password_file /mosquitto/data/runtime-config/passwords
acl_file /mosquitto/data/runtime-config/acl
max_packet_size 8388608
persistence true
persistence_location /mosquitto/data/
EOF
chown -R mosquitto:mosquitto "$config_dir"
chmod 700 "$config_dir/passwords" "$config_dir/acl" "$config_dir/broker.key"
chmod 644 "$config_dir/broker.crt" "$config_dir/mosquitto.conf"
chmod 600 "$config_dir/broker.key"
exec mosquitto -c "$config_dir/mosquitto.conf"
