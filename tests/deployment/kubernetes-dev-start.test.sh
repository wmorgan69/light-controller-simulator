#!/usr/bin/env bash
set -Eeuo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
script="$root/deploy/kubernetes-dev-start.sh"
temporary="$(mktemp -d)"
chmod 700 "$temporary"
cleanup() { rm -rf -- "$temporary"; }
trap cleanup EXIT

bash -n "$script"
bash -n "$root/deploy/kubernetes/init-secrets.sh"
bash -n "$root/deploy/kubernetes/init-mqtt-tls.sh"
bash "$root/tests/deployment/kubernetes-auth0-import.test.sh"
[[ -f "$script" && ! -e "$root/deploy/kubernetes/deploy.sh" ]]

help="$("$script" --help)"
[[ "$help" == *"deploy/kubernetes-dev-start.sh"* ]]
[[ "$help" == *"--validate-inputs-only"* ]]

if "$script" --target docker --context docker --namespace default >/dev/null 2>&1; then
    printf '%s\n' "Expected unsupported target/context to fail" >&2
    exit 1
fi
if "$script" --target kiri --context kiri --namespace default >/dev/null 2>&1; then
    printf '%s\n' "Expected non-isolated namespace to fail" >&2
    exit 1
fi
if "$script" --unknown >/dev/null 2>&1; then
    printf '%s\n' "Expected unknown option to fail" >&2
    exit 1
fi

config="$temporary/config"
mkdir -m 700 "$config"
secrets="$config/secrets.env"
settings="$config/settings.env"
images="$config/images.env"
kubeconfig="$config/kubeconfig"
cert="$config/broker.crt"
key="$config/broker.key"
ca="$config/ca.crt"
printf 'private test kubeconfig\n' > "$kubeconfig"
printf '%s\n' \
    "POSTGRES_PASSWORD=$(printf '%064d' 0)" \
    "CONTROL_DB_PASSWORD=$(printf '%064d' 0)" \
    "CONTROL_MIGRATIONS_DB_PASSWORD=$(printf '%064d' 0)" \
    "TELEMETRY_DB_PASSWORD=$(printf '%064d' 0)" \
    "TELEMETRY_MIGRATIONS_DB_PASSWORD=$(printf '%064d' 0)" \
    "ACCOUNTS_DB_PASSWORD=$(printf '%064d' 0)" \
    "ACCOUNTS_MIGRATIONS_DB_PASSWORD=$(printf '%064d' 0)" \
    "GATEWAY_DB_PASSWORD=$(printf '%064d' 0)" \
    "GATEWAY_MIGRATIONS_DB_PASSWORD=$(printf '%064d' 0)" \
    "MQTT_CONTROL_PASSWORD=$(printf '%064d' 0)" \
    "MQTT_TELEMETRY_PASSWORD=$(printf '%064d' 0)" \
    "DEV_GATEWAY_INGRESS_SECRET=$(printf '%064d' 0)" \
    "AUTH0_CLIENT_SECRET=temporary-test-value" \
    "AUTH0_MANAGEMENT_CLIENT_SECRET=temporary-test-value" \
    "AUTH0_REVOCATION_CLIENT_SECRET=temporary-test-value" \
    "AUTH0_INSTRUMENTATION_CLIENT_SECRET=temporary-test-value" \
    "AUTH0_BUILDING_INVITATION_CLIENT_SECRET=temporary-test-value" > "$secrets"
printf '%s\n' \
    'Auth0__Domain=tenant.example.invalid' \
    'Security__Authority=https://tenant.example.invalid/' \
    'Security__Audience=https://devices-api.example' \
    'Auth0__ClientId=test-client' \
    'Auth0__ManagementClientId=test-management' \
    'Auth0__ManagementAudience=https://tenant.example.invalid/api/v2/' \
    'Auth0__DatabaseConnection=Username-Password-Authentication' \
    'Auth0__AdminRoleId=rol_test' \
    'Auth0__BuildingCreatorRoleId=rol_creator_test' \
    'Auth0__SessionRevocationClientId=test-revocation' \
    'Auth0__InstrumentationClientId=test-instrumentation' \
    'Auth0__BuildingInvitationClientId=test-invitation' \
    'BuildingControl__MaxBuildings=10' \
    'Telemetry__MaxBuildings=10' \
    'Map__TileUrl=https://tile.openstreetmap.org/{z}/{x}/{y}.png' > "$settings"
