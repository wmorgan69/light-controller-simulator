#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"
docker_cmd=$(command -v docker || command -v docker.exe)
expected_root=$root
if [[ "$docker_cmd" == *.exe ]]; then
    expected_root=$(wslpath -w "$root")
fi

export POSTGRES_PASSWORD=test CONTROL_DB_PASSWORD=test TELEMETRY_DB_PASSWORD=test
export ACCOUNTS_DB_PASSWORD=test GATEWAY_DB_PASSWORD=test
export ACCOUNTS_MIGRATIONS_DB_PASSWORD=test GATEWAY_MIGRATIONS_DB_PASSWORD=test
export CONTROL_MIGRATIONS_DB_PASSWORD=test TELEMETRY_MIGRATIONS_DB_PASSWORD=test
export MQTT_CONTROL_PASSWORD=test MQTT_TELEMETRY_PASSWORD=test
export DEV_GATEWAY_INGRESS_SECRET=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
export DEV_CONTROL_PORT=5080
export MAPTILER_API_KEY=Abcdef1234567890
export AUTH0_DOMAIN=tenant.example.invalid AUTH0_AUDIENCE=https://devices-api.example.invalid
export AUTH0_CLIENT_ID=development-gateway AUTH0_CLIENT_SECRET=test
export AUTH0_MANAGEMENT_CLIENT_ID=development-management AUTH0_MANAGEMENT_CLIENT_SECRET=test
export AUTH0_MANAGEMENT_AUDIENCE=https://tenant.example.invalid/api/v2/
export AUTH0_DATABASE_CONNECTION=Username-Password-Authentication
export AUTH0_ADMIN_ROLE_ID=rol_development_admin
export AUTH0_BUILDING_CREATOR_ROLE_ID=rol_development_creator
export AUTH0_REVOCATION_CLIENT_ID=development-revoker AUTH0_REVOCATION_CLIENT_SECRET=test
export AUTH0_INSTRUMENTATION_CLIENT_ID=development-instrumentation AUTH0_INSTRUMENTATION_CLIENT_SECRET=test
export AUTH0_BUILDING_INVITATION_CLIENT_ID=development-building-invitation AUTH0_BUILDING_INVITATION_CLIENT_SECRET=test
if [[ "$docker_cmd" == *.exe ]]; then
    export WSLENV="${WSLENV:+$WSLENV:}POSTGRES_PASSWORD:CONTROL_DB_PASSWORD:TELEMETRY_DB_PASSWORD:ACCOUNTS_DB_PASSWORD:GATEWAY_DB_PASSWORD:ACCOUNTS_MIGRATIONS_DB_PASSWORD:GATEWAY_MIGRATIONS_DB_PASSWORD:CONTROL_MIGRATIONS_DB_PASSWORD:TELEMETRY_MIGRATIONS_DB_PASSWORD:MQTT_CONTROL_PASSWORD:MQTT_TELEMETRY_PASSWORD:DEV_GATEWAY_INGRESS_SECRET:DEV_CONTROL_PORT:MAPTILER_API_KEY:AUTH0_DOMAIN:AUTH0_AUDIENCE:AUTH0_CLIENT_ID:AUTH0_CLIENT_SECRET:AUTH0_MANAGEMENT_CLIENT_ID:AUTH0_MANAGEMENT_CLIENT_SECRET:AUTH0_MANAGEMENT_AUDIENCE:AUTH0_DATABASE_CONNECTION:AUTH0_ADMIN_ROLE_ID:AUTH0_BUILDING_CREATOR_ROLE_ID:AUTH0_REVOCATION_CLIENT_ID:AUTH0_REVOCATION_CLIENT_SECRET:AUTH0_INSTRUMENTATION_CLIENT_ID:AUTH0_INSTRUMENTATION_CLIENT_SECRET:AUTH0_BUILDING_INVITATION_CLIENT_ID:AUTH0_BUILDING_INVITATION_CLIENT_SECRET"
fi

prefix="$root/tests/.compose-layout-$$-$RANDOM"
override="$prefix.yaml"
base_model="$prefix-base.json"
dev_model="$prefix-dev.json"
cleanup() { rm -f -- "$override" "$base_model" "$dev_model"; }
trap cleanup EXIT
printf 'services:\n  postgres:\n    ports:\n      - "127.0.0.1:5432:5432"\n' > "$override"
compose=("$docker_cmd" compose --project-directory . --env-file .env.example -p devices -f deploy/docker/compose.yaml)
"${compose[@]}" config --format json > "$base_model"
"${compose[@]}" -f deploy/docker/compose.dev.yaml -f "tests/${override##*/}" config --format json > "$dev_model"

