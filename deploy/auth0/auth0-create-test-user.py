#!/usr/bin/env python3
import argparse
import getpass
import importlib.util
from pathlib import Path
import sys
import warnings


sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("auth0_setup", Path(__file__).with_name("auth0-dev-setup.py"))
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


def create_user(api, connection, email, password):
    result = api.request("POST", "/users", {
        "connection": connection,
        "email": email,
        "password": password,
        "email_verified": False,
        "verify_email": False,
    })
    if not isinstance(result, dict):
        raise setup.SetupError("Auth0 returned an unexpected user creation response.")
    setup.require_id(result, "user_id", "the created user")


def read_password(prompt):
    value = getpass.getpass(prompt)
    if value.startswith("\x1b[200~") and value.endswith("\x1b[201~"):
        return value[6:-6]
    return value


def main():
    parser = argparse.ArgumentParser(description="Create one disposable user in an Auth0 development tenant.")
    parser.add_argument("--domain", required=True, help="Auth0 tenant hostname ending in .auth0.com")
    parser.add_argument("--connection", default="Username-Password-Authentication")
    args = parser.parse_args()
    if not setup.valid_domain(args.domain):
        parser.error("--domain must be an Auth0 tenant hostname ending in .auth0.com, without a scheme or path")
    if not args.connection or any(char in args.connection for char in "\r\n\0"):
        parser.error("--connection must be a non-empty single-line connection name")

    try:
        print(f"This creates one user in {args.domain}. Use a development tenant and disposable user only.")
        if input(f"Type CREATE {args.domain} to confirm: ") != f"CREATE {args.domain}":
            raise setup.SetupError("User creation was not confirmed")
        email = input("Test user email: ").strip()
        if not email or email.count("@") != 1 or any(char.isspace() or char == "\0" for char in email):
            raise setup.SetupError("Enter a valid single email address")
        token = setup.read_management_token()
        with setup.hidden_input_mode(), warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            password = read_password("Test user password (input hidden): ")
            confirmation = read_password("Confirm password (input hidden): ")
        if not password or any(char in password for char in "\r\n\0"):
            raise setup.SetupError("A non-empty, single-line password is required")
        if password != confirmation:
            raise setup.SetupError("Passwords do not match")
        create_user(setup.Auth0(args.domain, token), args.connection, email, password)
        print("User created without email verification or roles. Find the user ID in the Auth0 dashboard.")
        print("Complete email verification, MFA and administrator bootstrap separately if needed.")
    except (setup.SetupError, EOFError, KeyboardInterrupt, getpass.GetPassWarning) as error:
        message = str(error or "input cancelled").rstrip(".")
        print(f"Auth0 test-user creation failed: {message}. If a request was sent, check the tenant before retrying.",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
