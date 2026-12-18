#!/bin/sh
# Runs as the container user from postStartCommand. Queries egress-proxy /status
# and warns (never fails) for each Named Secret that is unset or empty in
# egress-proxy. Only secret names are returned and printed; values never are.
set -eu

STATUS_URL=${DEV_SETUP_PROXY_STATUS_URL:-http://egress-proxy:8080/status}
body=$(curl -fsS --max-time 2 "$STATUS_URL" 2>/dev/null || true)
[ -n "$body" ] || exit 0

names=$(printf '%s\n' "$body" \
  | sed -n 's/.*"missingSecrets"[[:space:]]*:[[:space:]]*\[\([^]]*\)\].*/\1/p' \
  | tr ',' '\n' \
  | sed -n 's/^[[:space:]]*"\([A-Z_][A-Z0-9_]*\)"[[:space:]]*$/\1/p')

for name in $names; do
  printf 'dev-setup: WARNING: secret %s is not set in egress-proxy. Export %s on the host and recreate the Compose stack.\n' "$name" "$name" >&2
done
exit 0
