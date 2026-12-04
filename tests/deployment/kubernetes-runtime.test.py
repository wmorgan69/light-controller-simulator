#!/usr/bin/env python3
"""Exercise deployment failure gates with isolated fake kubectl and Docker CLIs."""

import io
import json
import os
from pathlib import Path
import socket
import subprocess
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parents[2]
ENTRYPOINT = ROOT / "deploy" / "kubernetes-dev-start.sh"
IMAGE_ID = "sha256:" + "a" * 64
MOCK_ARCHIVE_DIRECTORY: tempfile.TemporaryDirectory | None = None
MOCK_ARCHIVE_PATH: Path | None = None

KUBECTL = r"""#!/usr/bin/env python3
import json, os, re, sys, yaml
from pathlib import Path

args = sys.argv[1:]
with open(os.environ["MOCK_KUBECTL_LOG"], "a", encoding="utf-8") as log:
    log.write(json.dumps(args) + "\n")

while args and args[0] in ("--kubeconfig", "--context", "--namespace"):
    option = args.pop(0)
    if not args:
        raise SystemExit(2)
    args.pop(0)

def emit(value):
    print(value)

def policies():
    root = Path(os.environ["MOCK_REPO"]) / "deploy/kubernetes"
    docs = list(yaml.safe_load_all((root / "base/policies/policies.yaml").read_text()))
    docs += list(yaml.safe_load_all((root / "overlays/kiri/security/proxy-policies.yaml").read_text()))
    patch = yaml.safe_load((root / "overlays/kiri/security/auth0-egress-patch.yaml").read_text())
    next(doc for doc in docs if doc["metadata"]["name"] == "auth0-egress")["spec"]["egress"] = patch["spec"]["egress"]
    if os.environ.get("MOCK_BAD_PROXY_POLICY"):
        next(doc for doc in docs if doc["metadata"]["name"] == "auth0-egress")["spec"]["egress"] = [{
            "to": [{"ipBlock": {"cidr": "0.0.0.0/0"}}],
            "ports": [{"protocol": "TCP", "port": 443}],
        }]
    if os.environ.get("MOCK_PERMISSIVE_DEFAULT_DENY"):
        next(doc for doc in docs if doc["metadata"]["name"] == "default-deny")["spec"] = {
            "podSelector": {},
            "policyTypes": ["Ingress"],
            "egress": [{}],
        }
    if os.environ.get("MOCK_INGRESS_ON_EGRESS_POLICY"):
        policy = next(doc for doc in docs if doc["metadata"]["name"] == "simulator-egress")
        policy["spec"]["policyTypes"] = ["Ingress", "Egress"]
        policy["spec"]["ingress"] = [{}]
    if os.environ.get("MOCK_BROADER_PROXY_INGRESS"):
        next(doc for doc in docs if doc["metadata"]["name"] == "auth0-proxy-ingress")["spec"]["ingress"] = [{
            "from": [{}],
            "ports": [{"protocol": "TCP", "port": 3128}],
        }]
    if os.environ.get("MOCK_EXTRA_RENDERED_POLICY"):
        docs.append({
            "apiVersion": "networking.k8s.io/v1",
            "kind": "NetworkPolicy",
            "metadata": {"name": "unexpected-proxy-access"},
            "spec": {
                "podSelector": {"matchLabels": {"app.kubernetes.io/name": "auth0-proxy"}},
                "policyTypes": ["Ingress"],
                "ingress": [{"from": [{}], "ports": [{"protocol": "TCP", "port": 3128}]}],
            },
        })
    return docs

def node():
    return {
        "metadata": {"name": "kiri"},
        "status": {
            "nodeInfo": {"kubeletVersion": "v1.37.1+k3s1"},
            "conditions": [{"type": "Ready", "status": "True"}],
            "allocatable": {"cpu": "8", "memory": "16Gi"},
        },
    }

if args[:1] == ["config"]:
    emit("https://wrong.example:6443" if os.environ.get("MOCK_WRONG_API") else "https://127.0.0.1:6443")
elif args[:1] == ["get"] and "--raw=/readyz" in args:
    emit("ok")
elif args[:1] == ["get"] and len(args) > 1 and args[1] == "nodes":
    emit(json.dumps({"items": [node()]}))
elif args[:1] == ["get"] and len(args) > 1 and args[1] == "pods":
    if "-l" in args:
        emit(json.dumps({"items": [{
            "status": {"containerStatuses": [{"imageID": os.environ["MOCK_IMAGE_ID"]}]}
        }]}))
    else:
        emit('{"items":[]}')
elif args[:1] == ["get"] and len(args) > 1 and args[1] == "storageclass":
    emit(json.dumps({
        "provisioner": "rancher.io/local-path",
        "reclaimPolicy": "Delete",
        "volumeBindingMode": "WaitForFirstConsumer",
    }))
elif args[:2] == ["get", "networkpolicies"]:
    items = policies() if (Path(os.environ["MOCK_STATE"]) / "security-applied").exists() else []
    if os.environ.get("MOCK_EXTRA_POLICY"):
        items.append({"metadata": {"name": "unexpected-allow-all"}})
    if items and os.environ.get("MOCK_DRIFT_POLICY"):
        next(doc for doc in items if doc["metadata"]["name"] == "default-deny")["spec"]["egress"] = [{}]
    emit(json.dumps({"items": items}))
elif args[:1] == ["get"] and len(args) > 1 and args[1] == "namespace":
    if os.environ.get("MOCK_FOREIGN_NAMESPACE"):
        emit("namespace/devices-local" if "--ignore-not-found" in args else "foreign-owner")
    elif os.environ.get("MOCK_OWNED_NAMESPACE") or os.environ.get("MOCK_FOREIGN_RESOURCE"):
        emit("namespace/devices-local" if "--ignore-not-found" in args else "devices-kubernetes")
    elif "--ignore-not-found" in args:
        emit("")
    else:
        emit("devices-kubernetes")
elif args[:1] == ["get"] and len(args) > 2 and args[1:3] == ["deployment", "postgres"]:
    if os.environ.get("MOCK_FOREIGN_RESOURCE"):
        emit("deployment.apps/postgres" if "--ignore-not-found" in args else "foreign-owner")
    else:
        emit("")
elif args[:1] == ["get"] and "--ignore-not-found" in args and "-o" in args and args[args.index("-o") + 1] == "name":
    emit("")
elif args[:1] == ["api-resources"]:
    emit("networkpolicies.networking.k8s.io")
elif args[:1] == ["apply"] and "--dry-run=server" in args and os.environ.get("MOCK_FAIL_DRYRUN"):
    raise SystemExit(1)
elif args[:1] == ["apply"] and "-k" in args and Path(args[args.index("-k") + 1]).name == "security":
    (Path(os.environ["MOCK_STATE"]) / "security-applied").touch()
elif args[:1] == ["apply"] and "-k" in args and Path(args[args.index("-k") + 1]).name == "jobs":
    root = Path(args[args.index("-k") + 1]).parents[2]
    for path in root.rglob("schema-jobs.yaml"):
        for job in yaml.safe_load_all(path.read_text()):
            name = job["metadata"]["name"]
            assert len(name) <= 63 and re.fullmatch(r"[a-z0-9]([-a-z0-9]*[a-z0-9])?", name), name
elif args[:1] == ["apply"] and "-k" in args and Path(args[args.index("-k") + 1]).name == "applications":
    directory = Path(args[args.index("-k") + 1])
    config = (directory / "squid.conf").read_text()
    assert "# provenance-snapshot-only" in config
    assert r"^tenant\.example\.invalid$" in config
    assert "AUTH0_DOMAIN" not in config
    proxy = (directory / "auth0-proxy.yaml").read_text()
    assert "devices-k8s/auth0-proxy:placeholder" not in proxy
    assert "devices-k8s/auth0-proxy:r" in proxy
    assert "devices.kubernetes.io/auth0-domain: tenant.example.invalid" in proxy
    patch = (directory / "proxy-env.yaml").read_text()
    assert patch.count("devices.kubernetes.io/auth0-domain: tenant.example.invalid") == 4
elif args[:1] == ["create"] and "-k" in args:
    directory = Path(args[args.index("-k") + 1])
    if directory.name == "security":
        assert "# provenance-security-snapshot-only" in (directory / "proxy-policies.yaml").read_text()
        if os.environ.get("MOCK_CONCATENATED_POLICIES"):
            emit("\n".join(json.dumps(policy) for policy in policies()))
        else:
            emit(json.dumps({"kind": "List", "items": policies()}))
    elif directory.name == "applications":
        config = (directory / "squid.conf").read_text()
        assert "# provenance-snapshot-only" in config
        if os.environ.get("MOCK_BAD_PROXY_CONFIG"):
            config = config.replace(
                "http_access allow connect_method https_port auth0_host",
                "http_access allow all",
            )
        objects = [{
            "apiVersion": "v1",
            "kind": "ConfigMap",
            "metadata": {"name": "auth0-proxy-config"},
            "data": {"squid.conf": config},
        }]
        patches = list(yaml.safe_load_all((directory / "proxy-env.yaml").read_text()))
        for patch in patches:
            name = patch["metadata"]["name"]
            containers = patch["spec"]["template"]["spec"]["containers"]
            env = containers[0]["env"]
            if os.environ.get("MOCK_BAD_PROXY_ENV"):
                env[0]["value"] = "http://untrusted.example:8080"
            objects.append({
                "apiVersion": "apps/v1",
                "kind": "Deployment",
                "metadata": {"name": name},
                "spec": {"template": {"spec": {"containers": [{
                    "name": name,
                    "env": env,
                }]}}},
            })
        emit(json.dumps({"kind": "List", "items": objects}))
    else:
        raise SystemExit(2)
elif args[:1] == ["create"] and "-o" in args and args[args.index("-o") + 1] == "json":
    if any(arg.startswith("--from-env-file=") for arg in args) and any(
        arg.startswith(("--from-file=", "--from-literal=")) for arg in args
    ):
        print("from-env-file cannot be combined with from-file or from-literal", file=sys.stderr)
        raise SystemExit(1)
    if args[1:3] == ["configmap", "devices-settings"]:
        source = next(arg.split("=", 1)[1] for arg in args if arg.startswith("--from-env-file="))
        values = dict(
            line.split("=", 1) for line in Path(source).read_text().splitlines()
            if line and not line.startswith("#")
        )
        assert values["DEV_CONTROL_PORT"] == os.environ["MOCK_BROWSER_PORT"]
    resource = args[1] if len(args) > 1 else "Resource"
    emit(json.dumps({"apiVersion": "v1", "kind": resource.title(), "metadata": {"name": "mock"}}))
elif args[:1] == ["wait"]:
    raise SystemExit(1 if os.environ.get("MOCK_FAIL_SCHEMA") else 0)
elif args[:1] == ["rollout"] and os.environ.get("MOCK_FAIL_ROLLOUT"):
    raise SystemExit(1)
elif args[:1] == ["apply"] and "-f" in args:
    sys.stdin.read()
else:
    raise SystemExit(0)
"""

