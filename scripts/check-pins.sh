#!/bin/sh
# Fails when a workflow `uses:` is not pinned to a full commit SHA, or a
# Dockerfile base image / workflow container image is not pinned to a digest.
# Run in CI on every PR.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)

check_file() {
  file=$1
  if [ ! -f "$file" ]; then
    printf '%s: file not found\n' "$file" >&2
    return 1
  fi

  is_yaml=0
  case "$file" in
    *.yml|*.yaml) is_yaml=1 ;;
  esac

  awk -v file="$file" -v is_yaml="$is_yaml" '
    function is_hex(s, n) {
      return length(s) == n && s ~ /^[0-9a-f]+$/
    }
    function strip_quotes(s) {
      if ((substr(s, 1, 1) == "\"" && substr(s, length(s), 1) == "\"") ||
          (substr(s, 1, 1) == "\047" && substr(s, length(s), 1) == "\047")) {
        return substr(s, 2, length(s) - 2)
      }
      return s
    }
    function has_digest(ref,    idx, hex) {
      idx = index(ref, "@sha256:")
      if (idx == 0) return 0
      hex = substr(ref, idx + 8)
      return is_hex(hex, 64)
    }
    function has_sha(ref,    parts, n) {
      n = split(ref, parts, "@")
      if (n < 2) return 0
      return is_hex(parts[n], 40)
    }
    {
      sub(/\r$/, "")
      lines[NR] = $0
      if ($0 ~ /^[Ff][Rr][Oo][Mm][[:space:]]+/) {
        n = split($0, tok, /[[:space:]]+/)
        for (k = 2; k <= n - 1; k++) {
          if (tolower(tok[k]) == "as" && tok[k + 1] != "" && substr(tok[k + 1], 1, 1) != "#") {
            aliases[tolower(tok[k + 1])] = 1
          }
        }
      }
    }
    END {
      bad = 0
      for (i = 1; i <= NR; i++) {
        line = lines[i]
        where = file ":" i

        if (line ~ /^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*[^[:space:]]+/) {
          val = line
          sub(/^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*/, "", val)
          sub(/[[:space:]].*$/, "", val)
          val = strip_quotes(val)
          if (substr(val, 1, 2) != "./" && !has_sha(val)) {
            printf "%s: action not pinned to a full commit SHA: %s\n", where, val > "/dev/stderr"
            bad++
          }
        }

        if (is_yaml && line ~ /^[[:space:]]*(-[[:space:]]*)?image:[[:space:]]*[^[:space:]]+/) {
          val = line
          sub(/^[[:space:]]*(-[[:space:]]*)?image:[[:space:]]*/, "", val)
          sub(/[[:space:]]+#.*$/, "", val)
          sub(/[[:space:]]+$/, "", val)
          if (index(val, "${{") == 0) {
            val = strip_quotes(val)
            if (val != "" && !has_digest(val)) {
              printf "%s: image not pinned to a digest: %s\n", where, val > "/dev/stderr"
              bad++
            }
          }
        }

        if (line ~ /^[Ff][Rr][Oo][Mm][[:space:]]+/) {
          n = split(line, tok, /[[:space:]]+/)
          ref = ""
          for (k = 2; k <= n; k++) {
            if (substr(tok[k], 1, 2) == "--") continue
            ref = tok[k]
            break
          }
          if (ref != "" && tolower(ref) != "scratch" && !(tolower(ref) in aliases) && !has_digest(ref)) {
            printf "%s: base image not pinned to a digest: %s\n", where, ref > "/dev/stderr"
            bad++
          }
        }
      }
      exit (bad > 0 ? 1 : 0)
    }
  ' "$file"
}

count=0
failed=0

if [ "$#" -gt 0 ]; then
  for f in "$@"; do
    count=$((count + 1))
    if ! check_file "$f"; then
      failed=1
    fi
  done
else
  cd "$REPO_ROOT"
  for f in .github/workflows/*.yml .github/workflows/*.yaml .github/actions/*/*.yml .github/actions/*/*.yaml variants/*/Dockerfile kits/*/Dockerfile extension-builder/Dockerfile egress-proxy/Dockerfile mcp-gateway/Dockerfile; do
    [ -f "$f" ] || continue
    count=$((count + 1))
    if ! check_file "$f"; then
      failed=1
    fi
  done
fi

if [ "$failed" -ne 0 ]; then
  exit 1
fi

printf 'pins ok (%d files)\n' "$count"
