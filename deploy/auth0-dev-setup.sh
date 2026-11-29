#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
if ! command -v python3 >/dev/null 2>&1; then
    echo 'Python 3 is required for Auth0 setup.' >&2
    exit 1
fi
exec python3 "$root/deploy/auth0-dev-setup.py" "$@"
