#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
if ! command -v python3 >/dev/null 2>&1; then
    echo 'Python 3 is required for Auth0 test-user creation.' >&2
    exit 1
fi
exec python3 "$script_dir/auth0-create-test-user.py" "$@"