DOCKER = r"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
with open(os.environ["MOCK_DOCKER_LOG"], "a", encoding="utf-8") as log:
    log.write(json.dumps(args) + "\n")
if args[:1] == ["--context"]:
    args = args[2:]

state = Path(os.environ["MOCK_STATE"])
tags_path = state / "docker-tags.json"
try:
    tags = set(json.loads(tags_path.read_text(encoding="utf-8")))
except FileNotFoundError:
    tags = set()

def save_tags():
    tags_path.write_text(json.dumps(sorted(tags)), encoding="utf-8")

def digest_repository(ref):
    if ref.startswith("node:") or ref.startswith("docker.io/library/node:"):
        return "docker.io/library/node"
    if ref.startswith("nginx:") or ref.startswith("docker.io/library/nginx:"):
        return "docker.io/library/nginx"
    if ref.startswith("postgres:") or ref.startswith("docker.io/library/postgres:"):
        return "docker.io/library/postgres"
    if ref.startswith("eclipse-mosquitto:") or ref.startswith("docker.io/library/eclipse-mosquitto:"):
        return "docker.io/library/eclipse-mosquitto"
    if ref.startswith("ubuntu/squid:") or ref.startswith("docker.io/ubuntu/squid:"):
        return "docker.io/ubuntu/squid"
    if ref.startswith("mcr.microsoft.com/"):
        return ref.split("@", 1)[0].rsplit(":", 1)[0]
    return ""

