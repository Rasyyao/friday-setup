#!/bin/sh
# Never read browser cookies or their Keychain key (used only for OpenCode Go).
export USAGEBAR_DISABLE_BROWSER_COOKIES=1
exec "$HOME/.local/bin/usagebar" "$@"
