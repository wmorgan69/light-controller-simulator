#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $- == *x* ]]; then
    printf '%s\n' "Refusing to run with shell tracing enabled." >&2
    exit 2
fi

readonly script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly workspace_root="$(cd -- "$script_dir/.." && pwd -P)"
repo_root="$workspace_root"
manifest_dir="$repo_root/deploy/kubernetes"
readonly expected_namespace="devices-local"
readonly owner_value="devices-kubernetes"

target="" context="" namespace="" kubeconfig="" build_context=""
secrets_file="" settings_file="" images_file=""
mqtt_cert="" mqtt_key="" mqtt_ca="" browser_port="5082"
docker_bin="${DOCKER_BIN:-docker}" kubectl_bin="${KUBECTL_BIN:-kubectl}"
validate_inputs_only=false
source_revision=""
source_commit=""

declare -A settings=() images=() secret_keys=() image_ids=() release_images=()

usage() {
    cat <<'USAGE'
Usage:
  deploy/kubernetes-dev-start.sh --target kiri --context kiri
      --namespace devices-local --kubeconfig PATH
      --build-context DOCKER_CONTEXT --secrets-file PATH
      --settings-file PATH --images-file PATH
      --mqtt-cert PATH --mqtt-key PATH --mqtt-ca PATH
      [--browser-port PORT] [--docker-bin PATH] [--kubectl-bin PATH]
      [--validate-inputs-only]

Builds release-tagged images, verifies content imported into Kiri, creates
resources only in devices-local, and prints (but does not start) a loopback
port-forward command. It never changes a current context, reads Compose .env,
or manages Compose, other namespaces, volumes, or processes.

All configuration inputs are dedicated files outside the repository. Secret,
private-key, and kubeconfig files must be owned by the current user, mode 400
or 600, on the WSL/Linux filesystem. See deploy/kubernetes/README.md.

Options:
  --target TARGET         Only "kiri" is supported
  --context CONTEXT       Must explicitly be "kiri"
  --namespace NAME        Must be "devices-local"
  --kubeconfig PATH       Dedicated protected Kiri kubeconfig (required)
  --build-context NAME    Explicit Docker build-engine context (required)
  --secrets-file PATH      Protected key=value credentials
  --settings-file PATH     Non-secret .NET environment settings
  --images-file PATH       Official base/dependency references pinned by digest
  --mqtt-cert PATH         Broker certificate with SANs mqtt and
                           mqtt.devices-local.svc
  --mqtt-key PATH          Matching private broker key (mode 400 or 600)
  --mqtt-ca PATH           Public CA certificate for the broker certificate
  --browser-port PORT      Loopback port (default: 5082)
  --docker-bin PATH        Docker CLI path (default: docker)
  --kubectl-bin PATH       kubectl path (default: kubectl)
  --validate-inputs-only   Validate protected input files; do not contact a cluster
  --help                   Show this help
USAGE
}

fail() {
    printf 'kubernetes-dev-start.sh: %s\n' "$1" >&2
    exit "${2:-1}"
}

while (($#)); do
    case "$1" in
        --target|--context|--namespace|--kubeconfig|--build-context|--secrets-file|--settings-file|--images-file|--mqtt-cert|--mqtt-key|--mqtt-ca|--browser-port|--docker-bin|--kubectl-bin)
            (($# >= 2)) || fail "missing value for $1" 2
            option="$1" value="$2"
            shift 2
            case "$option" in
                --target) target="$value" ;;
                --context) context="$value" ;;
                --namespace) namespace="$value" ;;
                --kubeconfig) kubeconfig="$value" ;;
                --build-context) build_context="$value" ;;
                --secrets-file) secrets_file="$value" ;;
                --settings-file) settings_file="$value" ;;
                --images-file) images_file="$value" ;;
                --mqtt-cert) mqtt_cert="$value" ;;
                --mqtt-key) mqtt_key="$value" ;;
                --mqtt-ca) mqtt_ca="$value" ;;
                --browser-port) browser_port="$value" ;;
                --docker-bin) docker_bin="$value" ;;
                --kubectl-bin) kubectl_bin="$value" ;;
            esac
            ;;
        --validate-inputs-only) validate_inputs_only=true; shift ;;
        --help) usage; exit 0 ;;
        *) fail "unknown option: $1" 2 ;;
    esac
done

[[ "$target" == kiri ]] || fail "set --target kiri; no other target is supported" 2
[[ "$context" == kiri ]] || fail "--context must explicitly be kiri" 2
[[ "$namespace" == "$expected_namespace" ]] || fail "--namespace must be $expected_namespace" 2
[[ -n "$kubeconfig" && -n "$build_context" ]] || fail "--kubeconfig and --build-context are required" 2
[[ "$browser_port" =~ ^[1-9][0-9]{0,4}$ ]] && ((browser_port <= 65535)) ||
    fail "browser port must be an integer from 1 to 65535" 2
for input in "$kubeconfig" "$secrets_file" "$settings_file" "$images_file" "$mqtt_cert" "$mqtt_key" "$mqtt_ca"; do
    [[ -n "$input" ]] || fail "kubeconfig, secrets, settings, pinned images, and MQTT certificate/key/CA paths are required" 2
done

for tool in git python3 realpath stat openssl sha256sum awk tar; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is required"
done