if args[:1] == ["pull"]:
    raise SystemExit(0)
if args[:2] == ["image", "inspect"]:
    ref = args[-1]
    fmt = args[args.index("--format") + 1] if "--format" in args else ""
    if fmt == "{{json .RepoDigests}}":
        repo = digest_repository(ref)
        if not repo:
            raise SystemExit(1)
        if os.environ.get("MOCK_SHORT_REPOSITORY"):
            repo = repo.removeprefix("docker.io/library/")
        if os.environ.get("MOCK_WRONG_REPOSITORY"):
            repo = "untrusted.example/node"
        wrong_digest = os.environ.get("MOCK_WRONG_DIGEST") or (
            os.environ.get("MOCK_BAD_SQUID_DIGEST") and "ubuntu/squid:" in ref
        )
        digest = "sha256:" + "b" * 64 if wrong_digest else ref.split("@", 1)[1]
        print(json.dumps([repo + "@" + digest]))
    elif ref.startswith("devices-k8s/") and ref not in tags:
        raise SystemExit(1)
    else:
        print(os.environ["MOCK_IMAGE_ID"])
    raise SystemExit(0)
if args[:2] == ["image", "tag"]:
    tags.add(args[-1])
    save_tags()
    raise SystemExit(0)
if args[:2] == ["image", "save"]:
    output = args[args.index("--output") + 1]
    Path(output).write_bytes(b"mock image archive")
    raise SystemExit(0)
