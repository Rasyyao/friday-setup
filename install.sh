#!/bin/sh
# macOS installer. Options: --dry-run, --no-service. The work is in setup/install.py.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is missing. Install it with: xcode-select --install   (or https://www.python.org/downloads/)" >&2
  exit 1
fi
exec python3 "$here/setup/install.py" "$@"
