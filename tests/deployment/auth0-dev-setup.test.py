import importlib.util
import io
import os
import select
import signal
import subprocess
import sys
import unittest
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("auth0_setup", ROOT / "deploy" / "auth0-dev-setup.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class FakeAuth0:
    def __init__(self):
        self.clients = [{
            "name": "Devices Local Gateway", "client_id": "gateway", "client_secret": "gateway-secret",
            "app_type": "regular_web", "callbacks": ["http://localhost:9000/callback"],
            "allowed_logout_urls": [], "web_origins": [], "grant_types": ["authorization_code"],
        }]
        self.resources = []
        self.roles = []
        self.connections = [{"id": "con-1", "name": "Username-Password-Authentication"}]
        self.enabled_clients = {"other"}
        self.grants = []
        self.role_permissions = []
        self.role_members = []
        self.calls = []

    def list_all(self, path, **filters):
        if path == "/clients":
            return self.clients.copy()
        if path == "/resource-servers":
            return self.resources.copy()
        if path == "/roles":
            return self.roles.copy()
        if path == "/connections":
            return self.connections.copy()
        if path == "/client-grants":
            return [grant for grant in self.grants if all(grant.get(key) == value for key, value in filters.items())]
        if path.endswith("/permissions"):
            return self.role_permissions.copy()
        if path.endswith("/users"):
            return self.role_members.copy()
        raise AssertionError(path)

    def request(self, method, path, body=None):
        self.calls.append((method, path, body))
        route = urlsplit(path).path
        if route == "/resource-servers" and method == "POST":
            item = {"id": "api-1", **body}
            self.resources.append(item)
            return item
        if route == "/resource-servers/api-1" and method == "PATCH":
            self.resources[0].update(body)
            return self.resources[0]
        if route == "/roles" and method == "POST":
            item = {"id": "rol-1", **body}
            self.roles.append(item)
            return item
        if route == "/roles/rol-1/permissions" and method == "POST":
            self.role_permissions.extend(body["permissions"])
            return None
        if route == "/clients" and method == "POST":
            client_id = f"client-{len(self.clients)}"
            item = {"client_id": client_id, "client_secret": f"{client_id}-secret", **body}
            self.clients.append(item)
            return item
        if route.startswith("/clients/"):
            client_id = route.removeprefix("/clients/")
            client = next(item for item in self.clients if item["client_id"] == client_id)
            if method == "PATCH":
                client.update(body)
            return client.copy()
        if route == "/client-grants" and method == "POST":
            self.grants.append(body)
            return body
        if route == "/connections/con-1/clients" and method == "PATCH":
            for item in body:
                if item["status"]:
                    self.enabled_clients.add(item["client_id"])
                else:
                    self.enabled_clients.discard(item["client_id"])
            return None
        raise AssertionError((method, path, body))


class SetupTests(unittest.TestCase):
    def test_full_setup_and_rerun_reuses_gateway_and_preserves_existing_connection(self):
        api = FakeAuth0()
        values = setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                                 "Username-Password-Authentication", 5080, adopt_existing=True)
        gateway = api.clients[0]
        self.assertEqual(values["AUTH0_CLIENT_ID"], "gateway")
        self.assertIn("http://localhost:9000/callback", gateway["callbacks"])
        self.assertIn("http://localhost:5080/auth/callback", gateway["callbacks"])
        self.assertEqual(gateway["token_endpoint_auth_method"], "client_secret_post")
        for client in api.clients[1:]:
            self.assertIn("client_credentials", client["grant_types"])
            self.assertEqual(client["token_endpoint_auth_method"], "client_secret_post")
        self.assertEqual(api.enabled_clients, {"other", "gateway", values["AUTH0_MANAGEMENT_CLIENT_ID"]})
        self.assertEqual(api.resources[0]["token_dialect"], "access_token_authz")
        self.assertTrue(api.resources[0]["enforce_policies"])
        self.assertEqual({item["value"] for item in api.resources[0]["scopes"]}, set(setup.PERMISSIONS))
        self.assertEqual({grant["client_id"]: set(grant["scope"]) for grant in api.grants}, {
            values["AUTH0_MANAGEMENT_CLIENT_ID"]: set(setup.MANAGEMENT_SCOPES),
            values["AUTH0_REVOCATION_CLIENT_ID"]: {"sessions:revoke"},
            values["AUTH0_INSTRUMENTATION_CLIENT_ID"]: {"simulator:read"},
            values["AUTH0_BUILDING_INVITATION_CLIENT_ID"]: {"accounts:invite"},
        })
        before = len(api.clients), len(api.grants), len(api.roles), len(api.resources)
        self.assertEqual(values, setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                                                 "Username-Password-Authentication", 5080, adopt_existing=True))
        self.assertEqual(before, (len(api.clients), len(api.grants), len(api.roles), len(api.resources)))

    def test_missing_connection_stops_before_creating_resources(self):
        api = FakeAuth0()
        with self.assertRaisesRegex(setup.SetupError, "not found"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example", "missing", 5080)
        self.assertEqual(api.calls, [])

    def test_rejects_existing_grant_with_additional_permissions(self):
        api = FakeAuth0()
        api.grants.append({"client_id": "client-2", "audience": "https://devices-api.example",
                           "scope": ["sessions:revoke", "simulator:mutate"]})
        with self.assertRaisesRegex(setup.SetupError, "different permissions"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                            "Username-Password-Authentication", 5080, adopt_existing=True)

    def test_existing_resources_require_explicit_adoption_before_mutations(self):
        api = FakeAuth0()
        with self.assertRaisesRegex(setup.SetupError, "adopt-existing"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                            "Username-Password-Authentication", 5080)
        self.assertEqual(api.calls, [])

    def test_existing_role_with_members_is_not_given_new_admin_permission(self):
        api = FakeAuth0()
        api.roles.append({"id": "rol-1", "name": "Devices Local Administrator"})
        api.role_members.append({"user_id": "existing-user"})
        with self.assertRaisesRegex(setup.SetupError, "role has members"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                            "Username-Password-Authentication", 5080, adopt_existing=True)
        self.assertEqual(api.calls, [])

    def test_adopted_gateway_has_unexpected_flows_removed(self):
        api = FakeAuth0()
        api.clients[0]["grant_types"].append("password")
        setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                        "Username-Password-Authentication", 5080, adopt_existing=True)
        self.assertEqual(api.clients[0]["grant_types"], ["authorization_code", "refresh_token"])

    def test_invalid_domain_is_rejected_before_token_prompt(self):
        result = subprocess.run(
            [sys.executable, str(ROOT / "deploy" / "auth0-dev-setup.py"), "--domain", "auth0.com.attacker.test"],
            capture_output=True, text=True, stdin=subprocess.DEVNULL,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Auth0 tenant hostname", result.stderr)
        self.assertNotIn("token (input hidden)", result.stderr)

    def test_pagination_fetches_every_page(self):
        api = setup.Auth0("example.us.auth0.com", "token")
        calls = []

        def request(method, path, body=None):
            page = int(parse_qs(urlsplit(path).query)["page"][0])
            calls.append(page)
            return [{"id": index} for index in range(100)] if page == 0 else [{"id": 100}]

        api.request = request
        self.assertEqual(len(api.list_all("/clients")), 101)
        self.assertEqual(calls, [0, 1])

    def test_dotenv_outputs_unquoted_values_and_rejects_unsafe_characters(self):
        self.assertEqual(setup.dotenv_value("https://example.test/api/v2/"), "https://example.test/api/v2/")
        for value in ("unsafe\nvalue", "unsafe$variable", "unsafe value", "unsafe'quote"):
            with self.subTest(value=value), self.assertRaises(setup.SetupError):
                setup.dotenv_value(value)

    def test_api_error_does_not_disclose_token_or_response_body(self):
        api = setup.Auth0("example.us.auth0.com", "private-token")
        error = HTTPError("https://example.us.auth0.com", 403, "denied", {}, io.BytesIO(b"private-secret"))
        with patch.object(api.opener, "open", side_effect=error):
            with self.assertRaises(setup.SetupError) as raised:
                api.request("POST", "/clients", {"name": "example"})
        error.close()
        self.assertIn("HTTP 403", str(raised.exception))
        self.assertNotIn("private", str(raised.exception))

    def test_bad_authentication_header_reports_safe_guidance(self):
        api = setup.Auth0("example.us.auth0.com", "private-token")
        body = b'{"errorCode":"Bearer","message":"Bad HTTP authentication header format","secret":"private-secret"}'
        error = HTTPError("https://example.us.auth0.com", 400, "bad request", {}, io.BytesIO(body))
        with patch.object(api.opener, "open", side_effect=error):
            with self.assertRaises(setup.SetupError) as raised:
                api.request("GET", "/clients?page=0&per_page=100")
        error.close()
        self.assertIn("authentication header", str(raised.exception))
        self.assertNotIn("private", str(raised.exception))

    def test_bearer_prefix_is_removed_before_provisioning(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(sys, "argv", ["setup", "--domain", "example.us.auth0.com"]), \
             patch.object(setup, "hidden_input_mode", return_value=nullcontext()), \
             patch.object(setup.getpass, "getpass", return_value="Bearer token"), \
             patch.object(setup, "provision", return_value={}) as provision, \
             redirect_stdout(stdout), redirect_stderr(stderr):
            self.assertEqual(setup.main(), 0)
        self.assertEqual(provision.call_args.args[0].token, "token")

    def test_whitespace_inside_token_is_rejected_without_provisioning(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(sys, "argv", ["setup", "--domain", "example.us.auth0.com"]), \
             patch.object(setup, "hidden_input_mode", return_value=nullcontext()), \
             patch.object(setup.getpass, "getpass", return_value="not a token"), \
             patch.object(setup, "provision") as provision, \
             redirect_stdout(stdout), redirect_stderr(stderr):
            self.assertEqual(setup.main(), 1)
        provision.assert_not_called()
        self.assertIn("token", stderr.getvalue())

    def test_failure_does_not_print_partial_env_values(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(sys, "argv", ["setup", "--domain", "example.us.auth0.com"]), \
             patch.object(setup, "hidden_input_mode", return_value=nullcontext()), \
             patch.object(setup.getpass, "getpass", return_value="token"), \
             patch.object(setup, "provision", side_effect=setup.SetupError("request failed")), \
             redirect_stdout(stdout), redirect_stderr(stderr):
            self.assertEqual(setup.main(), 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertIn("request failed", stderr.getvalue())

    def test_unavailable_hidden_input_stops_before_provisioning(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(sys, "argv", ["setup", "--domain", "example.us.auth0.com"]), \
             patch.object(setup, "hidden_input_mode", return_value=nullcontext()), \
             patch.object(setup.getpass, "getpass", side_effect=setup.getpass.GetPassWarning("echo unavailable")), \
             patch.object(setup, "provision") as provision, \
             redirect_stdout(stdout), redirect_stderr(stderr):
            self.assertEqual(setup.main(), 1)
        provision.assert_not_called()
        self.assertEqual(stdout.getvalue(), "")
        self.assertIn("echo unavailable", stderr.getvalue())

    @unittest.skipUnless(os.name == "posix", "requires a POSIX terminal")
    def test_long_token_is_read_without_echo_or_truncation(self):
        for token in (b"x" * 9000, b"\x1b[200~" + b"x" * 9000 + b"\x1b[201~"):
            with self.subTest(bracketed=token.startswith(b"\x1b")):
                self.check_terminal_token(token)

    @unittest.skipUnless(os.name == "posix", "requires POSIX terminal settings")
    def test_terminal_settings_are_restored_on_interruption(self):
        original = [0, 0, 0, setup.termios.ECHO | setup.termios.ICANON, 0, 0, [0] * 32]
        with patch.object(setup.os, "open", return_value=42), \
             patch.object(setup.os, "close") as close, \
             patch.object(setup.termios, "tcgetattr", return_value=original), \
             patch.object(setup.termios, "tcsetattr") as set_attributes:
            with self.assertRaises(KeyboardInterrupt):
                with setup.hidden_input_mode():
                    raise KeyboardInterrupt
        self.assertEqual(set_attributes.call_args_list[-1].args, (42, setup.termios.TCSANOW, original))
        close.assert_called_once_with(42)

    @unittest.skipUnless(os.name == "posix", "requires POSIX terminal settings")
    def test_terminal_settings_are_restored_if_enabling_is_interrupted(self):
        original = [0, 0, 0, setup.termios.ECHO | setup.termios.ICANON, 0, 0, [0] * 32]
        with patch.object(setup.os, "open", return_value=42), \
             patch.object(setup.os, "close") as close, \
             patch.object(setup.termios, "tcgetattr", return_value=original), \
             patch.object(setup.termios, "tcsetattr", side_effect=[KeyboardInterrupt(), None]) as set_attributes:
            with self.assertRaises(KeyboardInterrupt):
                with setup.hidden_input_mode():
                    self.fail("interrupted mode setup should not yield")
        self.assertEqual(set_attributes.call_args_list[-1].args, (42, setup.termios.TCSANOW, original))
        close.assert_called_once_with(42)

    @unittest.skipUnless(os.name == "posix", "requires POSIX terminal settings")
    def test_terminal_mode_error_is_reported_without_reading_token(self):
        original = [0, 0, 0, setup.termios.ECHO | setup.termios.ICANON, 0, 0, [0] * 32]
        with patch.object(setup.os, "open", return_value=42), \
             patch.object(setup.os, "close"), \
             patch.object(setup.termios, "tcgetattr", return_value=original), \
             patch.object(setup.termios, "tcsetattr", side_effect=[setup.termios.error("failed"), None]):
            with self.assertRaisesRegex(setup.SetupError, "enable hidden token input"):
                with setup.hidden_input_mode():
                    self.fail("failed mode setup should not yield")

    @unittest.skipUnless(os.name == "posix", "requires POSIX terminal settings")
    def test_signal_during_restoration_is_deferred_until_cleanup(self):
        original = [0, 0, 0, setup.termios.ECHO | setup.termios.ICANON, 0, 0, [0] * 32]
        for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            with self.subTest(signal=signum):
                previous = signal.getsignal(signum)

                def set_attributes(fd, when, attributes):
                    if attributes is original:
                        signal.getsignal(signum)(signum, None)

                with patch.object(setup.os, "open", return_value=42), \
                     patch.object(setup.os, "close") as close, \
                     patch.object(setup.termios, "tcgetattr", return_value=original), \
                     patch.object(setup.termios, "tcsetattr", side_effect=set_attributes) as set_terminal:
                    error_type = KeyboardInterrupt if signum == signal.SIGINT else SystemExit
                    with self.assertRaises(error_type) as exit_error:
                        with setup.hidden_input_mode():
                            pass
                if signum != signal.SIGINT:
                    self.assertEqual(exit_error.exception.code, 128 + signum)
                self.assertEqual(set_terminal.call_args_list[-1].args, (42, setup.termios.TCSANOW, original))
                self.assertIs(signal.getsignal(signum), previous)
                close.assert_called_once_with(42)

    @unittest.skipUnless(os.name == "posix", "requires a POSIX terminal")
    def test_signals_restore_terminal_settings(self):
        for signum in (signal.SIGTERM, signal.SIGHUP):
            with self.subTest(signal=signum):
                self.check_terminal_signal(signum)

    def check_terminal_signal(self, signum):
        import pty
        import termios

        pid, terminal = pty.fork()
        if pid == 0:
            original = termios.tcgetattr(0)[3]
            os.write(1, f"TTY={os.ttyname(0)} FLAGS={original}\n".encode())
            sys.argv = ["setup", "--domain", "example.us.auth0.com"]
            try:
                status = setup.main()
            except SystemExit as error:
                status = error.code
            os._exit(status)
        slave = None
        waited = False
        try:
            output = b""
            while b"input hidden" not in output:
                ready, _, _ = select.select([terminal], [], [], 10)
                self.assertTrue(ready, "token prompt did not appear")
                output += os.read(terminal, 4096)
            first = output.splitlines()[0].decode("ascii").split()
            path = first[0].removeprefix("TTY=")
            original = int(first[1].removeprefix("FLAGS="))
            slave = os.open(path, os.O_RDONLY | os.O_NOCTTY)
            os.kill(pid, signum)
            _, status = os.waitpid(pid, 0)
            waited = True
            ready, _, _ = select.select([terminal], [], [], 0)
            if ready:
                try:
                    output += os.read(terminal, 4096)
                except OSError:
                    pass
            self.assertEqual(os.waitstatus_to_exitcode(status), 128 + signum, output.decode("utf-8", "replace"))
            self.assertEqual(termios.tcgetattr(slave)[3], original)
        finally:
            if slave is not None:
                os.close(slave)
            os.close(terminal)
            if not waited:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                os.waitpid(pid, 0)

    def check_terminal_token(self, token):
        import pty

        pid, terminal = pty.fork()
        if pid == 0:
            sys.argv = ["setup", "--domain", "example.us.auth0.com"]
            setup.provision = lambda api, *args: {"LENGTH": str(len(api.token))}
            try:
                status = setup.main()
            except BaseException:
                status = 1
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(status)
        try:
            output = b""
            while b"input hidden" not in output:
                ready, _, _ = select.select([terminal], [], [], 10)
                self.assertTrue(ready, "token prompt did not appear")
                output += os.read(terminal, 4096)
            pending = token + b"\n"
            while pending:
                pending = pending[os.write(terminal, pending):]
            while True:
                ready, _, _ = select.select([terminal], [], [], 10)
                self.assertTrue(ready, "setup did not complete")
                try:
                    chunk = os.read(terminal, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                output += chunk
            self.assertIn(b"LENGTH=9000", output)
            self.assertNotIn(b"x" * 20, output)
        finally:
            os.close(terminal)
            os.waitpid(pid, 0)


if __name__ == "__main__":
    unittest.main()