if args[:1] == ["build"]:
    assert (Path(args[-1]) / "provenance-marker.txt").read_text() == "committed-snapshot\n"
    tags.add(args[args.index("--tag") + 1])
    save_tags()
    raise SystemExit(0)
if args[:1] == ["cp"]:
    raise SystemExit(0)
if args[:1] == ["exec"]:
    if "images" in args and "import" in args and os.environ.get("MOCK_FAIL_IMPORT"):
        raise SystemExit(1)
    if "crictl" in args and "inspecti" in args:
        if "--output" in args:
            if os.environ.get("MOCK_BAD_SQUID_IMPORT") and "auth0-proxy:" in args[-1]:
                print("sha256:" + "b" * 64)
            else:
                print(os.environ["MOCK_IMAGE_ID"])
        else:
            raise SystemExit(1)
    raise SystemExit(0)
raise SystemExit(0)
"""

GIT = r"""#!/usr/bin/env python3
import os, sys
from pathlib import Path

args = sys.argv[1:]
if args[:1] == ["-C"]:
    args = args[2:]
if args[:1] == ["status"]:
    if args != ["status", "--porcelain", "--untracked-files=all"]:
        raise SystemExit(2)
    if os.environ.get("MOCK_DIRTY_PATH"):
        print(f'{os.environ.get("MOCK_DIRTY_STATUS", " M")} {os.environ["MOCK_DIRTY_PATH"]}')
    raise SystemExit(0)
if args == ["rev-parse", "--verify", "HEAD"]:
    print("deadbeefcafe" + "0" * 28)
    raise SystemExit(0)
if args == ["archive", "--format=tar", "deadbeefcafe" + "0" * 28]:
    sys.stdout.buffer.write(Path(os.environ["MOCK_ARCHIVE_PATH"]).read_bytes())
    raise SystemExit(0)