is_repo_path() {
    case "$1" in "$workspace_root"|"$workspace_root"/*) return 0 ;; *) return 1 ;; esac
}

resolve_file() {
    local kind="$1" supplied="$2" permission="$3" resolved mode owner
    [[ -f "$supplied" && ! -L "$supplied" ]] || fail "$kind must be an existing regular file, not a symlink"
    resolved="$(realpath -e -- "$supplied")" || fail "cannot resolve $kind path"
    is_repo_path "$resolved" && fail "$kind must be outside the repository"
    case "$resolved" in /mnt/[a-zA-Z]/*) fail "$kind must be on the WSL/Linux filesystem" ;; esac
    mode="$(stat -c '%a' -- "$resolved" 2>/dev/null)" || fail "cannot inspect $kind permissions"
    owner="$(stat -c '%u' -- "$resolved" 2>/dev/null)" || fail "cannot inspect $kind owner"
    [[ "$owner" == "$(id -u)" ]] || fail "$kind must be owned by the current user"
    case "$permission" in
        private) [[ "$mode" == 400 || "$mode" == 600 ]] || fail "$kind must have mode 400 or 600" ;;
        public)
            [[ "$mode" == 400 || "$mode" == 440 || "$mode" == 444 || "$mode" == 600 || "$mode" == 640 || "$mode" == 644 ]] ||
                fail "$kind must not be writable by group or other users"
            ;;
    esac
    printf '%s' "$resolved"
}

kubeconfig="$(resolve_file kubeconfig "$kubeconfig" private)"
secrets_file="$(resolve_file secrets-file "$secrets_file" private)"
settings_file="$(resolve_file settings-file "$settings_file" private)"
images_file="$(resolve_file images-file "$images_file" private)"
mqtt_cert="$(resolve_file MQTT-certificate "$mqtt_cert" public)"
mqtt_key="$(resolve_file MQTT-private-key "$mqtt_key" private)"
mqtt_ca="$(resolve_file MQTT-CA "$mqtt_ca" public)"

validate_data_file() {
    local kind="$1" path="$2" line key value
    local -A seen=()
    while IFS= read -r line || [[ -n "$line" ]]; do
        [[ "$line" != *$'\r'* ]] || fail "$kind file must use Unix line endings"
        [[ -z "$line" || "$line" == \#* ]] && continue
        [[ "$line" == *=* ]] || fail "$kind file contains a non-data line"
        key="${line%%=*}" value="${line#*=}"
        [[ "$key" =~ ^[A-Za-z][A-Za-z0-9_]*$ ]] || fail "$kind file contains an invalid key"
        [[ -z "${seen[$key]+present}" ]] || fail "$kind file contains a duplicate key"
        seen["$key"]=1
        case "$kind:$key" in
            secret:POSTGRES_PASSWORD|secret:CONTROL_DB_PASSWORD|secret:CONTROL_MIGRATIONS_DB_PASSWORD|secret:TELEMETRY_DB_PASSWORD|secret:TELEMETRY_MIGRATIONS_DB_PASSWORD|secret:ACCOUNTS_DB_PASSWORD|secret:ACCOUNTS_MIGRATIONS_DB_PASSWORD|secret:GATEWAY_DB_PASSWORD|secret:GATEWAY_MIGRATIONS_DB_PASSWORD|secret:MQTT_CONTROL_PASSWORD|secret:MQTT_TELEMETRY_PASSWORD)
                [[ "$value" =~ ^[0-9a-f]{64}$ ]] || fail "generated database/MQTT credentials must be 64 lowercase hexadecimal characters"
                secret_keys["$key"]=1
                ;;
            secret:DEV_GATEWAY_INGRESS_SECRET)
                [[ "$value" =~ ^[0-9a-f]{64}$ ]] || fail "ingress secret must be 64 lowercase hexadecimal characters"
                secret_keys["$key"]=1
                ;;
            secret:AUTH0_CLIENT_SECRET|secret:AUTH0_MANAGEMENT_CLIENT_SECRET|secret:AUTH0_REVOCATION_CLIENT_SECRET|secret:AUTH0_INSTRUMENTATION_CLIENT_SECRET|secret:AUTH0_BUILDING_INVITATION_CLIENT_SECRET)
                [[ -n "$value" ]] || fail "required Auth0 credentials cannot be empty"
                secret_keys["$key"]=1
                ;;
            settings:Auth0__Domain|settings:Security__Authority|settings:Security__Audience|settings:Auth0__ClientId|settings:Auth0__ManagementClientId|settings:Auth0__ManagementAudience|settings:Auth0__DatabaseConnection|settings:Auth0__AdminRoleId|settings:Auth0__BuildingCreatorRoleId|settings:Auth0__SessionRevocationClientId|settings:Auth0__InstrumentationClientId|settings:Auth0__BuildingInvitationClientId)
                [[ -n "$value" ]] || fail "required settings cannot be empty"
                settings["$key"]="$value"
                ;;
            settings:BuildingControl__MaxBuildings|settings:Telemetry__MaxBuildings)
                [[ "$value" =~ ^[1-9][0-9]?$ ]] && ((value <= 10)) || fail "building limits must be 1 through 10"
                settings["$key"]="$value"
                ;;
            settings:MAPTILER_API_KEY|settings:Map__TileUrl|settings:Map__AttributionText|settings:Map__AttributionUrl)
                settings["$key"]="$value"
                ;;
            images:NODE_BASE_IMAGE|images:DOTNET_SDK_BASE_IMAGE|images:ASPNET_BASE_IMAGE|images:NGINX_BASE_IMAGE|images:POSTGRES_IMAGE|images:MQTT_IMAGE|images:SQUID_IMAGE)
                [[ -n "$value" ]] || fail "pinned image reference cannot be empty"
                images["$key"]="$value"
                ;;
            *) fail "$kind file contains an unsupported key" ;;
        esac
        unset line value
    done < "$path"

    case "$kind" in
        secret)
            for key in POSTGRES_PASSWORD CONTROL_DB_PASSWORD CONTROL_MIGRATIONS_DB_PASSWORD \
                TELEMETRY_DB_PASSWORD TELEMETRY_MIGRATIONS_DB_PASSWORD ACCOUNTS_DB_PASSWORD \
                ACCOUNTS_MIGRATIONS_DB_PASSWORD GATEWAY_DB_PASSWORD GATEWAY_MIGRATIONS_DB_PASSWORD \
                MQTT_CONTROL_PASSWORD MQTT_TELEMETRY_PASSWORD DEV_GATEWAY_INGRESS_SECRET \
                AUTH0_CLIENT_SECRET AUTH0_MANAGEMENT_CLIENT_SECRET AUTH0_REVOCATION_CLIENT_SECRET \
                AUTH0_INSTRUMENTATION_CLIENT_SECRET AUTH0_BUILDING_INVITATION_CLIENT_SECRET; do
                [[ -n "${secret_keys[$key]+present}" ]] || fail "secret file is missing a required key"
            done
            ;;
        settings)
            for key in Auth0__Domain Security__Authority Security__Audience Auth0__ClientId \
                Auth0__ManagementClientId Auth0__ManagementAudience Auth0__DatabaseConnection \
                Auth0__AdminRoleId Auth0__BuildingCreatorRoleId Auth0__SessionRevocationClientId Auth0__InstrumentationClientId \
                Auth0__BuildingInvitationClientId BuildingControl__MaxBuildings Telemetry__MaxBuildings Map__TileUrl; do
                [[ -n "${settings[$key]+present}" ]] || fail "settings file is missing a required key"
            done
            if [[ ! "${settings[MAPTILER_API_KEY]-}" =~ [^[:space:]] ]] &&
                ! printf '%s' "${settings[Map__TileUrl]}" | python3 -c '
import sys
from urllib.parse import urlsplit

tile = sys.stdin.read()
expanded = tile.replace("{z}", "0").replace("{x}", "0").replace("{y}", "0")
if (
    any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in tile)
    or not all(token in tile for token in ("{z}", "{x}", "{y}"))
    or "{" in expanded
    or "}" in expanded
):
    raise SystemExit(1)
try:
    parsed = urlsplit(expanded)
    port = parsed.port
    invalid = (
        parsed.scheme != "https"
        or not parsed.netloc
        or not parsed.hostname
        or (port is not None and not 1 <= port <= 65535)
        or parsed.username is not None
        or parsed.password is not None
        or bool(parsed.fragment)
    )
except ValueError:
    raise SystemExit(1)
if invalid:
    raise SystemExit(1)
'; then
                fail "Map__TileUrl must be an HTTPS tile URL containing {z}, {x}, and {y}, without credentials or a fragment"
            fi
            if ! printf '%s' "${settings[Auth0__Domain]}" | python3 -c '
import ipaddress, re, sys
domain = sys.stdin.read()
labels = domain.split(".")
if len(domain) > 253 or len(labels) < 2 or not all(
    re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
    for label in labels
) or not re.search(r"[a-z]", labels[-1]):
    raise SystemExit(1)
try:
    ipaddress.ip_address(domain)
except ValueError:
    pass
else:
    raise SystemExit(1)
'; then
                fail "Auth0__Domain must be a lowercase DNS hostname without a scheme, port, wildcard, or trailing dot"
            fi
            [[ "${settings[Security__Authority]}" == "https://${settings[Auth0__Domain]}/" ]] ||
                fail "Security__Authority must match the configured Auth0 domain"
            [[ "${settings[Auth0__ManagementAudience]}" == "https://${settings[Auth0__Domain]}/api/v2/" ]] ||
                fail "Auth0__ManagementAudience must match the configured Auth0 domain"
            if [[ ! "${settings[MAPTILER_API_KEY]-}" =~ [^[:space:]] ]] &&
                [[ "${settings[Map__TileUrl]}" != "https://tile.openstreetmap.org/{z}/{x}/{y}.png" ||
                -n "${settings[Map__AttributionText]+present}" ||
                -n "${settings[Map__AttributionUrl]+present}" ]]; then
                [[ -n "${settings[Map__AttributionText]+present}" &&
                    -n "${settings[Map__AttributionUrl]+present}" ]] ||
                    fail "custom map tiles require both Map__AttributionText and Map__AttributionUrl"
                if ! printf '%s\n%s\n' "${settings[Map__AttributionText]}" "${settings[Map__AttributionUrl]}" |
                    python3 -c '
import sys
from urllib.parse import urlsplit

lines = sys.stdin.read().splitlines()
if len(lines) != 2:
    raise SystemExit(1)
text, url = lines
try:
    parsed = urlsplit(url)
    port = parsed.port
    invalid_url = (
        parsed.scheme != "https"
        or not parsed.netloc
        or not parsed.hostname
        or (port is not None and not 1 <= port <= 65535)
        or parsed.username is not None
        or parsed.password is not None
        or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in url)
    )
except ValueError:
    raise SystemExit(1)
utf16_length = len(text.encode("utf-16-le")) // 2
if not text.strip() or utf16_length > 200 or any(ord(char) < 32 or ord(char) == 127 for char in text):
    raise SystemExit(1)
if invalid_url:
    raise SystemExit(1)
'; then
                    fail "map attribution must be nonblank text and an HTTPS URL without credentials"
                fi
            fi
            ;;
        images)
            for key in NODE_BASE_IMAGE DOTNET_SDK_BASE_IMAGE ASPNET_BASE_IMAGE NGINX_BASE_IMAGE POSTGRES_IMAGE MQTT_IMAGE SQUID_IMAGE; do
                [[ -n "${images[$key]+present}" ]] || fail "images file is missing a required key"
            done
            ;;
    esac
    unset key value line
}

validate_data_file secret "$secrets_file"
validate_data_file settings "$settings_file"
validate_data_file images "$images_file"

validate_pinned_image() {
    local key="$1" repository="$2" pattern
    pattern="^(${repository})@sha256:[0-9a-f]{64}$"
    [[ "${images[$key]}" =~ $pattern ]] || fail "$key must use its allow-listed repository and a full sha256 digest"
}
validate_pinned_image NODE_BASE_IMAGE '(node:22-bookworm-slim|docker\.io/library/node:22-bookworm-slim)'
validate_pinned_image DOTNET_SDK_BASE_IMAGE 'mcr\.microsoft\.com/dotnet/sdk:11\.0'
validate_pinned_image ASPNET_BASE_IMAGE 'mcr\.microsoft\.com/dotnet/aspnet:11\.0'
validate_pinned_image NGINX_BASE_IMAGE '(nginx:1\.28-alpine|docker\.io/library/nginx:1\.28-alpine)'
validate_pinned_image POSTGRES_IMAGE '(postgres:18|docker\.io/library/postgres:18)'
validate_pinned_image MQTT_IMAGE '(eclipse-mosquitto:2|docker\.io/library/eclipse-mosquitto:2)'
validate_pinned_image SQUID_IMAGE '(ubuntu/squid:6\.6-24\.04_beta|docker\.io/ubuntu/squid:6\.6-24\.04_beta)'

if ! python3 - "$browser_port" <<'PY'
import socket
import sys
sock = socket.socket()
try:
    sock.bind(("127.0.0.1", int(sys.argv[1])))
except OSError:
    raise SystemExit(1)
finally:
    sock.close()
PY
then
    fail "loopback port $browser_port is occupied; choose an explicit --browser-port value"
fi

openssl x509 -in "$mqtt_cert" -noout -checkhost mqtt >/dev/null 2>&1 ||
    fail "MQTT certificate must be valid for broker service name mqtt"
openssl x509 -in "$mqtt_cert" -noout -checkhost mqtt.devices-local.svc >/dev/null 2>&1 ||
    fail "MQTT certificate must be valid for mqtt.devices-local.svc"
openssl verify -CAfile "$mqtt_ca" "$mqtt_cert" >/dev/null 2>&1 ||
    fail "MQTT certificate does not verify against the supplied public CA"
cert_public_key="$(openssl x509 -in "$mqtt_cert" -pubkey -noout | openssl pkey -pubin -outform DER | sha256sum | awk '{print $1}')"
key_public_key="$(openssl pkey -in "$mqtt_key" -pubout -outform DER | sha256sum | awk '{print $1}')"
[[ -n "$cert_public_key" && "$cert_public_key" == "$key_public_key" ]] ||
    fail "MQTT certificate and private key do not match"

if [[ "$validate_inputs_only" == true ]]; then
    printf '%s\n' "Configuration inputs are valid; no cluster was contacted or changed."
    exit 0
fi

[[ -x "$docker_bin" ]] || command -v "$docker_bin" >/dev/null 2>&1 ||
    fail "Docker CLI not found; pass --docker-bin with its explicit path"
[[ -x "$kubectl_bin" ]] || command -v "$kubectl_bin" >/dev/null 2>&1 ||
    fail "kubectl not found; pass --kubectl-bin with its explicit path"
if [[ "$docker_bin" == *.exe || "$kubectl_bin" == *.exe ]]; then
    command -v wslpath >/dev/null 2>&1 || fail "wslpath is required when invoking native Windows tools from WSL"
fi

if [[ "$kubectl_bin" == *.exe ]]; then
    kubeconfig_native="$(wslpath -w "$kubeconfig")"
else
    kubeconfig_native="$kubeconfig"
fi

kube() { "$kubectl_bin" --kubeconfig "$kubeconfig_native" --context "$context" "$@"; }
kube_ns() { kube --namespace "$namespace" "$@"; }
docker_build() { "$docker_bin" --context "$build_context" "$@"; }
docker_kiri() { "$docker_bin" --context kiri "$@"; }

kubectl_path() {
    if [[ "$kubectl_bin" == *.exe ]]; then
        wslpath -w "$1"
    else
        printf '%s' "$1"
    fi
}

owner_of() {
    kube_ns get "$1" "$2" --ignore-not-found \
        -o 'go-template={{index .metadata.labels "app.kubernetes.io/managed-by"}}' 2>/dev/null
}

require_owned_or_absent() {
    local resource="$1" name="$2" found owner
    found="$(kube_ns get "$resource" "$name" --ignore-not-found -o name)" ||
        fail "cannot check existence of $resource/$name"
    [[ -z "$found" ]] && return
    owner="$(owner_of "$resource" "$name")" || fail "cannot check ownership of $resource/$name"
    [[ "$owner" == "$owner_value" ]] ||
        fail "refusing to adopt existing $resource/$name without the devices-kubernetes ownership label"
}

python_label_manifest() {
    python3 -c '
import json, sys
obj = json.load(sys.stdin)
obj.setdefault("metadata", {}).setdefault("labels", {}).update({
    "app.kubernetes.io/managed-by": "devices-kubernetes",
    "app.kubernetes.io/part-of": "devices-kubernetes",
})
obj["metadata"].setdefault("annotations", {})["devices.kubernetes.io/owner"] = "light-controller-simulator"
json.dump(obj, sys.stdout, separators=(",", ":"))
'
}

verify_cluster() {
    local server nodes storage ready
    server="$(kube config view --minify -o 'jsonpath={.clusters[0].cluster.server}')" ||
        fail "cannot inspect the selected context"
    [[ "$server" == https://127.0.0.1:6443 ]] || fail "context kiri does not point to the verified loopback API"
    ready="$(kube get --raw=/readyz 2>/dev/null)" || fail "Kiri Kubernetes API is not ready"
    [[ "$ready" == *ok* ]] || fail "Kiri API readiness check did not return ok"
    nodes="$(kube get nodes -o json)" || fail "cannot inspect Kubernetes nodes"
    printf '%s' "$nodes" | python3 -c '
import json, sys
nodes = json.load(sys.stdin).get("items", [])
assert len(nodes) == 1
node = nodes[0]
assert node["metadata"]["name"] == "kiri"
assert node["status"]["nodeInfo"]["kubeletVersion"] == "v1.37.1+k3s1"
assert any(c["type"] == "Ready" and c["status"] == "True" for c in node["status"].get("conditions", []))
' || fail "cluster does not match the verified single-node Kiri v0.3.0 profile"
    storage="$(kube get storageclass local-path -o json)" || fail "Kiri local-path StorageClass is unavailable"
    printf '%s' "$storage" | python3 -c '
import json, sys
s = json.load(sys.stdin)
assert s.get("provisioner") == "rancher.io/local-path"
assert s.get("reclaimPolicy") == "Delete"
assert s.get("volumeBindingMode") == "WaitForFirstConsumer"
' || fail "Kiri local-path StorageClass differs from the verified profile"
    kube api-resources --api-group=networking.k8s.io -o name |
        grep -qx networkpolicies.networking.k8s.io ||
        fail "Kubernetes NetworkPolicy API is unavailable"
    docker_kiri exec kiri-k8s /bin/ctr --namespace k8s.io version >/dev/null ||
        fail "Kiri containerd import endpoint is unavailable"
}

verify_capacity() {
    local node_file="$temporary_dir/nodes.json" pods_file="$temporary_dir/pods.json"
    kube get nodes -o json > "$node_file" || fail "cannot read node capacity"
    kube get pods --all-namespaces -o json > "$pods_file" || fail "cannot read scheduled resource requests"
    if ! python3 - "$node_file" "$pods_file" <<'PY'
import json, re, sys
def cpu(v):
    m = re.fullmatch(r"([0-9]+)(m)?", v)
    if not m: raise ValueError("unsupported CPU quantity")
    return int(m.group(1)) if m.group(2) else int(m.group(1)) * 1000
def mem(v):
    m = re.fullmatch(r"([0-9]+)(Ki|Mi|Gi|Ti)?", v)
    if not m: raise ValueError("unsupported memory quantity")
    return int(m.group(1)) * {None:1,"Ki":1024,"Mi":1024**2,"Gi":1024**3,"Ti":1024**4}[m.group(2)]
nodes=json.load(open(sys.argv[1], encoding="utf-8"))["items"]
assert len(nodes) == 1
alloc=nodes[0]["status"]["allocatable"]
used_cpu=used_mem=0
for pod in json.load(open(sys.argv[2], encoding="utf-8"))["items"]:
    if pod["metadata"].get("namespace") == "devices-local" or pod.get("status",{}).get("phase") in ("Succeeded","Failed"):
        continue
    spec=pod["spec"]
    app_cpu=sum(cpu(c.get("resources",{}).get("requests",{}).get("cpu","0")) for c in spec.get("containers",[]))
    app_mem=sum(mem(c.get("resources",{}).get("requests",{}).get("memory","0")) for c in spec.get("containers",[]))
    init_cpu=max((cpu(c.get("resources",{}).get("requests",{}).get("cpu","0")) for c in spec.get("initContainers",[])),default=0)
    init_mem=max((mem(c.get("resources",{}).get("requests",{}).get("memory","0")) for c in spec.get("initContainers",[])),default=0)
    used_cpu+=max(app_cpu,init_cpu)
    used_mem+=max(app_mem,init_mem)
assert cpu(alloc["cpu"])-used_cpu >= 1350*1.15
assert mem(alloc["memory"])-used_mem >= 2016*1024**2*1.15
PY
    then
        fail "Kiri does not have requested resource headroom"
    fi
}

verify_namespace() {
    local found owner
    found="$(kube get namespace "$namespace" --ignore-not-found -o name)" ||
        fail "cannot inspect target namespace"
    [[ -z "$found" ]] && return 1
    owner="$(kube get namespace "$namespace" \
        -o 'go-template={{index .metadata.labels "app.kubernetes.io/managed-by"}}')" ||
        fail "cannot inspect target namespace ownership"
    [[ "$owner" == "$owner_value" ]] ||
        fail "refusing to use existing namespace $namespace without its ownership label"
    return 0
}

check_existing_ownership() {
    local pair kind name
    local resources=(
        "deployment postgres" "deployment mqtt" "deployment simulator-api" "deployment instrumentation-api"
        "deployment accounts-api" "deployment gateway" "deployment nginx" "deployment auth0-proxy"
        "service postgres" "service mqtt" "service simulator-api" "service instrumentation-api"
        "service accounts-api" "service gateway" "service nginx" "service auth0-proxy"
        "persistentvolumeclaim postgres-data" "persistentvolumeclaim mqtt-data" "persistentvolumeclaim gateway-keys"
        "configmap postgres-bootstrap" "configmap mqtt-config" "configmap devices-runtime" "configmap nginx-template"
        "configmap devices-settings" "configmap auth0-proxy-config" "secret devices-secrets" "secret mqtt-broker-tls" "secret mqtt-ca"
        "networkpolicy default-deny" "networkpolicy allow-dns" "networkpolicy auth0-egress"
        "networkpolicy postgres-access" "networkpolicy mqtt-access" "networkpolicy control-ingress"
        "networkpolicy instrumentation-ingress" "networkpolicy accounts-ingress" "networkpolicy gateway-ingress"
        "networkpolicy nginx-ingress" "networkpolicy simulator-egress" "networkpolicy instrumentation-egress"
        "networkpolicy accounts-egress" "networkpolicy gateway-egress" "networkpolicy nginx-egress"
        "networkpolicy schema-jobs-egress" "networkpolicy auth0-proxy-ingress" "networkpolicy auth0-proxy-egress"
    )
    for pair in "${resources[@]}"; do
        read -r kind name <<< "$pair"
        require_owned_or_absent "$kind" "$name"
    done
    check_network_policies
}

check_network_policies() {
    # NetworkPolicies are additive, including policies not created by this
    # deployment. Reject extras instead of assuming default-deny wins.
    kube_ns get networkpolicies -o json | python3 -c '
import json, sys
allowed = {
    "default-deny", "allow-dns", "auth0-egress", "postgres-access", "mqtt-access",
    "control-ingress", "instrumentation-ingress", "accounts-ingress", "gateway-ingress",
    "nginx-ingress", "simulator-egress", "instrumentation-egress", "accounts-egress",
    "gateway-egress", "nginx-egress", "schema-jobs-egress", "auth0-proxy-ingress",
    "auth0-proxy-egress",
}
items = json.load(sys.stdin)["items"]
if any(item["metadata"]["name"] not in allowed for item in items):
    raise SystemExit(1)
' || fail "unexpected NetworkPolicy in target namespace; refusing additive policy bypass"
}

verify_network_policies() {
    local desired
    desired="$(kube_ns create --dry-run=client -k "$(kubectl_path "$1")" -o json)" ||
        fail "cannot render expected NetworkPolicies"
    kube_ns get networkpolicies -o json | python3 -c '
import json, sys
text = sys.argv[1]
decoder = json.JSONDecoder()
objects = []
while text.strip():
    text = text.lstrip()
    obj, end = decoder.raw_decode(text)
    objects.extend(obj["items"] if obj.get("kind") == "List" else [obj])
    text = text[end:]
expected = {obj["metadata"]["name"]: obj["spec"] for obj in objects}
actual = {obj["metadata"]["name"]: obj["spec"] for obj in json.load(sys.stdin)["items"]}
if not expected or expected != actual:
    raise SystemExit(1)
' "$desired" || fail "live NetworkPolicies differ from the rendered policy specifications"
}

validate_egress_controls() {
    local security_json applications_json
    security_json="$(kube_ns create --dry-run=client -k "$(kubectl_path "$1/security")" -o json)" ||
        fail "cannot render NetworkPolicies for egress validation"
    applications_json="$(kube_ns create --dry-run=client -k "$(kubectl_path "$1/applications")" -o json)" ||
        fail "cannot render applications for egress validation"
    if ! python3 - "$security_json" "$applications_json" "${settings[Auth0__Domain]}" <<'PY'
import json, re, sys

def decode_objects(text):
    decoder = json.JSONDecoder()
    result = []
    while text.strip():
        text = text.lstrip()
        item, end = decoder.raw_decode(text)
        result.extend(item.get("items", []) if item.get("kind") == "List" else [item])
        text = text[end:]
    return result

security = decode_objects(sys.argv[1])
apps = decode_objects(sys.argv[2])
domain = sys.argv[3]
api_names = {"simulator-api", "instrumentation-api", "accounts-api", "gateway"}
policies = {
    item.get("metadata", {}).get("name"): item
    for item in security if item.get("kind") == "NetworkPolicy"
}
expected_policy_names = {
    "default-deny", "allow-dns", "auth0-egress", "postgres-access", "mqtt-access",
    "control-ingress", "instrumentation-ingress", "accounts-ingress", "gateway-ingress",
    "nginx-ingress", "simulator-egress", "instrumentation-egress", "accounts-egress",
    "gateway-egress", "nginx-egress", "schema-jobs-egress", "auth0-proxy-ingress",
    "auth0-proxy-egress",
}
if set(policies) != expected_policy_names:
    raise SystemExit(1)

if policies["default-deny"].get("spec") != {
    "podSelector": {},
    "policyTypes": ["Ingress", "Egress"],
}:
    raise SystemExit(1)
if policies["allow-dns"].get("spec") != {
    "podSelector": {},
    "policyTypes": ["Egress"],
    "egress": [{
        "to": [{
            "namespaceSelector": {
                "matchLabels": {"kubernetes.io/metadata.name": "kube-system"},
            },
            "podSelector": {"matchLabels": {"k8s-app": "kube-dns"}},
        }],
        "ports": [
            {"protocol": "UDP", "port": 53},
            {"protocol": "TCP", "port": 53},
        ],
    }],
}:
    raise SystemExit(1)

def pod(name):
    return {"podSelector": {"matchLabels": {"app.kubernetes.io/name": name}}}

def app_ingress(name, sources, port):
    return {
        "podSelector": {"matchLabels": {"app.kubernetes.io/name": name}},
        "policyTypes": ["Ingress"],
        "ingress": [{
            "from": sources,
            "ports": [{"protocol": "TCP", "port": port}],
        }],
    }

expected_ingress_specs = {
    "postgres-access": {
        "podSelector": {"matchLabels": {"app.kubernetes.io/name": "postgres"}},
        "policyTypes": ["Ingress"],
        "ingress": [{
            "from": [{
                "podSelector": {
                    "matchExpressions": [{
                        "key": "app.kubernetes.io/name",
                        "operator": "In",
                        "values": [
                            "simulator-api", "instrumentation-api", "accounts-api", "gateway",
                            "control-schema-initializer", "telemetry-schema-initializer",
                        ],
                    }],
                },
            }],
            "ports": [{"protocol": "TCP", "port": 5432}],
        }],
    },
    "mqtt-access": app_ingress("mqtt", [pod("simulator-api"), pod("instrumentation-api")], 8883),
    "control-ingress": app_ingress("simulator-api", [pod("gateway"), pod("instrumentation-api")], 8080),
    "instrumentation-ingress": app_ingress("instrumentation-api", [pod("gateway")], 8080),
    "accounts-ingress": app_ingress("accounts-api", [pod("gateway"), pod("simulator-api")], 8080),
    "gateway-ingress": app_ingress("gateway", [pod("nginx"), pod("accounts-api")], 8080),
    "nginx-ingress": {
        "podSelector": {"matchLabels": {"app.kubernetes.io/name": "nginx"}},
        "policyTypes": ["Ingress"],
        "ingress": [{
            "from": [{
                "namespaceSelector": {
                    "matchLabels": {"kubernetes.io/metadata.name": "kube-system"},
                },
            }],
            "ports": [{"protocol": "TCP", "port": 5080}],
        }],
    },
    "auth0-proxy-ingress": {
        "podSelector": {"matchLabels": {"app.kubernetes.io/name": "auth0-proxy"}},
        "policyTypes": ["Ingress"],
        "ingress": [{
            "from": [{
                "podSelector": {
                    "matchExpressions": [{
                        "key": "app.kubernetes.io/name",
                        "operator": "In",
                        "values": [
                            "simulator-api", "instrumentation-api", "accounts-api", "gateway",
                        ],
                    }],
                },
            }],
            "ports": [{"protocol": "TCP", "port": 3128}],
        }],
    },
}
for name, expected in expected_ingress_specs.items():
    if policies[name].get("spec") != expected:
        raise SystemExit(1)

for name, policy in policies.items():
    if name == "default-deny" or name in expected_ingress_specs:
        continue
    spec = policy.get("spec", {})
    if spec.get("policyTypes") != ["Egress"] or spec.get("ingress"):
        raise SystemExit(1)

auth0 = policies.get("auth0-egress", {}).get("spec", {})
proxy_egress = policies.get("auth0-proxy-egress", {}).get("spec", {})

if not auth0 or "Egress" not in auth0.get("policyTypes", []):
    raise SystemExit(1)
if auth0.get("egress") != [{
    "to": [{"podSelector": {"matchLabels": {"app.kubernetes.io/name": "auth0-proxy"}}}],
    "ports": [{"protocol": "TCP", "port": 3128}],
}]:
    raise SystemExit(1)
selector = auth0.get("podSelector", {}).get("matchExpressions", [])
if len(selector) != 1 or selector[0].get("key") != "app.kubernetes.io/name":
    raise SystemExit(1)
if selector[0].get("operator") != "In" or set(selector[0].get("values", [])) != api_names:
    raise SystemExit(1)

expected_proxy_egress = [{
    "to": [{
        "ipBlock": {
            "cidr": "0.0.0.0/0",
            "except": [
                "10.0.0.0/8",
                "172.16.0.0/12",
                "192.168.0.0/16",
                "100.64.0.0/10",
                "127.0.0.0/8",
                "169.254.0.0/16",
            ],
        },
    }],
    "ports": [{"protocol": "TCP", "port": 443}],
}]
if proxy_egress.get("egress") != expected_proxy_egress:
    raise SystemExit(1)
if proxy_egress.get("podSelector") != {"matchLabels": {"app.kubernetes.io/name": "auth0-proxy"}}:
    raise SystemExit(1)
if proxy_egress.get("policyTypes") != ["Egress"]:
    raise SystemExit(1)

for name, policy in policies.items():
    spec = policy.get("spec", {})
    for rule in spec.get("egress", []):
        destinations = rule.get("to", [])
        if not destinations:
            raise SystemExit(1)
        for destination in destinations:
            if "ipBlock" in destination and name != "auth0-proxy-egress":
                raise SystemExit(1)

objects = {
    (item.get("kind"), item.get("metadata", {}).get("name")): item
    for item in apps
}
config_map = objects.get(("ConfigMap", "auth0-proxy-config"), {})
squid_config = config_map.get("data", {}).get("squid.conf", "")
expected_squid = [
    "http_port 3128",
    "acl connect_method method CONNECT",
    "acl https_port port 443",
    f"acl auth0_host dstdom_regex -n -i ^{re.escape(domain)}$",
    "http_access allow connect_method https_port auth0_host",
    "http_access deny all",
    "cache deny all",
    "access_log none",
    "cache_log stdio:/dev/stderr",
    "pid_filename /tmp/squid.pid",
    "coredump_dir /tmp",
    "visible_hostname auth0-proxy",
    "max_filedescriptors 1024",
]
actual_squid = [line.strip() for line in squid_config.splitlines() if line.strip() and not line.lstrip().startswith("#")]
if actual_squid != expected_squid:
    raise SystemExit(1)

expected_no_proxy = (
    "localhost,127.0.0.1,::1,simulator-api,instrumentation-api,accounts-api,"
    "gateway,postgres,mqtt,auth0-proxy,.svc,.svc.cluster.local"
)
for name in api_names:
    deployment = objects.get(("Deployment", name), {})
    containers = deployment.get("spec", {}).get("template", {}).get("spec", {}).get("containers", [])
    matches = [container for container in containers if container.get("name") == name]
    if len(matches) != 1:
        raise SystemExit(1)
    env = {item.get("name"): item.get("value") for item in matches[0].get("env", [])}
    if env.get("HTTPS_PROXY") != "http://auth0-proxy:3128" or env.get("NO_PROXY") != expected_no_proxy:
        raise SystemExit(1)
PY
        then
            fail "rendered Auth0 egress controls do not satisfy the required proxy restrictions"
        fi
}

ensure_namespace() {
    if ! verify_namespace; then
        kube create namespace "$namespace" --dry-run=client -o json |
            python_label_manifest |
            kube apply -f - >/dev/null
        kube label namespace "$namespace" app.kubernetes.io/managed-by="$owner_value" \
            app.kubernetes.io/part-of=devices-kubernetes --overwrite >/dev/null
        kube annotate namespace "$namespace" \
            devices.kubernetes.io/owner=light-controller-simulator --overwrite >/dev/null
    fi
}

ensure_credentials() {
    local found owner keys key cert_native key_native ca_native settings_native secrets_native settings_runtime
    found="$(kube_ns get secret devices-secrets --ignore-not-found -o name)" ||
        fail "cannot check runtime Secret"
    if [[ -z "$found" ]]; then
        secrets_native="$secrets_file"
        [[ "$kubectl_bin" != *.exe ]] || secrets_native="$(wslpath -w "$secrets_file")"
        kube_ns create secret generic devices-secrets --from-env-file="$secrets_native" --dry-run=client -o json |
            python_label_manifest | kube_ns apply -f - >/dev/null
    else
        owner="$(owner_of secret devices-secrets)" || fail "cannot inspect runtime Secret ownership"
        [[ "$owner" == "$owner_value" ]] || fail "refusing to replace unowned runtime Secret"
        keys="$(kube_ns get secret devices-secrets \
            -o 'go-template={{range $key, $value := .data}}{{printf "%s\n" $key}}{{end}}')" ||
            fail "cannot inspect runtime Secret key names"
        for key in POSTGRES_PASSWORD CONTROL_DB_PASSWORD CONTROL_MIGRATIONS_DB_PASSWORD \
            TELEMETRY_DB_PASSWORD TELEMETRY_MIGRATIONS_DB_PASSWORD ACCOUNTS_DB_PASSWORD \
            ACCOUNTS_MIGRATIONS_DB_PASSWORD GATEWAY_DB_PASSWORD GATEWAY_MIGRATIONS_DB_PASSWORD \
            MQTT_CONTROL_PASSWORD MQTT_TELEMETRY_PASSWORD DEV_GATEWAY_INGRESS_SECRET \
            AUTH0_CLIENT_SECRET AUTH0_MANAGEMENT_CLIENT_SECRET AUTH0_REVOCATION_CLIENT_SECRET \
            AUTH0_INSTRUMENTATION_CLIENT_SECRET AUTH0_BUILDING_INVITATION_CLIENT_SECRET; do
            [[ "$keys" == *"$key"* ]] || fail "existing runtime Secret is missing a required key"
        done
        printf '%s\n' "Keeping existing runtime credentials; deployment never rotates them."
    fi

    for kind in tls ca; do
        if [[ "$kind" == tls ]]; then name=mqtt-broker-tls; else name=mqtt-ca; fi
        found="$(kube_ns get secret "$name" --ignore-not-found -o name)" ||
            fail "cannot check $name Secret"
        if [[ -n "$found" ]]; then
            owner="$(owner_of secret "$name")" || fail "cannot inspect $name ownership"
            [[ "$owner" == "$owner_value" ]] || fail "refusing to replace unowned Secret $name"
            printf 'Keeping existing Secret %s; certificate rotation is coordinated manually.\n' "$name"
            continue
        fi
        cert_native="$mqtt_cert"; key_native="$mqtt_key"; ca_native="$mqtt_ca"
        if [[ "$kubectl_bin" == *.exe ]]; then
            cert_native="$(wslpath -w "$mqtt_cert")"
            key_native="$(wslpath -w "$mqtt_key")"
            ca_native="$(wslpath -w "$mqtt_ca")"
        fi
        if [[ "$kind" == tls ]]; then
            kube_ns create secret tls "$name" --cert="$cert_native" --key="$key_native" --dry-run=client -o json |
                python_label_manifest | kube_ns apply -f - >/dev/null
        else
            kube_ns create secret generic "$name" --from-file=ca.crt="$ca_native" --dry-run=client -o json |
                python_label_manifest | kube_ns apply -f - >/dev/null
        fi
    done

    settings_runtime="$(mktemp "$temporary_dir/settings.XXXXXXXX")"
    cat -- "$settings_file" > "$settings_runtime"
    printf '\nDEV_CONTROL_PORT=%s\n' "$browser_port" >> "$settings_runtime"
    settings_native="$settings_runtime"
    [[ "$kubectl_bin" != *.exe ]] || settings_native="$(wslpath -w "$settings_runtime")"
    found="$(kube_ns get configmap devices-settings --ignore-not-found -o name)" ||
        fail "cannot check settings ConfigMap"
    if [[ -n "$found" ]]; then
        owner="$(owner_of configmap devices-settings)" || fail "cannot inspect settings ConfigMap ownership"
        [[ "$owner" == "$owner_value" ]] || fail "refusing to update an unowned settings ConfigMap"
    fi
    kube_ns create configmap devices-settings --from-env-file="$settings_native" --dry-run=client -o json |
        python_label_manifest | kube_ns apply -f - >/dev/null
}

canonical_repo() {
    case "$1" in
        node:*|docker.io/library/node:*) printf docker.io/library/node ;;
        nginx:*|docker.io/library/nginx:*) printf docker.io/library/nginx ;;
        postgres:*|docker.io/library/postgres:*) printf docker.io/library/postgres ;;
        eclipse-mosquitto:*|docker.io/library/eclipse-mosquitto:*) printf docker.io/library/eclipse-mosquitto ;;
        ubuntu/squid:*|docker.io/ubuntu/squid:*) printf docker.io/ubuntu/squid ;;
        mcr.microsoft.com/*@*)
            local tagged="${1%%@*}"
            printf '%s' "${tagged%:*}"
            ;;
        *) fail "unsupported pinned image source" ;;
    esac
}

pull_pinned() {
    local key="$1" ref="${images[$1]}" digest repo actual expected
    digest="${ref##*@}"
    repo="$(canonical_repo "$ref")"
    expected="$repo@$digest"
    docker_build pull "$ref" >/dev/null || fail "could not pull the pinned image for $key"
    actual="$(docker_build image inspect --format '{{json .RepoDigests}}' "$ref")" ||
        fail "cannot verify the pinned image for $key"
    printf '%s' "$actual" | python3 -c '
import json, sys
expected = sys.argv[1]
accepted = {expected}
if expected.startswith("docker.io/library/"):
    accepted.add(expected.removeprefix("docker.io/library/"))
if expected.startswith("docker.io/ubuntu/"):
    accepted.add(expected.removeprefix("docker.io/"))
assert accepted.intersection(json.load(sys.stdin) or [])
' "$expected" || fail "downloaded $key image does not match its required digest"
}

remote_archive=""
import_image() {
    local ref="$1" source_context="$2" image_id archive remote node_id native_archive
    image_id="$("$docker_bin" --context "$source_context" image inspect --format '{{.Id}}' "$ref")" ||
        fail "cannot inspect image content"
    [[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Docker returned an invalid image content ID"
    archive="$temporary_dir/image-$RANDOM.tar"
    remote="/tmp/devices-kubernetes-${release}-${RANDOM}.tar"
    remote_archive="$remote"
    native_archive="$archive"
    [[ "$docker_bin" != *.exe ]] || native_archive="$(wslpath -w "$archive")"
    "$docker_bin" --context "$source_context" image save --output "$native_archive" "$ref" >/dev/null ||
        fail "could not create the local image archive"
    docker_kiri cp "$native_archive" "kiri-k8s:$remote" >/dev/null ||
        fail "could not copy the local image archive to Kiri"
    docker_kiri exec kiri-k8s /bin/ctr --namespace k8s.io images import "$remote" >/dev/null ||
        fail "Kiri rejected the local image archive"
    node_id="$(docker_kiri exec kiri-k8s crictl inspecti --output go-template --template '{{.status.id}}' "$ref")" ||
        fail "cannot inspect the imported Kiri image"
    [[ "$node_id" == "$image_id" ]] || fail "imported image content does not match the verified Docker image ID"
    image_ids["$ref"]="$image_id"
    docker_kiri exec kiri-k8s rm -f -- "$remote" >/dev/null ||
        fail "could not remove the temporary image archive created for this release"
    remote_archive=""
    rm -f -- "$archive"
}

ensure_new_release_tag() {
    local ref="$1"
    if docker_build image inspect --format '{{.Id}}' "$ref" >/dev/null 2>&1; then
        fail "generated Docker release tag already exists; refusing to reuse it"
    fi
    if docker_kiri exec kiri-k8s crictl inspecti "$ref" >/dev/null 2>&1; then
        fail "generated Kiri release tag already exists; refusing to reuse it"
    fi
}

build_and_import() {
    local revision target ref id docker_root dockerfile
    local -a targets=(simulator instrumentation accounts gateway proxy)
    revision="$source_revision"
    release="r${revision}-$(date -u +%s)-$(openssl rand -hex 4)"
    [[ "$release" =~ ^[a-z0-9-]{1,34}$ ]] || fail "invalid generated release tag"
    for key in NODE_BASE_IMAGE DOTNET_SDK_BASE_IMAGE ASPNET_BASE_IMAGE NGINX_BASE_IMAGE POSTGRES_IMAGE MQTT_IMAGE SQUID_IMAGE; do
        pull_pinned "$key"
    done
    for pair in "POSTGRES_IMAGE:postgres" "MQTT_IMAGE:mqtt" "SQUID_IMAGE:auth0-proxy"; do
        key="${pair%%:*}"; target="${pair#*:}"
        id="$(docker_build image inspect --format '{{.Id}}' "${images[$key]}")" ||
            fail "cannot inspect source dependency image"
        ref="devices-k8s/$target:$release"
        ensure_new_release_tag "$ref"
        docker_build image tag "$id" "$ref" >/dev/null || fail "cannot assign a unique image release tag"
        import_image "$ref" "$build_context"
        release_images["$key"]="$ref"
    done
    for target in "${targets[@]}"; do
        ref="devices-k8s/$target:$release"
        ensure_new_release_tag "$ref"
        docker_root="$repo_root"
        dockerfile="$repo_root/Dockerfile"
        if [[ "$docker_bin" == *.exe ]]; then
            docker_root="$(wslpath -w "$repo_root")"
            dockerfile="$(wslpath -w "$repo_root/Dockerfile")"
        fi
        docker_build build --pull --platform linux/amd64 \
            --build-arg "NODE_BASE_IMAGE=${images[NODE_BASE_IMAGE]}" \
            --build-arg "DOTNET_SDK_BASE_IMAGE=${images[DOTNET_SDK_BASE_IMAGE]}" \
            --build-arg "ASPNET_BASE_IMAGE=${images[ASPNET_BASE_IMAGE]}" \
            --build-arg "NGINX_BASE_IMAGE=${images[NGINX_BASE_IMAGE]}" \
            --target "$target" --label "org.opencontainers.image.revision=$revision" \
            --tag "$ref" --file "$dockerfile" "$docker_root" >/dev/null ||
            fail "Docker build failed for target $target"
        import_image "$ref" "$build_context"
        release_images["$target"]="$ref"
    done
}

render_overlay() {
    local root="$temporary_dir/kubernetes"
    mkdir -m 700 -- "$root"
    cp -R -- "$manifest_dir/." "$root/"
    python3 - "$root" "$release" "${release_images[POSTGRES_IMAGE]}" "${release_images[MQTT_IMAGE]}" \
        "${release_images[simulator]}" "${release_images[instrumentation]}" "${release_images[accounts]}" \
        "${release_images[gateway]}" "${release_images[proxy]}" "${release_images[SQUID_IMAGE]}" \
        "${settings[Auth0__Domain]}" <<'PY'
from pathlib import Path
import re, sys
root=Path(sys.argv[1]); release=sys.argv[2]
images={
 "devices-k8s/postgres:placeholder":sys.argv[3],
 "devices-k8s/mqtt:placeholder":sys.argv[4],
 "devices-k8s/simulator:placeholder":sys.argv[5],
 "devices-k8s/instrumentation:placeholder":sys.argv[6],
 "devices-k8s/accounts:placeholder":sys.argv[7],
 "devices-k8s/gateway:placeholder":sys.argv[8],
 "devices-k8s/proxy:placeholder":sys.argv[9],
 "devices-k8s/auth0-proxy:placeholder":sys.argv[10],
}
domain=sys.argv[11]
for path in list(root.rglob("*.yaml")) + [root / "overlays/kiri/applications/squid.conf"]:
    text=path.read_text(encoding="utf-8")
    for old,new in images.items(): text=text.replace(old,new)
    text=text.replace("AUTH0_DOMAIN_REGEX_PLACEHOLDER", re.escape(domain))
    text=text.replace("AUTH0_DOMAIN_PLACEHOLDER", domain)
    if path.name=="schema-jobs.yaml":
        text=re.sub(r"(?m)^  name: (control|telemetry)-schema-initializer$",
                    rf"  name: \1-schema-initializer-{release}",text)
    path.write_text(text,encoding="utf-8")
PY
}

verify_running_image() {
    local label="$1" ref="$2" expected pods
    expected="${image_ids[$ref]}"
    pods="$(kube_ns get pods -l "app.kubernetes.io/name=$label" -o json)" ||
        fail "cannot verify running image content for $label"
    printf '%s' "$pods" | python3 -c '
import json, sys
expected=sys.argv[1]
items=json.load(sys.stdin).get("items",[])
assert items
for pod in items:
    statuses=pod.get("status",{}).get("containerStatuses",[])+pod.get("status",{}).get("initContainerStatuses",[])
    assert statuses
    for status in statuses: assert status.get("imageID","").endswith(expected)
' "$expected" || fail "$label pod image does not match verified local image content"
}

rollout() {
    kube_ns rollout status "deployment/$1" --timeout="$2" ||
        fail "deployment/$1 did not become ready; resources are retained for diagnosis"
}

temporary_dir="$(mktemp -d)"
chmod 700 "$temporary_dir"
release=""
cleanup() {
    local status=$?
    trap - EXIT
    if [[ -n "$remote_archive" && -n "$release" ]]; then
        docker_kiri exec kiri-k8s rm -f -- "$remote_archive" >/dev/null 2>&1 || true
    fi
    [[ ! -d "$temporary_dir" ]] || rm -rf -- "$temporary_dir"
    exit "$status"
}
trap cleanup EXIT

snapshot_source() {
    local changes source_dir
    changes="$(git -C "$workspace_root" status --porcelain --untracked-files=all)" ||
        fail "cannot inspect the source worktree"
    [[ -z "$changes" ]] ||
        fail "source worktree has uncommitted or untracked changes; commit or discard them before deployment"
    source_commit="$(git -C "$workspace_root" rev-parse --verify HEAD)" ||
        fail "cannot identify the committed source revision"
    [[ "$source_commit" =~ ^[0-9a-f]{40,64}$ ]] ||
        fail "Git returned an invalid source commit identifier"
    source_revision="${source_commit:0:12}"
    source_dir="$temporary_dir/source"
    mkdir -m 700 -- "$source_dir"
    git -C "$workspace_root" archive --format=tar "$source_commit" | tar -xf - -C "$source_dir" ||
        fail "cannot create the committed source snapshot"
    repo_root="$source_dir"
    manifest_dir="$repo_root/deploy/kubernetes"
}

snapshot_source
verify_cluster
verify_capacity
if verify_namespace; then check_existing_ownership; fi

# Server-side dry-run uses the existing default namespace and placeholder images.
# It validates API schemas without persisting resources or needing Auth0 secrets.
cp -R -- "$manifest_dir/." "$temporary_dir/kubernetes-dryrun"
python3 - "$temporary_dir/kubernetes-dryrun/overlays/kiri" <<'PY'
from pathlib import Path
import sys
for path in Path(sys.argv[1]).rglob("kustomization.yaml"):
    path.write_text(path.read_text(encoding="utf-8").replace("namespace: devices-local","namespace: default"),
                    encoding="utf-8")
PY
kube --namespace default apply --dry-run=server \
    -k "$(kubectl_path "$temporary_dir/kubernetes-dryrun/overlays/kiri")" >/dev/null ||
    fail "Kiri server-side dry-run failed; no resources were deployed"

build_and_import
render_overlay
rendered="$temporary_dir/kubernetes/overlays/kiri"
validate_egress_controls "$rendered"

# Recheck ownership just before namespaced changes. The default deny policy is
# installed before any workload starts; the Kiri CNI was separately verified.
if verify_namespace; then check_existing_ownership; fi
ensure_namespace
check_network_policies

for resource in \
    "deployment postgres" "deployment mqtt" "deployment simulator-api" "deployment instrumentation-api" \
    "deployment accounts-api" "deployment gateway" "deployment nginx" "deployment auth0-proxy" \
    "service postgres" "service mqtt" "service simulator-api" "service instrumentation-api" \
    "service accounts-api" "service gateway" "service nginx" "service auth0-proxy" \
    "persistentvolumeclaim postgres-data" "persistentvolumeclaim mqtt-data" "persistentvolumeclaim gateway-keys" \
    "configmap postgres-bootstrap" "configmap mqtt-config" "configmap devices-runtime" "configmap nginx-template" "configmap auth0-proxy-config" \
    "networkpolicy default-deny" "networkpolicy allow-dns" "networkpolicy auth0-egress" \
    "networkpolicy postgres-access" "networkpolicy mqtt-access" "networkpolicy control-ingress" \
    "networkpolicy instrumentation-ingress" "networkpolicy accounts-ingress" "networkpolicy gateway-ingress" \
    "networkpolicy nginx-ingress" "networkpolicy simulator-egress" "networkpolicy instrumentation-egress" \
    "networkpolicy accounts-egress" "networkpolicy gateway-egress" "networkpolicy nginx-egress" \
    "networkpolicy schema-jobs-egress" "networkpolicy auth0-proxy-ingress" "networkpolicy auth0-proxy-egress"; do
    read -r kind name <<< "$resource"
    require_owned_or_absent "$kind" "$name"
done
ensure_credentials

kube_ns apply -k "$(kubectl_path "$rendered/security")" >/dev/null ||
    fail "NetworkPolicy manifests could not be applied"
verify_network_policies "$rendered/security"
kube_ns apply -k "$(kubectl_path "$rendered/database")" >/dev/null ||
    fail "PostgreSQL or MQTT manifests could not be applied"
rollout postgres 300s
rollout mqtt 180s
verify_running_image postgres "${release_images[POSTGRES_IMAGE]}"
verify_running_image mqtt "${release_images[MQTT_IMAGE]}"
kube_ns apply -k "$(kubectl_path "$rendered/shared")" >/dev/null ||
    fail "shared runtime configuration could not be applied"
kube_ns apply -k "$(kubectl_path "$rendered/jobs")" >/dev/null ||
    fail "schema initialization Jobs could not be applied"
for job in "control-schema-initializer-$release" "telemetry-schema-initializer-$release"; do
    if ! kube_ns wait --for=condition=complete "job/$job" --timeout=300s; then
        printf 'Schema initialization did not complete: %s\n' "$job" >&2
        printf '%s\n' "Dependent applications were not started; failed and running Jobs are retained."
        printf '%s\n' "Inspect status before logs; runtime diagnostics may include sensitive details." >&2
        fail "schema initialization failed or timed out"
    fi
done
kube_ns apply -k "$(kubectl_path "$rendered/applications")" >/dev/null ||
    fail "application manifests could not be applied"
rollout auth0-proxy 180s
verify_running_image auth0-proxy "${release_images[SQUID_IMAGE]}"
rollout simulator-api 300s
rollout instrumentation-api 300s
rollout accounts-api 300s
rollout gateway 300s
for pair in "simulator-api:simulator" "instrumentation-api:instrumentation" "accounts-api:accounts" "gateway:gateway"; do
    verify_running_image "${pair%%:*}" "${release_images[${pair#*:}]}"
done
kube_ns apply -k "$(kubectl_path "$rendered/edge")" >/dev/null ||
    fail "loopback NGINX manifests could not be applied"
rollout nginx 180s
verify_running_image nginx "${release_images[proxy]}"

printf '\nDeployment is ready.\nContext: %s\nNamespace: %s\nRelease: %s\n' "$context" "$namespace" "$release"
printf 'Browser URL (after port-forward): http://localhost:%s/\n' "$browser_port"
printf 'Run this foreground command in another terminal:\n'
if [[ "$kubectl_bin" == *.exe ]]; then
    printf '%q --kubeconfig %q --context %q --namespace %q port-forward --address 127.0.0.1 service/nginx %q\n' \
        "$kubectl_bin" "$kubeconfig_native" "$context" "$namespace" "$browser_port:5080"
else
    printf '%q --kubeconfig %q --context %q --namespace %q port-forward --address 127.0.0.1 service/nginx %q\n' \
        "$kubectl_bin" "$kubeconfig" "$context" "$namespace" "$browser_port:5080"
fi
