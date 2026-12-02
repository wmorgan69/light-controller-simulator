import importlib.util
import io
import os
import select
import signal
import subprocess
import sys
import unittest
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from email.message import Message
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("auth0_setup", ROOT / "deploy" / "auth0" / "auth0-dev-setup.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)

user_spec = importlib.util.spec_from_file_location("auth0_test_user", ROOT / "deploy" / "auth0" / "auth0-create-test-user.py")
test_user = importlib.util.module_from_spec(user_spec)
user_spec.loader.exec_module(test_user)

mfa_spec = importlib.util.spec_from_file_location("auth0_mfa", ROOT / "deploy" / "auth0" / "auth0-mfa-setup.py")
mfa = importlib.util.module_from_spec(mfa_spec)
mfa_spec.loader.exec_module(mfa)


class FakeMfaAuth0:
    def __init__(self):
        self.calls = []
        self.bindings = [{"id": "binding-1", "action": {"id": "account-action"}}]
        self.actions = []
        self.policies = ["all-applications"]
        self.drift = False
        self.binding_reads = 0
        self.mfa_code = "old MFA code"
        self.mfa_secrets = [{"name": "DEVICES_GATEWAY_CLIENT_ID"}, {"name": "DEVICES_MFA_ROLES"}]
        self.mfa_deployed = True
        self.mfa_version = "old-version"

    def list_all(self, path, **filters):
        if path == "/clients":
            return [{"name": "Devices Local Gateway", "app_type": "regular_web", "client_id": "gateway"}]
        if path == "/roles":
            return [{"id": "admin", "name": "Administrator"}, {"id": "editor", "name": "Editor"},
                    {"id": "viewer", "name": "Viewer"}]
        role = path.split("/")[2]
        permission = {"admin": "accounts:admin", "editor": "building:edit", "viewer": "simulator:read"}[role]
        return [{"resource_server_identifier": "audience", "permission_name": permission}]

    def request(self, method, path, body=None):
        self.calls.append((method, path, body))
        clean = path.split("?")[0]
        if method == "GET" and clean == mfa.BINDINGS:
            self.binding_reads += 1
            if self.drift and self.binding_reads == 2:
                return {"bindings": self.bindings + [{"id": "other", "action": {"id": "other"}}]}
            return {"bindings": list(self.bindings)}
        if method == "GET" and clean == "/actions/actions":
            return {"actions": self.actions}
        if method == "GET" and clean == "/guardian/policies":
            return self.policies
        if method == "PUT" and clean == "/guardian/factors/otp":
            return {"enabled": True}
        if method == "POST" and clean == "/actions/actions":
            action_id = "account-new" if body["name"] == mfa.ACCOUNT_ACTION_NAME else "mfa"
            self.actions.append({"id": action_id, "name": body["name"]})
            return {"id": action_id}
        if method == "GET" and clean == "/actions/actions/mfa":
            return {"status": "built", "code": self.mfa_code, "secrets": self.mfa_secrets,
                    "supported_triggers": [{"id": "post-login"}],
                    "all_changes_deployed": self.mfa_deployed,
                    "deployed_version": {"id": self.mfa_version, "deployed": True}}
        if method == "PATCH" and clean == "/actions/actions/mfa":
            self.mfa_code = body["code"]
            self.mfa_deployed = False
            return {}
        if method == "POST" and clean == "/actions/actions/mfa/deploy":
            self.mfa_deployed = True
            self.mfa_version = "new-version"
            return {"id": self.mfa_version}
        if method == "GET" and clean == "/actions/actions/account-new":
            return {"status": "built", "all_changes_deployed": True,
                    "deployed_version": {"deployed": True}}
        if method == "POST" and clean == "/actions/actions/account-new/deploy":
            return {}
        raise AssertionError((method, path))


class MfaSetupTests(unittest.TestCase):
    @staticmethod
    def attach(api):
        api.bindings.append({"id": "binding-mfa", "action": {"id": "mfa"}})
        return "ATTACHED"

    def test_creates_action_with_mapped_roles_and_preserves_flow_and_policy(self):
        api = FakeMfaAuth0()
        with patch("builtins.input", side_effect=lambda _: self.attach(api)):
            policies = mfa.configure(api, "audience", "account-action", "action code")
        create = next(call[2] for call in api.calls if call[:2] == ("POST", "/actions/actions"))
        self.assertEqual(create["secrets"], [
            {"name": "DEVICES_GATEWAY_CLIENT_ID", "value": "gateway"},
            {"name": "DEVICES_MFA_ROLES", "value": '["Administrator", "Editor"]'},
        ])
        self.assertFalse(any(call[0] == "PATCH" for call in api.calls))
        self.assertEqual([item["action"]["id"] for item in api.bindings], ["account-action", "mfa"])
        self.assertEqual(policies, ["all-applications"])
        self.assertFalse(any(call[:2] == ("PUT", "/guardian/policies") for call in api.calls))

    def test_creates_and_deploys_account_and_mfa_actions_then_verifies_order(self):
        api = FakeMfaAuth0()
        api.bindings = [{"id": "other-binding", "action": {"id": "other-action"}}]

        def attach_both(_):
            api.bindings.extend([
                {"id": "account-binding", "action": {"id": "account-new"}},
                {"id": "mfa-binding", "action": {"id": "mfa"}},
            ])
            return "ATTACHED"

        with patch("builtins.input", side_effect=attach_both):
            mfa.configure(api, "audience", None, "mfa code", "account code")
        created = [call[2] for call in api.calls if call[:2] == ("POST", "/actions/actions")]
        self.assertEqual([(item["name"], item["code"]) for item in created],
                         [(mfa.ACCOUNT_ACTION_NAME, "account code"), (mfa.ACTION_NAME, "mfa code")])
        self.assertEqual(created[0]["secrets"], [
            {"name": "DEVICES_GATEWAY_CLIENT_ID", "value": "gateway"},
            {"name": "DEVICES_API_AUDIENCE", "value": "audience"},
        ])
        self.assertIn(("POST", "/actions/actions/account-new/deploy", None), api.calls)
        self.assertIn(("POST", "/actions/actions/mfa/deploy", None), api.calls)
        self.assertFalse(any(call[0] == "PATCH" or call[:2] == ("PUT", "/guardian/policies")
                             for call in api.calls))

    def test_new_account_action_conflict_and_flow_capacity_stop_before_writes(self):
        for conflict in (True, False):
            with self.subTest(conflict=conflict):
                api = FakeMfaAuth0()
                if conflict:
                    api.actions.append({"id": "old", "name": mfa.ACCOUNT_ACTION_NAME})
                else:
                    api.bindings = [{"id": f"binding-{i}", "action": {"id": f"action-{i}"}}
                                    for i in range(19)]
                with self.assertRaises(mfa.setup.SetupError):
                    mfa.configure(api, "audience", None, "mfa code", "account code")
                self.assertFalse(any(call[0] != "GET" for call in api.calls))

    def test_new_actions_must_be_attached_in_order(self):
        api = FakeMfaAuth0()
        api.bindings = []

        def attach_wrong(_):
            api.bindings.extend([{"id": "mfa-binding", "action": {"id": "mfa"}},
                                 {"id": "account-binding", "action": {"id": "account-new"}}])
            return "ATTACHED"

        with patch("builtins.input", side_effect=attach_wrong), \
             self.assertRaisesRegex(mfa.setup.SetupError, "does not match"):
            mfa.configure(api, "audience", None, "mfa code", "account code")
        self.assertFalse(any(call[0] == "PATCH" for call in api.calls))

    def test_account_action_build_failure_stops_before_creating_mfa(self):
        api = FakeMfaAuth0()
        api.bindings = []
        original = api.request

        def request(method, path, body=None):
            if method == "GET" and path == "/actions/actions/account-new":
                return {"status": "failed"}
            return original(method, path, body)

        api.request = request
        with self.assertRaisesRegex(mfa.setup.SetupError, "could not build"):
            mfa.configure(api, "audience", None, "mfa code", "account code")
        created = [call[2]["name"] for call in api.calls if call[:2] == ("POST", "/actions/actions")]
        self.assertEqual(created, [mfa.ACCOUNT_ACTION_NAME])

    def test_partial_setup_requires_account_binding_before_reusing_it(self):
        api = FakeMfaAuth0()
        api.bindings = []
        original = api.request

        def fail_mfa(method, path, body=None):
            if method == "POST" and path == "/actions/actions" and body["name"] == mfa.ACTION_NAME:
                raise mfa.setup.SetupError("MFA creation failed")
            return original(method, path, body)

        api.request = fail_mfa
        with self.assertRaisesRegex(mfa.setup.SetupError, "MFA creation failed"):
            mfa.configure(api, "audience", None, "mfa code", "account code")
        api.request = original
        with self.assertRaisesRegex(mfa.setup.SetupError, "already exists"):
            mfa.configure(api, "audience", None, "mfa code", "account code")
        with self.assertRaisesRegex(mfa.setup.SetupError, "not bound"):
            mfa.configure(api, "audience", "account-new", "mfa code", "account code")
        api.bindings.append({"id": "account-binding", "action": {"id": "account-new"}})
        with patch("builtins.input", side_effect=lambda _: self.attach(api)):
            mfa.configure(api, "audience", "account-new", "mfa code", "account code")
        self.assertEqual([item["name"] for item in api.actions], [mfa.ACCOUNT_ACTION_NAME, mfa.ACTION_NAME])

    def test_refuses_missing_account_action_or_existing_mfa_action_before_writes(self):
        for existing, account in ((False, "missing"), (True, "account-action")):
            with self.subTest(existing=existing):
                api = FakeMfaAuth0()
                if existing:
                    api.actions.append({"id": "old", "name": mfa.ACTION_NAME})
                with self.assertRaises(mfa.setup.SetupError):
                    mfa.configure(api, "audience", account, "code")
                self.assertFalse(any(call[0] != "GET" for call in api.calls))

    def test_changed_flow_is_not_overwritten_or_policy_weakened(self):
        api = FakeMfaAuth0()
        api.drift = True
        with patch("builtins.input", side_effect=lambda _: self.attach(api)), \
             self.assertRaisesRegex(mfa.setup.SetupError, "does not match"):
            mfa.configure(api, "audience", "account-action", "code")
        self.assertFalse(any(call[0] == "PATCH" or call[:2] == ("PUT", "/guardian/policies")
                             for call in api.calls))

    def test_unattached_action_does_not_change_policy(self):
        api = FakeMfaAuth0()
        with patch("builtins.input", return_value="ATTACHED"), \
             self.assertRaisesRegex(mfa.setup.SetupError, "does not match"):
            mfa.configure(api, "audience", "account-action", "code")
        self.assertFalse(any(call[:2] == ("PUT", "/guardian/policies") for call in api.calls))

    def test_build_failure_and_deploy_timeout_do_not_bind_or_change_policy(self):
        for failing_deploy in (False, True):
            with self.subTest(failing_deploy=failing_deploy):
                api = FakeMfaAuth0()
                original = api.request

                def request(method, path, body=None):
                    if method == "GET" and path == "/actions/actions/mfa":
                        return ({"status": "built", "all_changes_deployed": False} if failing_deploy
                                else {"status": "failed"})
                    return original(method, path, body)

                api.request = request
                with patch.object(mfa.time, "sleep"), self.assertRaises(mfa.setup.SetupError):
                    mfa.configure(api, "audience", "account-action", "code")
                self.assertFalse(any(call[0] == "PATCH" or call[:2] == ("PUT", "/guardian/policies")
                                     for call in api.calls))

    def test_declined_confirmation_never_requests_token(self):
        with patch.object(sys, "argv", ["setup", "--domain", "example.us.auth0.com",
                                       "--account-action-id", "account-action"]), \
             patch("builtins.input", return_value="no"), \
             patch.object(mfa.setup, "read_management_token") as token, \
             redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(mfa.main(), 1)
            token.assert_not_called()

    def test_command_without_account_id_creates_and_verifies_both_actions(self):
        api = FakeMfaAuth0()
        api.bindings = []

        def answer(prompt):
            if prompt.startswith("Type CONFIGURE"):
                return "CONFIGURE example.us.auth0.com"
            api.bindings.extend([{"id": "account-binding", "action": {"id": "account-new"}},
                                 {"id": "mfa-binding", "action": {"id": "mfa"}}])
            return "ATTACHED"

        with patch.object(sys, "argv", ["setup", "--domain", "example.us.auth0.com", "--audience", "audience"]), \
             patch("builtins.input", side_effect=answer), \
             patch.object(mfa.setup, "read_management_token", return_value="token"), \
             patch.object(mfa.setup, "Auth0", return_value=api), \
             redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(mfa.main(), 0)
        created = [call[2] for call in api.calls if call[:2] == ("POST", "/actions/actions")]
        self.assertIn("user_account_id", created[0]["code"])
        self.assertEqual([item["name"] for item in created], [mfa.ACCOUNT_ACTION_NAME, mfa.ACTION_NAME])


class MfaUpdateTests(unittest.TestCase):
    @staticmethod
    def existing_api():
        api = FakeMfaAuth0()
        api.actions = [{"id": "account-action", "name": mfa.ACCOUNT_ACTION_NAME},
                       {"id": "mfa", "name": mfa.ACTION_NAME}]
        api.bindings.append({"id": "binding-mfa", "action": {"id": "mfa"}})
        return api

    def test_updates_only_code_and_deploys_without_changing_secrets_policy_or_flow(self):
        api = self.existing_api()
        bindings = list(api.bindings)
        secrets = list(api.mfa_secrets)
        mfa.update_existing(api, None, "new MFA code")
        writes = [call for call in api.calls if call[0] != "GET"]
        self.assertEqual(writes, [
            ("PATCH", "/actions/actions/mfa", {"code": "new MFA code"}),
            ("POST", "/actions/actions/mfa/deploy", None),
        ])
        self.assertEqual(api.mfa_code, "new MFA code")
        self.assertEqual(api.mfa_secrets, secrets)
        self.assertEqual(api.bindings, bindings)

    def test_unsafe_existing_action_or_flow_stops_before_writes(self):
        for scenario in ("missing", "ambiguous", "unbound", "not-last", "duplicate-binding",
                         "missing-account", "wrong-account", "pending-draft", "missing-secret"):
            with self.subTest(scenario=scenario):
                api = self.existing_api()
                account_id = None
                if scenario == "missing":
                    api.actions.pop()
                elif scenario == "ambiguous":
                    api.actions.append({"id": "other-mfa", "name": mfa.ACTION_NAME})
                elif scenario == "unbound":
                    api.bindings.pop()
                elif scenario == "not-last":
                    api.bindings.reverse()
                elif scenario == "duplicate-binding":
                    api.bindings.insert(0, {"id": "duplicate-mfa", "action": {"id": "mfa"}})
                elif scenario == "missing-account":
                    api.actions.pop(0)
                elif scenario == "wrong-account":
                    account_id = "unbound-account"
                elif scenario == "pending-draft":
                    api.mfa_deployed = False
                else:
                    api.mfa_secrets = []
                with self.assertRaises(mfa.setup.SetupError):
                    mfa.update_existing(api, account_id, "new MFA code")
                self.assertFalse(any(call[0] != "GET" for call in api.calls))

    def test_reuses_explicit_account_action_id_with_a_different_name(self):
        api = self.existing_api()
        api.actions[0]["name"] = "Existing account identity"
        mfa.update_existing(api, "account-action", "new MFA code")
        self.assertTrue(api.mfa_deployed)
        self.assertEqual(api.mfa_code, "new MFA code")

    def test_concurrent_flow_change_is_reported_without_replacing_bindings(self):
        api = self.existing_api()
        api.drift = True
        with self.assertRaisesRegex(mfa.setup.SetupError, "Login flow changed"):
            mfa.update_existing(api, None, "new MFA code")
        self.assertFalse(any(call[:2] == ("PATCH", mfa.BINDINGS) for call in api.calls))
        self.assertFalse(any(call[:2] == ("PUT", mfa.BINDINGS) for call in api.calls))

    def test_build_failure_or_code_drift_stops_before_deployment(self):
        for scenario in ("build-failure", "code-drift"):
            with self.subTest(scenario=scenario):
                api = self.existing_api()
                original = api.request

                def request(method, path, body=None):
                    result = original(method, path, body)
                    if method == "GET" and path == "/actions/actions/mfa" and not api.mfa_deployed:
                        if scenario == "build-failure":
                            result["status"] = "failed"
                        else:
                            result["code"] = "concurrent edit"
                    return result

                api.request = request
                with self.assertRaises(mfa.setup.SetupError):
                    mfa.update_existing(api, None, "new MFA code")
                self.assertFalse(any(call[:2] == ("POST", "/actions/actions/mfa/deploy")
                                     for call in api.calls))

    def test_deployment_failure_timeout_or_wrong_version_is_not_success(self):
        for scenario in ("failure", "timeout", "wrong-version"):
            with self.subTest(scenario=scenario):
                api = self.existing_api()
                original = api.request

                def request(method, path, body=None):
                    result = original(method, path, body)
                    if method == "POST" and path == "/actions/actions/mfa/deploy":
                        if scenario == "failure":
                            raise mfa.setup.SetupError("Deployment failed")
                        if scenario == "timeout":
                            api.mfa_deployed = False
                        else:
                            return {"id": "unexpected-version"}
                    return result

                api.request = request
                with patch.object(mfa.time, "sleep"), self.assertRaises(mfa.setup.SetupError):
                    mfa.update_existing(api, None, "new MFA code")

    def test_update_command_uses_separate_confirmation_and_never_runs_initial_setup(self):
        for confirmed in (False, True):
            with self.subTest(confirmed=confirmed):
                api = self.existing_api()
                with patch.object(sys, "argv", ["setup", "--domain", "example.us.auth0.com",
                                               "--update-existing"]), \
                     patch("builtins.input", return_value=("UPDATE example.us.auth0.com" if confirmed
                                                          else "CONFIGURE example.us.auth0.com")), \
                     patch.object(mfa.setup, "read_management_token", return_value="token") as token, \
                     patch.object(mfa.setup, "Auth0", return_value=api), \
                     patch.object(mfa, "configure") as configure, \
                     redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    self.assertEqual(mfa.main(), 0 if confirmed else 1)
                    self.assertEqual(token.call_count, 1 if confirmed else 0)
                    configure.assert_not_called()
                self.assertEqual(api.mfa_deployed, True)
                self.assertEqual(any(call[0] == "PATCH" for call in api.calls), confirmed)


class Auth0WrapperTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "posix", "requires bash and Python 3")
    def test_wrappers_find_their_scripts_from_another_directory(self):
        for script in ("auth0-dev-setup.sh", "auth0-create-test-user.sh", "auth0-mfa-setup.sh"):
            with self.subTest(script=script):
                result = subprocess.run(
                    ["bash", str(ROOT / "deploy" / "auth0" / script), "--help"],
                    cwd=ROOT.parent, capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("--domain", result.stdout)


class TestUserCreationTests(unittest.TestCase):
    def run_creation(self, answers, passwords, api):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(sys, "argv", ["create-user", "--domain", "example.us.auth0.com"]), \
             patch("builtins.input", side_effect=answers), \
             patch.object(test_user.setup, "read_management_token", return_value="private-token") as token, \
             patch.object(test_user.setup, "hidden_input_mode", return_value=nullcontext()), \
             patch.object(test_user.getpass, "getpass", side_effect=passwords), \
             patch.object(test_user.setup, "Auth0", return_value=api), \
             redirect_stdout(stdout), redirect_stderr(stderr):
            result = test_user.main()
        return result, token, stdout.getvalue(), stderr.getvalue()

    def test_creates_only_an_unverified_user_without_printing_secrets(self):
        class Api:
            def __init__(self):
                self.calls = []

            def request(self, method, path, body):
                self.calls.append((method, path, body))
                return {"user_id": "auth0|test-id"}

        api = Api()
        result, token, stdout, stderr = self.run_creation(
            ["CREATE example.us.auth0.com", "test@example.test"],
            ["\x1b[200~private-password\x1b[201~", "private-password"], api)
        self.assertEqual(result, 0)
        token.assert_called_once()
        self.assertEqual(api.calls, [("POST", "/users", {
            "connection": "Username-Password-Authentication", "email": "test@example.test",
            "password": "private-password", "email_verified": False, "verify_email": False,
        })])
        for value in ("private-token", "private-password", "test@example.test"):
            self.assertNotIn(value, stdout + stderr)
        self.assertIn("without email verification or roles", stdout)

    def test_declined_confirmation_never_requests_a_token_or_creates_user(self):
        for answer in ("no", "CREATE", "CREATE wrong.us.auth0.com"):
            with self.subTest(answer=answer):
                result, token, _, stderr = self.run_creation([answer], [], None)
                self.assertEqual(result, 1)
                token.assert_not_called()
                self.assertIn("not confirmed", stderr)

    def test_invalid_email_stops_before_requesting_token(self):
        result, token, _, stderr = self.run_creation(["CREATE example.us.auth0.com", "not-an-email"], [], None)
        self.assertEqual(result, 1)
        token.assert_not_called()
        self.assertIn("valid single email", stderr)

    def test_invalid_password_does_not_create_user(self):
        for password in ("", "invalid\0password"):
            with self.subTest(password=password):
                result, _, _, stderr = self.run_creation(
                    ["CREATE example.us.auth0.com", "test@example.test"], [password, password], None)
                self.assertEqual(result, 1)
                self.assertIn("single-line password", stderr)

    def test_mismatched_passwords_do_not_create_user(self):
        result, _, _, stderr = self.run_creation(
            ["CREATE example.us.auth0.com", "test@example.test"], ["private-password", "different"], None)
        self.assertEqual(result, 1)
        self.assertIn("do not match", stderr)
        self.assertNotIn("private-password", stderr)

    def test_uncertain_or_malformed_response_is_not_reported_as_success(self):
        class Api:
            def request(self, method, path, body):
                return {}

        result, _, stdout, stderr = self.run_creation(
            ["CREATE example.us.auth0.com", "test@example.test"], ["private-password", "private-password"], Api())
        self.assertEqual(result, 1)
        self.assertNotIn("User created", stdout)
        self.assertIn("check the tenant before retrying", stderr)

    def test_password_policy_error_is_actionable_without_provider_details(self):
        api = test_user.setup.Auth0("example.us.auth0.com", "private-token")
        response = b'{"errorCode":"PasswordStrengthError","message":"private-password test@example.test"}'
        error = HTTPError("https://example.us.auth0.com", 400, "bad request", {}, io.BytesIO(response))
        with patch.object(api.opener, "open", side_effect=error):
            with self.assertRaises(test_user.setup.SetupError) as raised:
                test_user.create_user(api, "database", "test@example.test", "private-password")
        self.assertIn("password policy", str(raised.exception))
        for secret in ("private-token", "private-password", "test@example.test"):
            self.assertNotIn(secret, str(raised.exception))

    def test_unknown_user_creation_error_gives_safe_troubleshooting(self):
        api = test_user.setup.Auth0("example.us.auth0.com", "private-token")
        response = b'{"errorCode":"unknown","message":"private-password test@example.test"}'
        error = HTTPError("https://example.us.auth0.com", 400, "bad request", {}, io.BytesIO(response))
        with patch.object(api.opener, "open", side_effect=error):
            with self.assertRaises(test_user.setup.SetupError) as raised:
                test_user.create_user(api, "database", "test@example.test", "private-password")
        self.assertIn("connection", str(raised.exception))
        self.assertIn("password policy", str(raised.exception))
        self.assertNotIn("private-password", str(raised.exception))
        self.assertNotIn("test@example.test", str(raised.exception))

    def test_deeply_nested_user_creation_error_remains_sanitized(self):
        api = test_user.setup.Auth0("example.us.auth0.com", "private-token")
        response = b"[" * 1500 + b"]" * 1500
        error = HTTPError("https://example.us.auth0.com", 400, "private-reason", {}, io.BytesIO(response))
        with patch.object(api.opener, "open", side_effect=error):
            with self.assertRaises(test_user.setup.SetupError) as raised:
                test_user.create_user(api, "database", "test@example.test", "private-password")
        self.assertIn("HTTP 400", str(raised.exception))
        self.assertNotIn("private-reason", str(raised.exception))

    def test_user_creation_bearer_error_keeps_authentication_guidance(self):
        api = test_user.setup.Auth0("example.us.auth0.com", "private-token")
        response = b'{"errorCode":"Bearer","message":"private-password"}'
        error = HTTPError("https://example.us.auth0.com", 400, "bad request", {}, io.BytesIO(response))
        with patch.object(api.opener, "open", side_effect=error):
            with self.assertRaises(test_user.setup.SetupError) as raised:
                test_user.create_user(api, "database", "test@example.test", "private-password")
        self.assertIn("authentication header", str(raised.exception))
        self.assertNotIn("private-password", str(raised.exception))

    def test_invalid_domain_is_rejected_before_interactive_prompts(self):
        result = subprocess.run(
            [sys.executable, "-B", str(ROOT / "deploy" / "auth0" / "auth0-create-test-user.py"),
             "--domain", "auth0.com.attacker.test"],
            capture_output=True, text=True, stdin=subprocess.DEVNULL,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Auth0 tenant hostname", result.stderr)
        self.assertNotIn("Type CREATE", result.stdout)

    @unittest.skipUnless(os.name == "posix", "requires a POSIX terminal")
    def test_interactive_token_and_password_are_not_echoed(self):
        import pty

        pid, terminal = pty.fork()
        if pid == 0:
            class Api:
                def request(self, method, path, body):
                    return {"user_id": "auth0|test-id"}

            sys.argv = ["create-user", "--domain", "example.us.auth0.com"]
            test_user.setup.Auth0 = lambda domain, token: Api()
            try:
                status = test_user.main()
            except BaseException:
                status = 1
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(status)

        output = b""
        waited = False
        try:
            for prompt, answer in (
                (b"Type CREATE example.us.auth0.com to confirm:", b"CREATE example.us.auth0.com\n"),
                (b"Test user email:", b"test@example.test\n"),
                (b"Auth0 Management API token (input hidden):", b"private-token\n"),
                (b"Test user password (input hidden):", b"private-password\n"),
                (b"Confirm password (input hidden):", b"private-password\n"),
            ):
                while prompt not in output:
                    ready, _, _ = select.select([terminal], [], [], 10)
                    self.assertTrue(ready, f"prompt not shown: {prompt!r}")
                    output += os.read(terminal, 4096)
                os.write(terminal, answer)
            while b"User created" not in output:
                ready, _, _ = select.select([terminal], [], [], 10)
                self.assertTrue(ready, "test-user creation did not complete")
                output += os.read(terminal, 4096)
            _, status = os.waitpid(pid, 0)
            waited = True
            self.assertEqual(os.waitstatus_to_exitcode(status), 0)
            self.assertNotIn(b"private-token", output)
            self.assertNotIn(b"private-password", output)
        finally:
            os.close(terminal)
            if not waited:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                os.waitpid(pid, 0)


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
        self.role_permissions = {}
        self.role_members = {}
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
            return self.role_permissions.get(path.split("/")[2], []).copy()
        if path.endswith("/users"):
            return self.role_members.get(path.split("/")[2], []).copy()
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
            item = {"id": f"rol-{len(self.roles) + 1}", **body}
            self.roles.append(item)
            return item
        if route.startswith("/roles/") and route.endswith("/permissions") and method == "POST":
            role_id = route.split("/")[2]
            self.role_permissions.setdefault(role_id, []).extend(body["permissions"])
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
        calls_before = len(api.calls)
        self.assertEqual(values, setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                                                 "Username-Password-Authentication", 5080, adopt_existing=True))
        self.assertEqual(before, (len(api.clients), len(api.grants), len(api.roles), len(api.resources)))
        self.assertFalse(any(method == "PATCH" and path.startswith("/resource-servers/")
                             for method, path, _ in api.calls[calls_before:]))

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
        api.role_members["rol-1"] = [{"user_id": "existing-user"}]
        with self.assertRaisesRegex(setup.SetupError, "role has members"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                            "Username-Password-Authentication", 5080, adopt_existing=True)
        self.assertEqual(api.calls, [])

    def test_existing_creator_with_members_is_reused_when_api_is_ready(self):
        api = FakeAuth0()
        setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                "Username-Password-Authentication", 5080, adopt_existing=True)
        creator = next(role for role in api.roles if role["name"] == "Building Creator")
        api.role_members[creator["id"]] = [{"user_id": "existing-user"}]
        setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                "Username-Password-Authentication", 5080, adopt_existing=True)

    def test_api_change_rejects_populated_non_creator_role_with_permissions(self):
        api = FakeAuth0()
        api.roles.append({"id": "admin", "name": "Devices Local Administrator"})
        api.role_permissions["admin"] = [{
            "resource_server_identifier": "https://devices-api.example", "permission_name": "accounts:admin",
        }]
        api.role_members["admin"] = [{"user_id": "existing-user"}]
        api.resources.append({
            "id": "api-1", "name": "Devices Local API", "identifier": "https://devices-api.example",
            "enforce_policies": False, "token_dialect": "access_token",
            "scopes": [{"value": "accounts:admin"}],
        })
        with self.assertRaisesRegex(setup.SetupError, "existing API lacks"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                    "Username-Password-Authentication", 5080, adopt_existing=True)
        self.assertEqual(api.calls, [])

    def test_existing_api_with_missing_permissions_or_rbac_is_never_modified(self):
        for enabled, dialect, scopes, offline, algorithm in (
            (False, "access_token_authz", setup.PERMISSIONS, True, "RS256"),
            (True, "access_token", setup.PERMISSIONS, True, "RS256"),
            (True, "access_token_authz", (), True, "RS256"),
            (True, "access_token_authz", setup.PERMISSIONS, False, "RS256"),
            (True, "access_token_authz", setup.PERMISSIONS, True, "HS256"),
        ):
            with self.subTest(enabled=enabled, dialect=dialect, scopes=scopes, offline=offline, algorithm=algorithm):
                api = FakeAuth0()
                api.resources.append({
                    "id": "api-1", "name": "Devices Local API", "identifier": "https://devices-api.example",
                    "enforce_policies": enabled, "token_dialect": dialect,
                    "scopes": [{"value": value} for value in scopes], "allow_offline_access": offline,
                    "signing_alg": algorithm,
                })
                with self.assertRaisesRegex(setup.SetupError, "existing API lacks"):
                    setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                            "Username-Password-Authentication", 5080, adopt_existing=True)
                self.assertEqual(api.calls, [])

    def test_creator_role_uses_selected_api_audience(self):
        api = FakeAuth0()
        setup.provision(api, "example.us.auth0.com", "https://custom-api.example",
                "Username-Password-Authentication", 5080, adopt_existing=True)
        creator = next(role for role in api.roles if role["name"] == "Building Creator")
        self.assertEqual(api.role_permissions[creator["id"]], [
            {"resource_server_identifier": "https://custom-api.example", "permission_name": "buildings:create"},
        ])

    def test_creates_creator_role_with_only_building_creation_and_no_user_assignment(self):
        api = FakeAuth0()
        setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                        "Username-Password-Authentication", 5080, adopt_existing=True)
        creator = next(role for role in api.roles if role["name"] == "Building Creator")
        self.assertEqual(api.role_permissions[creator["id"]], [
            {"resource_server_identifier": "https://devices-api.example", "permission_name": "buildings:create"},
        ])
        self.assertFalse(any("/users" in path for _, path, _ in api.calls))
        before = list(api.calls)
        setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                        "Username-Password-Authentication", 5080, adopt_existing=True)
        self.assertFalse(any(path.startswith(f'/roles/{creator["id"]}/') and method != "GET"
                             for method, path, _ in api.calls[len(before):]))

    def test_existing_creator_with_different_permissions_is_not_modified(self):
        for permissions, members in (
            ([], []),
            ([], [{"user_id": "existing-user"}]),
            ([{"resource_server_identifier": "https://devices-api.example", "permission_name": "accounts:admin"}], []),
            ([{"resource_server_identifier": "other-api", "permission_name": "buildings:create"}], []),
            ([{"resource_server_identifier": "https://devices-api.example", "permission_name": "buildings:create"},
              {"resource_server_identifier": "https://devices-api.example", "permission_name": "accounts:admin"}], []),
        ):
            with self.subTest(permissions=permissions, members=members):
                api = FakeAuth0()
                api.roles.append({"id": "creator", "name": "Building Creator"})
                api.role_permissions["creator"] = permissions
                api.role_members["creator"] = members
                with self.assertRaisesRegex(setup.SetupError, "Building Creator"):
                    setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                                    "Username-Password-Authentication", 5080, adopt_existing=True)
                self.assertEqual(api.calls, [])

    def test_existing_creator_members_require_already_enabled_api_permissions(self):
        for enabled, dialect, includes_scope in (
            (False, "access_token_authz", True),
            (True, "access_token", True),
            (True, "access_token_authz", False),
        ):
            with self.subTest(enabled=enabled, dialect=dialect, includes_scope=includes_scope):
                api = FakeAuth0()
                api.roles.append({"id": "creator", "name": "Building Creator"})
                api.role_permissions["creator"] = [{
                    "resource_server_identifier": "https://devices-api.example", "permission_name": "buildings:create",
                }]
                api.role_members["creator"] = [{"user_id": "existing-user"}]
                api.resources.append({
                    "id": "api-1", "name": "Devices Local API", "identifier": "https://devices-api.example",
                    "enforce_policies": enabled, "token_dialect": dialect,
                    "allow_offline_access": True, "signing_alg": "RS256",
                    "scopes": [{"value": value} for value in setup.PERMISSIONS
                               if includes_scope or value != "buildings:create"],
                })
                with self.assertRaisesRegex(setup.SetupError, "existing API lacks"):
                    setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                                    "Username-Password-Authentication", 5080, adopt_existing=True)
                self.assertEqual(api.calls, [])

    def test_creator_permission_assignment_failure_refuses_unsafe_retry(self):
        api = FakeAuth0()
        original = api.request

        def request(method, path, body=None):
            if method == "POST" and path.endswith("/permissions") and body["permissions"][0]["permission_name"] == "buildings:create":
                raise setup.SetupError("Permission assignment failed")
            return original(method, path, body)

        api.request = request
        with self.assertRaisesRegex(setup.SetupError, "Permission assignment failed"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                            "Username-Password-Authentication", 5080, adopt_existing=True)
        api.request = original
        previous_calls = len(api.calls)
        with self.assertRaisesRegex(setup.SetupError, "existing Building Creator role has different permissions"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                            "Username-Password-Authentication", 5080, adopt_existing=True)
        self.assertEqual(len(api.calls), previous_calls)

    def test_creator_permission_assignment_uncertain_success_is_reused_on_retry(self):
        api = FakeAuth0()
        original = api.request

        def request(method, path, body=None):
            result = original(method, path, body)
            if method == "POST" and path.endswith("/permissions") and body["permissions"][0]["permission_name"] == "buildings:create":
                raise setup.SetupError("Permission assignment outcome uncertain")
            return result

        api.request = request
        with self.assertRaisesRegex(setup.SetupError, "outcome uncertain"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                            "Username-Password-Authentication", 5080, adopt_existing=True)
        api.request = original
        creator = next(role for role in api.roles if role["name"] == "Building Creator")
        prior_calls = len(api.calls)
        setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                        "Username-Password-Authentication", 5080, adopt_existing=True)
        self.assertFalse(any(path.startswith(f'/roles/{creator["id"]}/') and method != "GET"
                             for method, path, _ in api.calls[prior_calls:]))

    def test_new_creator_with_unexpected_members_is_not_granted_permission(self):
        api = FakeAuth0()
        original = api.request

        def request(method, path, body=None):
            result = original(method, path, body)
            if method == "POST" and path == "/roles" and body["name"] == "Building Creator":
                api.role_members[result["id"]] = [{"user_id": "unexpected-member"}]
            return result

        api.request = request
        with self.assertRaisesRegex(setup.SetupError, "role has members"):
            setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                            "Username-Password-Authentication", 5080, adopt_existing=True)
        creator = next(role for role in api.roles if role["name"] == "Building Creator")
        self.assertNotIn(creator["id"], api.role_permissions)

    def test_adopted_gateway_has_unexpected_flows_removed(self):
        api = FakeAuth0()
        api.clients[0]["grant_types"].append("password")
        setup.provision(api, "example.us.auth0.com", "https://devices-api.example",
                        "Username-Password-Authentication", 5080, adopt_existing=True)
        self.assertEqual(api.clients[0]["grant_types"], ["authorization_code", "refresh_token"])

    def test_invalid_domain_is_rejected_before_token_prompt(self):
        result = subprocess.run(
            [sys.executable, str(ROOT / "deploy" / "auth0" / "auth0-dev-setup.py"), "--domain", "auth0.com.attacker.test"],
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

    def test_other_bad_requests_keep_generic_safe_diagnostic(self):
        api = setup.Auth0("example.us.auth0.com", "private-token")
        response = b'{"errorCode":"unknown","message":"private-secret"}'
        error = HTTPError("https://example.us.auth0.com", 400, "bad request", {}, io.BytesIO(response))
        with patch.object(api.opener, "open", side_effect=error):
            with self.assertRaises(setup.SetupError) as raised:
                api.request("POST", "/clients", {"name": "example"})
        self.assertIn("POST /clients failed (HTTP 400)", str(raised.exception))
        self.assertNotIn("private", str(raised.exception))

    def test_rate_limit_retries_same_mutation_after_server_reset(self):
        api = setup.Auth0("example.us.auth0.com", "private-token")
        headers = Message()
        headers["X-RateLimit-Reset"] = "1002"
        error = HTTPError("https://example.us.auth0.com", 429, "limited", headers, io.BytesIO(b"private-secret"))
        response = io.BytesIO(b'{"id":"created"}')
        stderr = io.StringIO()
        with patch.object(api.opener, "open", side_effect=[error, response]) as opened, \
             patch.object(setup.time, "time", return_value=1000), \
             patch.object(setup.time, "sleep") as sleep, redirect_stderr(stderr):
            self.assertEqual(api.request("POST", "/clients", {"name": "example"}), {"id": "created"})
        self.assertEqual(opened.call_count, 2)
        self.assertEqual(opened.call_args_list[0].args[0].data, opened.call_args_list[1].args[0].data)
        sleep.assert_called_once_with(3)
        self.assertIn("rate limit", stderr.getvalue().lower())
        self.assertNotIn("private", stderr.getvalue())

    def test_rate_limit_retries_are_bounded_and_do_not_leak_details(self):
        api = setup.Auth0("example.us.auth0.com", "private-token")
        def limited(*args, **kwargs):
            raise HTTPError("https://example.us.auth0.com", 429, "limited", Message(), io.BytesIO(b"private-secret"))

        with patch.object(api.opener, "open", side_effect=limited) as opened, \
             patch.object(setup.time, "sleep") as sleep, redirect_stderr(io.StringIO()):
            with self.assertRaisesRegex(setup.SetupError, "HTTP 429") as raised:
                api.request("GET", "/clients")
        self.assertEqual(opened.call_count, 6)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [1, 2, 4, 8, 16])
        self.assertNotIn("private", str(raised.exception))

    def test_rate_limit_respects_retry_after_and_rejects_long_waits(self):
        api = setup.Auth0("example.us.auth0.com", "private-token")
        headers = Message()
        headers["Retry-After"] = "120"
        error = HTTPError("https://example.us.auth0.com", 429, "limited", headers, io.BytesIO())
        with patch.object(api.opener, "open", side_effect=error) as opened, \
             patch.object(setup.time, "sleep") as sleep:
            with self.assertRaisesRegex(setup.SetupError, "HTTP 429"):
                api.request("GET", "/clients")
        self.assertEqual(opened.call_count, 1)
        sleep.assert_not_called()

    def test_rate_limit_honors_retry_after_http_date(self):
        api = setup.Auth0("example.us.auth0.com", "private-token")
        headers = Message()
        headers["Retry-After"] = "Thu, 01 Jan 1970 00:16:45 GMT"
        error = HTTPError("https://example.us.auth0.com", 429, "limited", headers, io.BytesIO())
        with patch.object(api.opener, "open", side_effect=[error, io.BytesIO(b"{}")]), \
             patch.object(setup.time, "time", return_value=1000), \
             patch.object(setup.time, "sleep") as sleep, redirect_stderr(io.StringIO()):
            self.assertEqual(api.request("GET", "/clients"), {})
        sleep.assert_called_once_with(5)

    def test_rate_limit_honors_retry_after_seconds(self):
        api = setup.Auth0("example.us.auth0.com", "private-token")
        headers = Message()
        headers["Retry-After"] = "7"
        error = HTTPError("https://example.us.auth0.com", 429, "limited", headers, io.BytesIO())
        with patch.object(api.opener, "open", side_effect=[error, io.BytesIO(b"{}")]), \
             patch.object(setup.time, "sleep") as sleep, redirect_stderr(io.StringIO()):
            self.assertEqual(api.request("GET", "/clients"), {})
        sleep.assert_called_once_with(7)

    def test_connection_failure_is_not_retried(self):
        api = setup.Auth0("example.us.auth0.com", "private-token")
        with patch.object(api.opener, "open", side_effect=TimeoutError) as opened, \
             patch.object(setup.time, "sleep") as sleep:
            with self.assertRaisesRegex(setup.SetupError, "failed to connect"):
                api.request("POST", "/clients", {"name": "example"})
        self.assertEqual(opened.call_count, 1)
        sleep.assert_not_called()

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
