#!/bin/sh
# Single Base postStartCommand entrypoint (runs as the dev user).
# Waits for the root egress/project-layer start-up step, scrubs any host
# credential bridges VS Code injected, and warns about unset Named Secrets.
set -eu
sh /usr/local/share/egress/wait-ready.sh
. /etc/profile.d/dev-setup-scrub.sh
sh /usr/local/share/dev-setup/check-secrets.sh
