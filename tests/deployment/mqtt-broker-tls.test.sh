#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
test_root="$repo/tests/.mqtt-broker-test-$$-$RANDOM"
name="devices-mqtt-deploy-test-$$-$RANDOM"
docker_cmd=$(command -v docker || command -v docker.exe)
mkdir -- "$test_root"
mkdir -p "$test_root/work/deploy"
started=false
cleanup() {
    if [[ "$started" == true ]]; then
        "$docker_cmd" stop "$name" >/dev/null 2>&1 || true
        "$docker_cmd" rm -f "$name" >/dev/null 2>&1 || true
    fi
    rm -rf -- "$test_root"
}
trap cleanup EXIT
cp "$repo/deploy/mqtt-tls-setup.sh" "$test_root/work/deploy/"
bash "$test_root/work/deploy/mqtt-tls-setup.sh"
certs="$test_root/work/.secrets/mqtt"
start="$repo/deploy/docker/dev/mosquitto-start.sh"
broker_cert="$certs/broker.crt"
broker_key="$certs/broker.key"
ca_cert="$certs/ca.crt"
if [[ "$docker_cmd" == *.exe ]]; then
    start=$(wslpath -w "$start")
    broker_cert=$(wslpath -w "$broker_cert")
    broker_key=$(wslpath -w "$broker_key")
    ca_cert=$(wslpath -w "$ca_cert")
fi
"$docker_cmd" run -d --pull=never --name "$name" \
    -e MQTT_CONTROL_PASSWORD=control-test -e MQTT_TELEMETRY_PASSWORD=telemetry-test \
    --mount "type=bind,source=$start,target=/opt/dev/mosquitto-start.sh,readonly" \
    --mount "type=bind,source=$broker_cert,target=/opt/mqtt-tls/broker.crt,readonly" \
    --mount "type=bind,source=$broker_key,target=/opt/mqtt-tls/broker.key,readonly" \
    --mount "type=bind,source=$ca_cert,target=/opt/mqtt-tls/ca.crt,readonly" \
    --entrypoint /bin/sh eclipse-mosquitto:2 /opt/dev/mosquitto-start.sh >/dev/null
started=true
ready=false
for attempt in {1..30}; do
    if "$docker_cmd" exec "$name" sh -c 'mosquitto_pub -p 8883 --cafile /opt/mqtt-tls/ca.crt -h localhost -u control -P "$MQTT_CONTROL_PASSWORD" -t buildings/ci/controllers/probe/telemetry -m ready' >/dev/null 2>&1; then
        ready=true
        break
    fi
    sleep 1
done
if [[ "$ready" != true ]]; then
    "$docker_cmd" logs "$name"
    exit 1
fi
"$docker_cmd" exec "$name" sh -c \
    'mosquitto_pub -p 8883 --tls-version tlsv1.2 --cafile /opt/mqtt-tls/ca.crt -h localhost -u control -P "$MQTT_CONTROL_PASSWORD" -t buildings/ci/controllers/probe/telemetry -m tls12'
control_command_denied=$("$docker_cmd" exec "$name" sh -c \
    'mosquitto_pub -V mqttv5 -d -q 1 -p 8883 --cafile /opt/mqtt-tls/ca.crt -h localhost -u control -P "$MQTT_CONTROL_PASSWORD" -t buildings/ci/controllers/probe/commands -m denied' 2>&1) || true
[[ "$control_command_denied" == *"RC:135"* ]]
for probe in \
    'mosquitto_pub -p 1883 -h localhost -u control -P "$MQTT_CONTROL_PASSWORD" -t buildings/ci/controllers/probe/telemetry -m denied' \
    'mosquitto_pub -p 8883 --no-tls -h localhost -u control -P "$MQTT_CONTROL_PASSWORD" -t buildings/ci/controllers/probe/telemetry -m denied' \
    'mosquitto_pub -p 8883 -h localhost -u control -P "$MQTT_CONTROL_PASSWORD" -t buildings/ci/controllers/probe/telemetry -m denied' \
    'mosquitto_pub -p 8883 --cafile /opt/mqtt-tls/ca.crt -h 127.0.0.1 -u control -P "$MQTT_CONTROL_PASSWORD" -t buildings/ci/controllers/probe/telemetry -m denied'; do
    if "$docker_cmd" exec "$name" sh -c "timeout 5 $probe" >/dev/null 2>&1; then
        echo 'An insecure MQTT connection unexpectedly succeeded.' >&2
        exit 1
    fi
done
denied=$("$docker_cmd" exec "$name" sh -c \
    'mosquitto_pub -V mqttv5 -d -q 1 -p 8883 --cafile /opt/mqtt-tls/ca.crt -h localhost -u telemetry -P "$MQTT_TELEMETRY_PASSWORD" -t buildings/ci/controllers/probe/telemetry -m denied' 2>&1) || true
[[ "$denied" == *"RC:135"* ]]
"$docker_cmd" restart "$name" >/dev/null
ready=false
for attempt in {1..30}; do
    if "$docker_cmd" exec "$name" sh -c 'mosquitto_pub -p 8883 --cafile /opt/mqtt-tls/ca.crt -h localhost -u control -P "$MQTT_CONTROL_PASSWORD" -t buildings/ci/controllers/probe/telemetry -m ready' >/dev/null 2>&1; then
        ready=true
        break
    fi
    sleep 1
done
if [[ "$ready" != true ]]; then
    "$docker_cmd" logs "$name"
    exit 1
fi
if "$docker_cmd" exec "$name" sh -c \
    'mosquitto_pub -q 1 -p 8883 --cafile /opt/mqtt-tls/ca.crt -h localhost -u legacy-cleanup -P obsolete-test -t buildings/ci/controllers/probe/telemetry -m denied' >/dev/null 2>&1; then
    echo 'An obsolete MQTT cleanup identity unexpectedly authenticated.' >&2
    exit 1
fi
echo 'MQTT deployment TLS and ACL tests passed'