python3 - "$base_model" "$dev_model" "$expected_root" src/gateway/appsettings.json deploy/docker/dev/nginx.conf.template deploy/docker/dev/postgres-init.sql <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as file:
    base = json.load(file)
with open(sys.argv[2], encoding="utf-8") as file:
    dev = json.load(file)

def normalize(value):
    return value.replace("\\", "/").rstrip("/").lower()

root = normalize(sys.argv[3])
with open(sys.argv[4], encoding="utf-8") as file:
    gateway = json.load(file)
with open(sys.argv[5], encoding="utf-8") as file:
    nginx = file.read()
with open(sys.argv[6], encoding="utf-8") as file:
    postgres_init = file.read()
assert base["name"] == "devices"
assert base["volumes"]["postgres-data"]["name"] == "devices_postgres-data"
assert base["volumes"]["mqtt-data"]["name"] == "devices_mqtt-data"
assert normalize(base["services"]["simulator-api"]["build"]["context"]) == root
for service, filename in [
    ("postgres", "postgres-init.sql"),
    ("mqtt", "mosquitto-start.sh"),
    ("nginx", "nginx.conf.template"),
]:
    assert any(
        volume["type"] == "bind"
        and normalize(volume["source"]) == f"{root}/deploy/docker/dev/{filename}"
        for volume in base["services"][service]["volumes"]
    )
assert "ports" not in base["services"]["postgres"]
assert [(port["host_ip"], str(port["published"])) for port in base["services"]["nginx"]["ports"]] == [
    ("127.0.0.1", "5080")
]
assert {"gateway", "simulator-api", "instrumentation-api", "accounts-api", "control-schema-initializer", "telemetry-schema-initializer"}.issubset(base["services"])
assert not {"phase2-provisioner", "phase3-provisioner", "phase6-provisioner", "control-schema-migrator"}.intersection(base["services"])
assert "simulator" not in base["services"] and "instrumentation" not in base["services"]
assert "ports" not in base["services"]["gateway"]
assert "ports" not in base["services"]["simulator-api"]
assert "ports" not in base["services"]["instrumentation-api"]
for service in ("simulator-api", "instrumentation-api"):
    assert base["services"][service]["environment"]["Mqtt__CaCertificatePath"] == "/opt/mqtt-tls/ca.crt"
    assert any(v["target"] == "/opt/mqtt-tls/ca.crt" and v["read_only"]
               for v in base["services"][service]["volumes"])
