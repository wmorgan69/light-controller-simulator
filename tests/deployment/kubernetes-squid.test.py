#!/usr/bin/env python3
"""Exercise the Kiri Squid ACL locally; pass a previously pulled, pinned image."""

import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import time
import uuid


ROOT = Path(__file__).resolve().parents[2]
image = os.environ["SQUID_TEST_IMAGE"]
assert re.fullmatch(r"(?:docker\.io/)?ubuntu/squid:6\.6-24\.04_beta@sha256:[0-9a-f]{64}", image)
name = "devices-squid-test-" + uuid.uuid4().hex[:12]

with tempfile.TemporaryDirectory() as temporary:
    config = Path(temporary) / "squid.conf"
    template = (ROOT / "deploy/kubernetes/overlays/kiri/applications/squid.conf").read_text()
    config.write_text(template.replace("AUTH0_DOMAIN_REGEX_PLACEHOLDER", r"tenant\.example\.invalid"))
    try:
        subprocess.run([
            "docker", "run", "--detach", "--rm", "--name", name,
            "--read-only", "--tmpfs", "/tmp:rw,mode=1777",
            "--user", "584792:584792", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges",
            "--add-host", "tenant.example.invalid:127.0.0.1",
            "--publish", "127.0.0.1::3128",
            "--mount", f"type=bind,source={config},target=/etc/squid/squid.conf,readonly",
            "--entrypoint", "/usr/sbin/squid", image,
            "-N", "-f", "/etc/squid/squid.conf",
        ], check=True, stdout=subprocess.DEVNULL)
        published = subprocess.check_output(["docker", "port", name, "3128/tcp"], text=True).strip()
        port = int(published.rsplit(":", 1)[1])

        def request(target: str, method: str = "CONNECT") -> int:
            with socket.create_connection(("127.0.0.1", port), timeout=5) as client:
                client.sendall(f"{method} {target} HTTP/1.1\r\nHost: {target}\r\n\r\n".encode())
                return int(client.recv(4096).split(b" ", 2)[1])

        for attempt in range(50):
            try:
                # The allowed name resolves only to the container's loopback, where
                # no HTTPS server is listening: Squid must attempt it and return 503.
                allowed = request("tenant.example.invalid:443")
                break
            except (ConnectionError, OSError):
                time.sleep(0.1)
        else:
            raise AssertionError("Squid did not start")
        assert allowed == 503, allowed
        for target in ("other.example.invalid:443", "x.tenant.example.invalid:443",
                       "tenant.example.invalid.evil:443", "127.0.0.1:443",
                       "tenant.example.invalid:80"):
            assert request(target) == 403, target
        assert request("http://tenant.example.invalid/", "GET") == 403
        print("Squid CONNECT hostname and port enforcement tests passed")
    finally:
        subprocess.run(["docker", "stop", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