digest="$(printf '%064d' 0 | tr '0' 'a')"
printf '%s\n' \
    "NODE_BASE_IMAGE=node:22-bookworm-slim@sha256:$digest" \
    "DOTNET_SDK_BASE_IMAGE=mcr.microsoft.com/dotnet/sdk:11.0@sha256:$digest" \
    "ASPNET_BASE_IMAGE=mcr.microsoft.com/dotnet/aspnet:11.0@sha256:$digest" \
    "NGINX_BASE_IMAGE=nginx:1.28-alpine@sha256:$digest" \
    "POSTGRES_IMAGE=postgres:18@sha256:$digest" \
    "MQTT_IMAGE=eclipse-mosquitto:2@sha256:$digest" \
    "SQUID_IMAGE=ubuntu/squid:6.6-24.04_beta@sha256:$digest" > "$images"

openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -keyout "$key" -out "$cert" -subj '/CN=mqtt' \
    -addext 'basicConstraints=critical,CA:TRUE' \
    -addext 'subjectAltName=DNS:mqtt,DNS:mqtt.devices-local.svc' >/dev/null 2>&1
cp "$cert" "$ca"
chmod 600 "$secrets" "$settings" "$images" "$kubeconfig" "$key" "$cert" "$ca"
port="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')"

args=(
    --target kiri --context kiri --namespace devices-local
    --kubeconfig "$kubeconfig" --build-context kiri
    --secrets-file "$secrets" --settings-file "$settings" --images-file "$images"
    --mqtt-cert "$cert" --mqtt-key "$key" --mqtt-ca "$ca"
    --browser-port "$port" --validate-inputs-only
)
output="$("$script" "${args[@]}")"
[[ "$output" == "Configuration inputs are valid; no cluster was contacted or changed." ]]
[[ "$output" != *"temporary-test-value"* && "$output" != *"$digest"* ]]

expect_invalid() {
    local label="$1"
    shift
    if "$script" "$@" >/dev/null 2>&1; then
        printf 'Expected invalid input to fail: %s\n' "$label" >&2
        exit 1
    fi
}

run_with_replacement() {
    local label="$1" option="$2" replacement="$3" index
    local -a modified=("${args[@]}")
    for ((index = 0; index < ${#modified[@]}; index++)); do
        if [[ "${modified[$index]}" == "$option" ]]; then
            modified[$((index + 1))]="$replacement"
            break
        fi
    done
    expect_invalid "$label" "${modified[@]}"
}

custom_settings="$config/custom-map.env"
cp "$settings" "$custom_settings"
sed -i 's#^Map__TileUrl=.*#Map__TileUrl=https://tiles.example.invalid/{z}/{x}/{y}.png#' "$custom_settings"
chmod 600 "$custom_settings"
run_with_replacement "custom map without attribution" --settings-file "$custom_settings"
printf '%s\n' \
    'Map__AttributionText=Example map provider' \
    'Map__AttributionUrl=https://tiles.example.invalid/attribution' >> "$custom_settings"
custom_args=("${args[@]}")
for ((index = 0; index < ${#custom_args[@]}; index++)); do
    if [[ "${custom_args[$index]}" == --settings-file ]]; then
        custom_args[$((index + 1))]="$custom_settings"
        break
    fi
done
custom_output="$("$script" "${custom_args[@]}")"
[[ "$custom_output" == "Configuration inputs are valid; no cluster was contacted or changed." ]]
sed -i 's#^Map__AttributionUrl=.*#Map__AttributionUrl=#' "$custom_settings"
run_with_replacement "empty custom map attribution" --settings-file "$custom_settings"
sed -i 's#^Map__AttributionUrl=.*#Map__AttributionUrl=https://tiles.example.invalid:bad/attribution#' "$custom_settings"
run_with_replacement "invalid custom map attribution port" --settings-file "$custom_settings"

for map_case in empty insecure missing-token credentialed no-host invalid-port port-range; do
    map_settings="$config/map-$map_case.env"
    cp "$settings" "$map_settings"
    case "$map_case" in
        empty) sed -i 's#^Map__TileUrl=.*#Map__TileUrl=#' "$map_settings" ;;
        insecure) sed -i 's#^Map__TileUrl=.*#Map__TileUrl=http://tiles.example.invalid/{z}/{x}/{y}.png#' "$map_settings" ;;
        missing-token) sed -i 's#^Map__TileUrl=.*#Map__TileUrl=https://tiles.example.invalid/{z}/{x}.png#' "$map_settings" ;;
        credentialed) sed -i 's#^Map__TileUrl=.*#Map__TileUrl=https://user:pass@tiles.example.invalid/{z}/{x}/{y}.png#' "$map_settings" ;;
        no-host) sed -i 's#^Map__TileUrl=.*#Map__TileUrl=https://:443/{z}/{x}/{y}.png#' "$map_settings" ;;
        invalid-port) sed -i 's#^Map__TileUrl=.*#Map__TileUrl=https://tiles.example.invalid:bad/{z}/{x}/{y}.png#' "$map_settings" ;;
        port-range) sed -i 's#^Map__TileUrl=.*#Map__TileUrl=https://tiles.example.invalid:99999/{z}/{x}/{y}.png#' "$map_settings" ;;
    esac
    chmod 600 "$map_settings"
    run_with_replacement "invalid map tile URL: $map_case" --settings-file "$map_settings"
