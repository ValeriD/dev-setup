#!/bin/sh
# selftest.sh DNSMASQ_PID: prove the firewall is closed, not merely loaded.
# Runs as root through the local resolver; any failed check exits non-zero.
set -eu
pid=$1

kill -0 "$pid" || { echo "dnsmasq is not running" >&2; exit 1; }

first=$(sed -n '1p' /run/egress/domains)
ok=
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if getent ahostsv4 "$first" >/dev/null 2>&1; then ok=1; break; fi
  sleep 0.5
done
[ -n "$ok" ] || { echo "allowlisted name $first does not resolve" >&2; exit 1; }

if getent ahostsv4 not-allowlisted.example.com >/dev/null 2>&1; then
  echo "non-allowlisted name resolves" >&2
  exit 1
fi

# Behavioural checks over the wire (pure POSIX sh + curl, no Variant runtime).
if curl -4 -k -sS --connect-timeout 3 --max-time 3 -o /dev/null https://1.1.1.1/ 2>/dev/null; then
  echo "direct IP egress is open" >&2
  exit 1
fi
if curl -6 -k -sS --connect-timeout 3 --max-time 3 -o /dev/null 'https://[2606:4700:4700::1111]/' 2>/dev/null; then
  echo "IPv6 egress is open" >&2
  exit 1
fi
if ! curl -4 -sS --connect-timeout 8 --max-time 8 -o /dev/null "https://$first/"; then
  echo "allowlisted host $first unreachable" >&2
  exit 1
fi