assert "ports" not in base["services"]["mqtt"]
assert all(v["target"] != "/opt/mqtt-tls/ca.key" for v in base["services"]["mqtt"]["volumes"])
assert base["services"]["instrumentation-api"]["environment"]["Telemetry__SimulatorBaseUrl"] == "http://simulator-api:8080"
assert "ConnectionStrings__ControlMigrations" not in base["services"]["simulator-api"]["environment"]
assert "CONTROL_MIGRATIONS_DB_PASSWORD" not in base["services"]["simulator-api"]["environment"]
assert base["services"]["simulator-api"]["environment"]["ConnectionStrings__Control"].split("Username=")[1].startswith("control_app;")
assert base["services"]["control-schema-initializer"]["environment"]["ConnectionStrings__ControlInitialization"].split("Username=")[1].startswith("control_migrator;")
assert base["services"]["control-schema-initializer"]["command"] == ["--initialize-control"]
assert base["services"]["telemetry-schema-initializer"]["environment"]["ConnectionStrings__TelemetryInitialization"].split("Username=")[1].startswith("telemetry_migrator;")
assert base["services"]["telemetry-schema-initializer"]["command"] == ["--initialize-telemetry"]
assert base["services"]["simulator-api"]["depends_on"]["control-schema-initializer"]["condition"] == "service_completed_successfully"
assert base["services"]["instrumentation-api"]["depends_on"]["telemetry-schema-initializer"]["condition"] == "service_completed_successfully"
assert base["services"]["simulator-api"]["environment"]["BuildingControl__MaxBuildings"] == "10"
assert base["services"]["instrumentation-api"]["environment"]["Telemetry__MaxBuildings"] == "10"
assert "legacy-cleanup" not in postgres_init
assert "telemetry_migrator" in postgres_init
assert base["services"]["instrumentation-api"]["environment"]["Auth0__InstrumentationClientId"] == "development-instrumentation"
assert base["services"]["accounts-api"]["environment"]["ConnectionStrings__Accounts"].split("Username=")[1].startswith("accounts_app;")
assert base["services"]["accounts-api"]["environment"]["ConnectionStrings__AccountsMigrations"].split("Username=")[1].startswith("accounts_migrator;")
assert base["services"]["gateway"]["environment"]["ConnectionStrings__GatewayMigrations"].split("Username=")[1].startswith("gateway_migrator;")
assert base["services"]["accounts-api"]["depends_on"]["postgres"]["condition"] == "service_healthy"
assert base["services"]["gateway"]["depends_on"]["accounts-api"]["condition"] == "service_started"
ingress_secret = base["services"]["gateway"]["environment"]["DevelopmentProxy__IngressSecret"]
assert ingress_secret == base["services"]["nginx"]["environment"]["DEV_GATEWAY_INGRESS_SECRET"]
assert base["services"]["gateway"]["environment"]["BrowserFlowAdmission__Mode"] == "Ingress"
assert base["services"]["gateway"]["environment"]["MAPTILER_API_KEY"] == "Abcdef1234567890"
assert "DevelopmentProxy__Secret" not in base["services"]["gateway"]["environment"]
assert "Simulator__AllowHttpMutations" not in base["services"]["simulator-api"]["environment"]
assert "Simulator__ProxyDevelopment__Enabled" not in base["services"]["simulator-api"]["environment"]
assert "DEV_INSTRUMENTATION_PORT" not in base["services"]["nginx"]["environment"]
assert "gateway" in base["services"]["nginx"]["depends_on"]
assert "gateway" in dev["services"]
assert "shell-frontend" in dev["services"]
assert any(
    volume["type"] == "volume"
    and volume["source"] == "shell-dist"
    and volume["target"].endswith("/src/gateway/wwwroot/dist")
    for volume in dev["services"]["gateway"]["volumes"]
)
for service in ("shell-frontend", "simulator-frontend", "instrumentation-frontend"):
    assert any(
        volume["type"] == "bind"
        and normalize(volume["source"]) == f"{root}/src/shared/frontend"
        for volume in dev["services"][service]["volumes"]
    )
assert gateway["ReverseProxy"]["Routes"]["building-control-api"]["Match"]["Path"] == "/api/building-control/{**catch-all}"
assert gateway["ReverseProxy"]["Routes"]["instrumentation-api"]["Match"]["Path"] == "/api/instrumentation/{**catch-all}"
assert gateway["ReverseProxy"]["Clusters"]["building-control-api"]["Destinations"]["primary"]["Address"] == "http://simulator-api:8080/"
assert gateway["ReverseProxy"]["Clusters"]["instrumentation-api"]["Destinations"]["primary"]["Address"] == "http://instrumentation-api:8080/"
assert nginx.count("listen ") == 1 and "listen 5080 default_server;" in nginx
assert "gateway_upstream gateway" in nginx
assert "proxy_set_header X-Development-Proxy-Secret \"\"" in nginx
assert 'proxy_set_header X-Development-Gateway-Ingress "${DEV_GATEWAY_INGRESS_SECRET}"' in nginx
assert "limit_req_zone $browser_flow_key zone=browser_flow:10m rate=60r/m;" in nginx
assert "limit_req_zone $binary_remote_addr zone=browser_flow_address:10m rate=600r/m;" in nginx
assert "limit_req zone=browser_flow burst=59 nodelay;" in nginx
assert "limit_req zone=browser_flow_address burst=599 nodelay;" in nginx
assert any(
    volume["type"] == "volume"
    and volume["source"] == "simulator-dist"
    and volume["target"].endswith("/src/building-control/ui/wwwroot/dist")
    for volume in dev["services"]["gateway"]["volumes"]
)
assert any(
    volume["type"] == "bind" and normalize(volume["source"]) == f"{root}/src"
    for volume in dev["services"]["simulator-api"]["volumes"]
)
assert [(port["host_ip"], str(port["published"])) for port in dev["services"]["postgres"]["ports"]] == [
    ("127.0.0.1", "5432")
]
print("Compose layout tests passed")
PY
