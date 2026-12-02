#!/usr/bin/env python3
from pathlib import Path
import re
import yaml

ROOT = Path(__file__).resolve().parents[2]
KUBE = ROOT / "deploy" / "kubernetes"

expected_defaults = {
    "NODE_BASE_IMAGE": "node:22-bookworm-slim",
    "DOTNET_SDK_BASE_IMAGE": "mcr.microsoft.com/dotnet/sdk:11.0",
    "ASPNET_BASE_IMAGE": "mcr.microsoft.com/dotnet/aspnet:11.0",
    "NGINX_BASE_IMAGE": "nginx:1.28-alpine",
}
dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
for name, default in expected_defaults.items():
    assert re.search(rf"^ARG {name}={re.escape(default)}$", dockerfile, re.MULTILINE)

assert (KUBE / "base" / "db" / "postgres-init.sql").read_bytes() == (
    ROOT / "deploy" / "docker" / "dev" / "postgres-init.sql"
).read_bytes()
assert (ROOT / "deploy" / "kubernetes-dev-start.sh").is_file()
assert not (KUBE / "deploy.sh").exists()

documents = []
for path in list((KUBE / "base").rglob("*.yaml")) + list((KUBE / "overlays").rglob("*.yaml")):
    for doc in yaml.safe_load_all(path.read_text(encoding="utf-8")):
        if isinstance(doc, dict) and doc.get("apiVersion") != "kustomize.config.k8s.io/v1beta1":
            documents.append(doc)

deployments = [doc for doc in documents if doc.get("kind") == "Deployment"]
assert deployments
for deployment in deployments:
    spec = deployment["spec"]
    assert spec.get("replicas") == 1
    assert spec["strategy"]["type"] == "Recreate"

mqtt = next(doc for doc in deployments if doc["metadata"]["name"] == "mqtt")["spec"]["template"]["spec"]
prepare = next(
    container for container in mqtt["initContainers"]
    if container["name"] == "generate-password-file"
)
scratch = next((mount for mount in prepare["volumeMounts"] if mount["mountPath"] == "/tmp"), None)
assert scratch is not None and not scratch.get("readOnly"), "Mosquitto password hashing needs writable /tmp"
assert any(volume["name"] == scratch["name"] and "emptyDir" in volume for volume in mqtt["volumes"])
assert prepare["securityContext"]["readOnlyRootFilesystem"] is True
broker_config = dict(
    line.split(maxsplit=1)
    for line in (KUBE / "base/broker/mosquitto.conf").read_text().splitlines() if line
)
acl_path = broker_config["acl_file"]
broker = next(container for container in mqtt["containers"] if container["name"] == "mqtt")
acl_mount = next(
    mount for mount in broker["volumeMounts"]
    if acl_path.startswith(mount["mountPath"] + "/")
)
assert any(
    volume["name"] == acl_mount["name"] and "emptyDir" in volume
    for volume in mqtt["volumes"]
), "Mosquitto ACL must be a regular runtime file, not a projected ConfigMap symlink"
for setting, secret_key in (("certfile", "tls.crt"), ("keyfile", "tls.key")):
    path = broker_config[setting]
    mount = next(mount for mount in broker["volumeMounts"] if path.startswith(mount["mountPath"] + "/"))
    volume = next(volume for volume in mqtt["volumes"] if volume["name"] == mount["name"])
    projected = {item["path"]: item["key"] for item in volume["secret"].get("items", [])}
    assert projected.get(path.removeprefix(mount["mountPath"] + "/")) == secret_key

services = [doc for doc in documents if doc.get("kind") == "Service"]
assert services
assert all(service["spec"].get("type", "ClusterIP") == "ClusterIP" for service in services)
assert not any(doc.get("kind") in {"Ingress", "NodePort", "LoadBalancer"} for doc in documents)

policies = {doc["metadata"]["name"]: doc for doc in documents if doc.get("kind") == "NetworkPolicy"}
required_policies = {
    "default-deny", "allow-dns", "auth0-egress", "postgres-access", "mqtt-access",
    "control-ingress", "instrumentation-ingress", "accounts-ingress", "gateway-ingress",
    "nginx-ingress", "simulator-egress", "instrumentation-egress", "accounts-egress",
    "gateway-egress", "nginx-egress", "schema-jobs-egress",
}
assert required_policies.issubset(policies)
deny = policies["default-deny"]["spec"]
assert deny["podSelector"] == {}
assert set(deny["policyTypes"]) == {"Ingress", "Egress"}
for policy in policies.values():
    labels = policy["metadata"]["labels"]
    assert labels["app.kubernetes.io/managed-by"] == "devices-kubernetes"

base_documents = []
for path in (KUBE / "base").rglob("*.yaml"):
    base_documents.extend(
        doc for doc in yaml.safe_load_all(path.read_text(encoding="utf-8"))
        if isinstance(doc, dict)
    )
for pvc in (doc for doc in base_documents if doc.get("kind") == "PersistentVolumeClaim"):
    assert pvc["spec"]["accessModes"] == ["ReadWriteOnce"]

def walk(value):
    if isinstance(value, dict):
        yield value
        for nested in value.values():
            yield from walk(nested)
    elif isinstance(value, list):
        for nested in value:
            yield from walk(nested)

for doc in documents:
    for item in walk(doc):
        assert item.get("hostNetwork") is not True
        assert "hostPath" not in item

entrypoint = (ROOT / "deploy" / "kubernetes-dev-start.sh").read_text(encoding="utf-8")
assert "apply --dry-run=server" in entrypoint
assert "temporary_dir/kubernetes-dryrun/overlays/kiri" in entrypoint
assert "refusing to adopt existing" in entrypoint
assert "generated Docker release tag already exists" in entrypoint
assert "generated Kiri release tag already exists" in entrypoint
assert "did not become ready" in entrypoint
assert "schema initialization failed or timed out" in entrypoint
assert "rollout status" in entrypoint and "--timeout=" in entrypoint
assert "Keeping existing runtime credentials" in entrypoint
assert "docker compose" not in entrypoint
assert "prune" not in entrypoint
assert "delete namespace" not in entrypoint
stages = [
    entrypoint.index('kube_ns apply -k "$(kubectl_path "$rendered/security")"'),
    entrypoint.index('kube_ns apply -k "$(kubectl_path "$rendered/database")"'),
    entrypoint.index('kube_ns apply -k "$(kubectl_path "$rendered/jobs")"'),
    entrypoint.index('kube_ns apply -k "$(kubectl_path "$rendered/applications")"'),
    entrypoint.index('kube_ns apply -k "$(kubectl_path "$rendered/edge")"'),
]
assert stages == sorted(stages)

overlay = (KUBE / "overlays" / "kiri" / "kustomization.yaml").read_text(encoding="utf-8")
assert "  - security\n" in overlay
assert "  - edge\n" in overlay

print("Kubernetes manifest and Compose-compatibility tests passed")
