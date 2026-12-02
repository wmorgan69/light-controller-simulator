#!/usr/bin/env python3
"""Exercise the development ingress through an isolated published loopback port."""

import base64
import http.client
import pathlib
import socket
import subprocess
import unittest
import uuid


ROOT = pathlib.Path(__file__).resolve().parents[2]
IMAGE = "devices-nginx:latest"


def docker(*args):
    return subprocess.run(
        ["docker", *args], check=True, text=True, capture_output=True
    ).stdout.strip()


def identifier(number):
    return base64.urlsafe_b64encode(number.to_bytes(32, "big")).rstrip(b"=").decode()


class BrowserFlowIngressTests(unittest.TestCase):
    def setUp(self):
        prefix = "devices-flow-test-" + uuid.uuid4().hex[:12]
        self.network = prefix
        self.proxy = prefix + "-proxy"
        self.gateway = prefix + "-gateway"
        self.addCleanup(self.cleanup)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            self.port = listener.getsockname()[1]
        docker("network", "create", self.network)
        # A stub verifies ingress header handling; it does not implement gateway authentication.
        config = """
server {
    listen 8080;
    if ($http_x_development_gateway_ingress != '""" + "a" * 64 + """') { return 500; }
    if ($http_authorization != "") { return 500; }
    location ~* ^/auth/mfa/popup/?$ {
        if ($cookie_devices_session != "stub") { return 401; }
        if ($http_x_csrf != "1") { return 403; }
        return 204;
    }
    location / { return 204; }
}
"""
        docker(
            "run", "-d", "--pull", "never", "--name", self.gateway,
            "--network", self.network, "--network-alias", "gateway",
            "--entrypoint", "sh", IMAGE, "-c",
            "printf '%s' \"$1\" > /etc/nginx/conf.d/default.conf; exec nginx -g 'daemon off;'",
            "sh", config,
        )
        template = ROOT / "deploy" / "docker" / "dev" / "nginx.conf.template"
        docker(
            "run", "-d", "--pull", "never", "--name", self.proxy,
            "--network", self.network,
            "-p", f"127.0.0.1:{self.port}:5080",
            "-e", f"DEV_CONTROL_PORT={self.port}",
            "-e", "DEV_GATEWAY_INGRESS_SECRET=" + "a" * 64,
            "-e", "NGINX_ENVSUBST_FILTER=^(DEV_CONTROL_PORT|DEV_GATEWAY_INGRESS_SECRET)$",
            "-v", f"{template}:/etc/nginx/templates/default.conf.template:ro",
            IMAGE,
        )
        docker("exec", self.proxy, "nginx", "-t")
        self.connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        self.addCleanup(self.connection.close)

    def cleanup(self):
        subprocess.run(["docker", "rm", "-f", self.proxy], capture_output=True)
        subprocess.run(["docker", "rm", "-f", self.gateway], capture_output=True)
        subprocess.run(["docker", "network", "rm", self.network], capture_output=True)

    def request(self, path, cookie=None, headers=None, method="GET", session=False):
        headers = dict(headers or {})
        headers["Host"] = f"localhost:{self.port}"
        if cookie is not None:
            headers["Cookie"] = "devices_flow=" + cookie
        if session:
            headers["Cookie"] = headers.get("Cookie", "") + "; devices_session=stub"
            headers["X-CSRF"] = "1"
        self.connection.request(method, path, headers=headers)
        response = self.connection.getresponse()
        response.read()
        return response.status

    def test_browser_isolation_and_normalized_routes(self):
        a, b = identifier(1), identifier(2)
        self.assertEqual(400, self.request("/auth/login", a, {"X-Forwarded-For": "192.0.2.1"}))
        self.assertEqual(400, self.request("/auth/mfa/popup", b, {"Forwarded": "for=192.0.2.2"}, "POST"))
        codes = [self.request("/auth/login", a) for _ in range(90)]
        self.assertIn(204, codes)
        self.assertIn(429, codes)
        self.assertEqual(429, self.request("/auth/%6cogin?returnUrl=%2F", a))
        self.assertEqual(429, self.request("//auth/./login", a))
        self.assertEqual(429, self.request("/AUTH/MFA/POPUP/", a, method="POST", session=True))
        self.assertEqual(204, self.request("/auth/mfa/popup", b, {
            "Authorization": "Bearer untrusted", "X-Development-Gateway-Ingress": "untrusted"
        }, "POST", session=True))
        self.assertEqual(400, self.request("/auth/login", a, {"X-Forwarded-For": "198.51.100.7"}))
        self.assertEqual(204, self.request("/auth/mfa/popup/status", a, method="POST"))

    def test_absent_and_malformed_identifiers_share_bootstrap_limit(self):
        invalid = [None, "malformed", "A" * 42 + "B"]
        codes = [self.request("/auth/login", invalid[i % len(invalid)]) for i in range(90)]
        self.assertIn(204, codes)
        self.assertEqual(429, codes[-1])

    def test_cycled_identifiers_hit_address_backstop(self):
        codes = [self.request("/auth/login", None if i < 10 else identifier(i)) for i in range(800)]
        self.assertIn(204, codes)
        self.assertIn(429, codes)
        self.assertEqual(429, self.request("/auth/mfa/popup", identifier(1000), method="POST"))


if __name__ == "__main__":
    unittest.main()
