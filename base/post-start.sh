#!/bin/sh
# Single Base postStartCommand entrypoint (runs as the dev user).
# Scrubs any host credential bridges VS Code injected, and warns about unset Named Secrets.
set -eu
. /etc/profile.d/dev-setup-scrub.sh
sh /usr/local/share/dev-setup/check-secrets.sh