done

grep -v '^AUTH0_CLIENT_SECRET=' "$secrets" > "$config/missing-secret.env"
chmod 600 "$config/missing-secret.env"
run_with_replacement "missing required secret" --secrets-file "$config/missing-secret.env"

cp "$secrets" "$config/unsafe-mode.env"
chmod 644 "$config/unsafe-mode.env"
run_with_replacement "unsafe secret permissions" --secrets-file "$config/unsafe-mode.env"

cp "$images" "$config/untrusted-image.env"
sed -i "s#node:22-bookworm-slim@#untrusted.example/node:22-bookworm-slim@#" "$config/untrusted-image.env"
chmod 600 "$config/untrusted-image.env"
run_with_replacement "untrusted image source" --images-file "$config/untrusted-image.env"

cp "$images" "$config/bad-digest.env"
sed -i 's/sha256:[a-f0-9]*/sha256:bad/' "$config/bad-digest.env"
chmod 600 "$config/bad-digest.env"
run_with_replacement "malformed image digest" --images-file "$config/bad-digest.env"

grep -v '^SQUID_IMAGE=' "$images" > "$config/missing-proxy-image.env"
chmod 600 "$config/missing-proxy-image.env"
run_with_replacement "missing proxy image" --images-file "$config/missing-proxy-image.env"
sed 's#ubuntu/squid:6.6-24.04_beta@#example.invalid/squid:6.6-24.04_beta@#' "$images" > "$config/untrusted-proxy.env"
chmod 600 "$config/untrusted-proxy.env"
run_with_replacement "untrusted proxy image" --images-file "$config/untrusted-proxy.env"

for domain in 'https://tenant.example.invalid' 'tenant.example.invalid:443' 'tenant.example.invalid/path' \
    'tenant.example.invalid.' '*.example.invalid' '127.0.0.1' 'tenant..invalid' '-tenant.invalid' \
    'tenant.invalid#comment' 'TENANT.example.invalid' 'localhost'; do
    invalid_settings="$config/invalid-domain.env"
    sed "s|^Auth0__Domain=.*|Auth0__Domain=$domain|; s|^Security__Authority=.*|Security__Authority=https://$domain/|; s|^Auth0__ManagementAudience=.*|Auth0__ManagementAudience=https://$domain/api/v2/|" \
        "$settings" > "$invalid_settings"
    chmod 600 "$invalid_settings"
    run_with_replacement "invalid proxy destination: $domain" --settings-file "$invalid_settings"
done

run_with_replacement "tracked repository input" --settings-file "$root/deploy/kubernetes/settings.env.example"

openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$config/wrong.key" >/dev/null 2>&1
chmod 600 "$config/wrong.key"
run_with_replacement "certificate/key mismatch" --mqtt-key "$config/wrong.key"

python3 "$root/tests/deployment/kubernetes-runtime.test.py"
python3 "$root/tests/deployment/kubernetes-manifests.test.py"
printf '%s\n' "Kubernetes deployment entrypoint tests passed"