raise SystemExit(0)
"""


def write_private(path: Path, text: str, mode: int = 0o600) -> None:
    path.write_text(text, encoding="utf-8")
    path.chmod(mode)

def mock_source_archive() -> Path:
    global MOCK_ARCHIVE_DIRECTORY, MOCK_ARCHIVE_PATH
    if MOCK_ARCHIVE_PATH is not None:
        return MOCK_ARCHIVE_PATH
    MOCK_ARCHIVE_DIRECTORY = tempfile.TemporaryDirectory(prefix="kubernetes-source-archive-")
    MOCK_ARCHIVE_PATH = Path(MOCK_ARCHIVE_DIRECTORY.name) / "source.tar"

    def include_source(info: tarfile.TarInfo) -> tarfile.TarInfo | None:
        parts = Path(info.name).parts
        excluded = {".git", ".vs", "node_modules", "bin", "obj", "TestResults", "dist"}
        basename = Path(info.name).name
        if any(part in excluded for part in parts):
            return None
        if info.name in {
            "deploy/kubernetes/overlays/kiri/applications/squid.conf",
            "deploy/kubernetes/overlays/kiri/security/proxy-policies.yaml",
        }:
            return None
        if basename in {".env", ".secrets"} or basename.startswith(".env."):
            return None
        if basename.endswith((".db", ".db-shm", ".db-wal")):
            return None
        return info

    with tarfile.open(MOCK_ARCHIVE_PATH, "w") as archive:
        for name in (
            ".dockerignore", "Dockerfile", "package.json", "package-lock.json",
            "tsconfig.json", "tsconfig.tests.json", "vite.config.js",
            "database", "src", "tests", "deploy",
        ):
            archive.add(ROOT / name, arcname=name, recursive=True, filter=include_source)
        config_path = "deploy/kubernetes/overlays/kiri/applications/squid.conf"
        config_bytes = (ROOT / config_path).read_bytes() + b"\n# provenance-snapshot-only\n"
        config_info = tarfile.TarInfo(config_path)
        config_info.size = len(config_bytes)
        config_info.mode = 0o644
        archive.addfile(config_info, io.BytesIO(config_bytes))
        security_path = "deploy/kubernetes/overlays/kiri/security/proxy-policies.yaml"
        security_bytes = (ROOT / security_path).read_bytes() + b"\n# provenance-security-snapshot-only\n"
        security_info = tarfile.TarInfo(security_path)
        security_info.size = len(security_bytes)
        security_info.mode = 0o644
        archive.addfile(security_info, io.BytesIO(security_bytes))
        marker_bytes = b"committed-snapshot\n"
        marker_info = tarfile.TarInfo("provenance-marker.txt")
        marker_info.size = len(marker_bytes)
        marker_info.mode = 0o644
        archive.addfile(marker_info, io.BytesIO(marker_bytes))
    return MOCK_ARCHIVE_PATH


def create_case(root: Path) -> tuple[Path, Path, dict[str, str]]:
    config = root / "config"
    config.mkdir(mode=0o700)
    bin_dir = root / "bin"
    bin_dir.mkdir(mode=0o700)
    kubectl = bin_dir / "kubectl"
    docker = bin_dir / "docker"
    git = bin_dir / "git"
    write_private(kubectl, KUBECTL, 0o700)
    write_private(docker, DOCKER, 0o700)
    write_private(git, GIT, 0o700)

    write_private(config / "kubeconfig", "mock kubeconfig\n")
    secret_lines = [
        f"{key}={'0' * 64}"
        for key in (
            "POSTGRES_PASSWORD", "CONTROL_DB_PASSWORD", "CONTROL_MIGRATIONS_DB_PASSWORD",
            "TELEMETRY_DB_PASSWORD", "TELEMETRY_MIGRATIONS_DB_PASSWORD", "ACCOUNTS_DB_PASSWORD",
            "ACCOUNTS_MIGRATIONS_DB_PASSWORD", "GATEWAY_DB_PASSWORD", "GATEWAY_MIGRATIONS_DB_PASSWORD",
            "MQTT_CONTROL_PASSWORD", "MQTT_TELEMETRY_PASSWORD", "DEV_GATEWAY_INGRESS_SECRET",
        )
    ]
    secret_lines.extend(
        f"{key}=unit-test-secret"
        for key in (
            "AUTH0_CLIENT_SECRET", "AUTH0_MANAGEMENT_CLIENT_SECRET", "AUTH0_REVOCATION_CLIENT_SECRET",
            "AUTH0_INSTRUMENTATION_CLIENT_SECRET", "AUTH0_BUILDING_INVITATION_CLIENT_SECRET",
        )
    )
    write_private(config / "secrets.env", "\n".join(secret_lines) + "\n")
    settings = [
        "Auth0__Domain=tenant.example.invalid",
        "Security__Authority=https://tenant.example.invalid/",
        "Security__Audience=https://devices-api.example",
        "Auth0__ClientId=test-client",
        "Auth0__ManagementClientId=test-management",
        "Auth0__ManagementAudience=https://tenant.example.invalid/api/v2/",
        "Auth0__DatabaseConnection=Username-Password-Authentication",
        "Auth0__AdminRoleId=rol_test",
        "Auth0__BuildingCreatorRoleId=rol_creator_test",
        "Auth0__SessionRevocationClientId=test-revocation",
        "Auth0__InstrumentationClientId=test-instrumentation",
        "Auth0__BuildingInvitationClientId=test-invitation",
        "BuildingControl__MaxBuildings=10",
        "Telemetry__MaxBuildings=10",
        "Map__TileUrl=https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    ]
    write_private(config / "settings.env", "\n".join(settings) + "\n")
    digest = "a" * 64
    images = [
        f"NODE_BASE_IMAGE=node:22-bookworm-slim@sha256:{digest}",
        f"DOTNET_SDK_BASE_IMAGE=mcr.microsoft.com/dotnet/sdk:11.0@sha256:{digest}",
        f"ASPNET_BASE_IMAGE=mcr.microsoft.com/dotnet/aspnet:11.0@sha256:{digest}",
        f"NGINX_BASE_IMAGE=nginx:1.28-alpine@sha256:{digest}",
        f"POSTGRES_IMAGE=postgres:18@sha256:{digest}",
        f"MQTT_IMAGE=eclipse-mosquitto:2@sha256:{digest}",
        f"SQUID_IMAGE=ubuntu/squid:6.6-24.04_beta@sha256:{digest}",
    ]
    write_private(config / "images.env", "\n".join(images) + "\n")

    key = config / "broker.key"
    cert = config / "broker.crt"
    subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-keyout", str(key), "-out", str(cert), "-subj", "/CN=mqtt",
            "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "subjectAltName=DNS:mqtt,DNS:mqtt.devices-local.svc",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    key.chmod(0o600)
    cert.chmod(0o644)
    ca = config / "ca.crt"
    ca.write_bytes(cert.read_bytes())
    ca.chmod(0o644)

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        browser_port = str(sock.getsockname()[1])
    state = root / "state"
    state.mkdir(mode=0o700)
    env = os.environ.copy()
    env.update(
        {
            "MOCK_STATE": str(state),
            "MOCK_KUBECTL_LOG": str(root / "kubectl.log"),
            "MOCK_DOCKER_LOG": str(root / "docker.log"),
            "MOCK_IMAGE_ID": IMAGE_ID,
            "MOCK_BROWSER_PORT": browser_port,
            "MOCK_REPO": str(ROOT),
            "MOCK_ARCHIVE_PATH": str(mock_source_archive()),
            "PATH": str(bin_dir) + os.pathsep + os.environ.get("PATH", ""),
        }
    )
    (root / "kubectl.log").touch(mode=0o600)
    (root / "docker.log").touch(mode=0o600)
    args = [
        str(ENTRYPOINT),
        "--target", "kiri", "--context", "kiri", "--namespace", "devices-local",
        "--kubeconfig", str(config / "kubeconfig"), "--build-context", "kiri",
        "--secrets-file", str(config / "secrets.env"), "--settings-file", str(config / "settings.env"),
        "--images-file", str(config / "images.env"), "--mqtt-cert", str(cert),
        "--mqtt-key", str(key), "--mqtt-ca", str(ca), "--browser-port", browser_port,
        "--docker-bin", str(docker), "--kubectl-bin", str(kubectl),
    ]
    return config, root, {"env": env, "args": args}


def calls(path: Path) -> list[list[str]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def run_case(scenario: str, mutate: dict[str, str], expected: str, *, must_not_apply: bool) -> None:
    with tempfile.TemporaryDirectory(prefix="kubernetes-runtime-test-") as directory:
        root = Path(directory)
        root.chmod(0o700)
        _, _, data = create_case(root)
        env = data["env"]
        env.update(mutate)
        result = subprocess.run(
            data["args"],
            cwd=ROOT,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )
        combined = result.stdout + result.stderr
        assert "DEV_CONTROL_PORT=" not in (root / "config/settings.env").read_text()
        assert result.returncode != 0, f"{scenario} unexpectedly succeeded"
        kube_calls = calls(root / "kubectl.log")
        docker_calls = calls(root / "docker.log")
        assert expected in combined, (
            f"{scenario} did not report expected failure: {combined}\n"
            f"kubectl calls: {kube_calls}\n"
            f"docker calls: {docker_calls}"
        )
        if scenario == "foreign namespace":
            assert not any(
                any(operation in call for operation in ("pull", "build", "tag", "save"))
                for call in docker_calls
            ), "foreign namespace check must precede image building"
        if scenario == "foreign resource":
            assert not any(
                any(operation in call for operation in ("pull", "build", "tag", "save"))
                for call in docker_calls
            ), "foreign resource check must precede image building"
        if scenario in {
            "dirty application source",
            "dirty egress policy",
            "dirty Docker image input",
        }:
            assert not any(
                any(operation in call for operation in ("pull", "build", "tag", "save"))
                for call in docker_calls
            ), "dirty application image inputs must be rejected before image operations"
        if scenario == "server-side dry-run failure":
            assert any("apply" in call and "--dry-run=server" in call for call in kube_calls)
            assert not any("apply" in call and "--dry-run=server" not in call for call in kube_calls)
            assert not any(any(operation in call for operation in ("pull", "build", "tag", "save")) for call in docker_calls)
        if scenario == "Kiri import failure":
            assert any("apply" in call and "--dry-run=server" in call for call in kube_calls)
            assert not any(
                "apply" in call and "-k" in call and "--dry-run=server" not in call
                for call in kube_calls
            )
        if scenario == "schema Job failure":
            assert any("jobs" in " ".join(call) and "apply" in call for call in kube_calls)
            assert not any("applications" in " ".join(call) and "apply" in call for call in kube_calls)
            assert not any("edge" in " ".join(call) and "apply" in call for call in kube_calls)
        if scenario == "database rollout failure":
            assert any("database" in " ".join(call) and "apply" in call for call in kube_calls)
            assert not any("shared" in " ".join(call) and "apply" in call for call in kube_calls)
            assert not any("applications" in " ".join(call) and "apply" in call for call in kube_calls)
        if scenario == "drift in managed network policy":
            assert any("security" in " ".join(call) and "apply" in call for call in kube_calls)
            assert not any("database" in " ".join(call) and "apply" in call for call in kube_calls)
        if must_not_apply:
            assert not any("apply" in call and "--dry-run=server" not in call for call in kube_calls)


def main() -> None:
    run_case(
        "wrong API",
        {"MOCK_WRONG_API": "1"},
        "context kiri does not point to the verified loopback API",
        must_not_apply=True,
    )
    run_case(
        "foreign namespace",
        {"MOCK_FOREIGN_NAMESPACE": "1"},
        "refusing to use existing namespace devices-local without its ownership label",
        must_not_apply=True,
    )
    run_case(
        "foreign resource",
        {"MOCK_OWNED_NAMESPACE": "1", "MOCK_FOREIGN_RESOURCE": "1"},
        "refusing to adopt existing deployment/postgres without the devices-kubernetes ownership label",
        must_not_apply=True,
    )
    run_case(
        "unexpected additive network policy",
        {"MOCK_OWNED_NAMESPACE": "1", "MOCK_EXTRA_POLICY": "1"},
        "unexpected NetworkPolicy in target namespace",
        must_not_apply=True,
    )
    run_case(
        "drift in managed network policy",
        {"MOCK_DRIFT_POLICY": "1"},
        "live NetworkPolicies differ from the rendered policy specifications",
        must_not_apply=False,
    )
    run_case(
        "server-side dry-run failure",
        {"MOCK_FAIL_DRYRUN": "1"},
        "Kiri server-side dry-run failed; no resources were deployed",
        must_not_apply=False,
    )
    run_case(
        "Kiri import failure",
        {"MOCK_FAIL_IMPORT": "1"},
        "Kiri rejected the local image archive",
        must_not_apply=True,
    )
    run_case(
        "dirty application source",
        {"MOCK_DIRTY_PATH": "src/gateway/Program.cs"},
        "source worktree has uncommitted or untracked changes",
        must_not_apply=True,
    )
    run_case(
        "dirty egress policy",
        {
            "MOCK_DIRTY_PATH": "deploy/kubernetes/overlays/kiri/security/auth0-egress-patch.yaml",
            "MOCK_DIRTY_STATUS": "??",
        },
        "source worktree has uncommitted or untracked changes",
        must_not_apply=True,
    )
    run_case(
        "dirty Docker image input",
        {"MOCK_DIRTY_PATH": "deploy/docker/dev/nginx-check.sh"},
        "source worktree has uncommitted or untracked changes",
        must_not_apply=True,
    )
    run_case(
        "permissive API egress policy",
        {"MOCK_BAD_PROXY_POLICY": "1"},
        "rendered Auth0 egress controls do not satisfy the required proxy restrictions",
        must_not_apply=True,
    )
    run_case(
        "permissive default deny policy",
        {"MOCK_PERMISSIVE_DEFAULT_DENY": "1"},
        "rendered Auth0 egress controls do not satisfy the required proxy restrictions",
        must_not_apply=True,
    )
    run_case(
        "ingress added to egress policy",
        {"MOCK_INGRESS_ON_EGRESS_POLICY": "1"},
        "rendered Auth0 egress controls do not satisfy the required proxy restrictions",
        must_not_apply=True,
    )
    run_case(
        "broadened proxy ingress policy",
        {"MOCK_BROADER_PROXY_INGRESS": "1"},
        "rendered Auth0 egress controls do not satisfy the required proxy restrictions",
        must_not_apply=True,
    )
    run_case(
        "additional permissive rendered policy",
        {"MOCK_EXTRA_RENDERED_POLICY": "1"},
        "rendered Auth0 egress controls do not satisfy the required proxy restrictions",
        must_not_apply=True,
    )
    run_case(
        "permissive Squid ACL",
        {"MOCK_BAD_PROXY_CONFIG": "1"},
        "rendered Auth0 egress controls do not satisfy the required proxy restrictions",
        must_not_apply=True,
    )
    run_case(
        "application proxy bypass",
        {"MOCK_BAD_PROXY_ENV": "1"},
        "rendered Auth0 egress controls do not satisfy the required proxy restrictions",
        must_not_apply=True,
    )
    run_case(
        "short Docker Hub repository",
        {"MOCK_SHORT_REPOSITORY": "1", "MOCK_FAIL_IMPORT": "1"},
        "Kiri rejected the local image archive",
        must_not_apply=True,
    )
    run_case(
        "wrong image digest",
        {"MOCK_SHORT_REPOSITORY": "1", "MOCK_WRONG_DIGEST": "1"},
        "downloaded NODE_BASE_IMAGE image does not match its required digest",
        must_not_apply=True,
    )
    run_case(
        "wrong image repository",
        {"MOCK_WRONG_REPOSITORY": "1"},
        "downloaded NODE_BASE_IMAGE image does not match its required digest",
        must_not_apply=True,
    )
    run_case(
        "wrong proxy digest",
        {"MOCK_BAD_SQUID_DIGEST": "1"},
        "downloaded SQUID_IMAGE image does not match its required digest",
        must_not_apply=True,
    )
    run_case(
        "proxy import content mismatch",
        {"MOCK_BAD_SQUID_IMPORT": "1"},
        "imported image content does not match the verified Docker image ID",
        must_not_apply=True,
    )
    run_case(
        "schema Job failure",
        {"MOCK_FAIL_SCHEMA": "1"},
        "schema initialization failed or timed out",
        must_not_apply=False,
    )
    run_case(
        "database rollout failure",
        {"MOCK_FAIL_ROLLOUT": "1"},
        "deployment/postgres did not become ready",
        must_not_apply=False,
    )
    for concatenated in (False, True):
        with tempfile.TemporaryDirectory(prefix="kubernetes-runtime-test-") as directory:
            root = Path(directory)
            root.chmod(0o700)
            _, _, data = create_case(root)
            if concatenated:
                data["env"]["MOCK_CONCATENATED_POLICIES"] = "1"
            result = subprocess.run(data["args"], cwd=ROOT, env=data["env"], text=True, capture_output=True)
            assert result.returncode == 0, result.stdout + result.stderr
            kube_calls = calls(root / "kubectl.log")
            docker_calls = calls(root / "docker.log")
            assert any("deployment/auth0-proxy" in call and "rollout" in call for call in kube_calls)
            assert any("auth0-proxy" in " ".join(call) and "inspecti" in call for call in docker_calls)
    print("Kubernetes mocked runtime tests passed (24 failure gates, 2 rendered deployments)")


if __name__ == "__main__":
    main()
