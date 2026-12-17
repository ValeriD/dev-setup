#!/bin/sh
# Verifies that a built FROM scratch Kit overlay OCI image conforms to ADR-0009:
#   - Every file lives strictly under:
#       /usr/local/bin/
#       /opt/dev-setup/kits/<name>/
#       /etc/dev-setup/kits/<name>/
#     (or their parent directories).
#   - Zero setuid or setgid mode bits.
#   - Zero symlinks pointing outside the allowed prefixes.
#
# Usage: scripts/check-kit-overlay.sh <image> <kit-name>
#        scripts/check-kit-overlay.sh --tar-list <kit-name>   (reads `tar -tv` from stdin; Tier 1 tests)
set -eu

usage() {
  echo "usage: $0 <image> <kit-name> | --tar-list <kit-name>" >&2
  exit 2
}

[ "$#" -eq 2 ] || usage
mode=$1
kit=$2

if ! printf '%s\n' "$kit" | grep -Eq '^[a-z0-9][a-z0-9-]*$'; then
  echo "check-kit-overlay.sh: invalid kit name '$kit'" >&2
  exit 2
fi

stream_tar_list() {
  if [ "$mode" = "--tar-list" ]; then
    cat
  else
    cid=$(docker create "$mode" /bin/true)
    cleanup() {
      docker rm -f "$cid" >/dev/null 2>&1 || true
    }
    trap cleanup EXIT INT TERM
    docker export "$cid" | tar -tv
  fi
}

# Export container filesystem and inspect every tar entry.
# Note: `docker export` always synthesizes empty container mount stubs
# (.dockerenv, dev/*, proc/, sys/, etc/{hostname,hosts,mtab,resolv.conf})
# on a newly created scratch container; ignore only those exact zero-byte/stub
# entries while rejecting any real file outside the three reserved prefixes.
stream_tar_list | awk -v kit="$kit" '
  function is_allowed_path(p) {
    if (p ~ /^usr\/local\/bin\//) return 1
    if (index(p, "opt/dev-setup/kits/" kit "/") == 1) return 1
    if (index(p, "etc/dev-setup/kits/" kit "/") == 1) return 1
    return 0
  }

  function is_allowed_dir(p) {
    if (p == "usr" || p == "usr/local" || p == "usr/local/bin") return 1
    if (p == "opt" || p == "opt/dev-setup" || p == "opt/dev-setup/kits" || p == "opt/dev-setup/kits/" kit) return 1
    if (p == "etc" || p == "etc/dev-setup" || p == "etc/dev-setup/kits" || p == "etc/dev-setup/kits/" kit) return 1
    return is_allowed_path(p "/")
  }

  function is_docker_stub(mode, size, p, target) {
    ftype = substr(mode, 1, 1)
    if (ftype == "d" && (p == "dev" || p == "dev/pts" || p == "dev/shm" || p == "proc" || p == "sys")) return 1
    if (ftype == "-" && size == 0 && (p == ".dockerenv" || p == "dev/console" || p == "etc/hostname" || p == "etc/hosts" || p == "etc/resolv.conf")) return 1
    if (ftype == "l" && p == "etc/mtab" && target == "/proc/mounts") return 1
    return 0
  }

  function normalize_path(raw,    parts, n, stack, top, i, out) {
    n = split(raw, parts, "/")
    top = 0
    for (i = 1; i <= n; i++) {
      if (parts[i] == "" || parts[i] == ".") continue
      if (parts[i] == "..") {
        if (top == 0) return ""
        top--
      } else {
        stack[++top] = parts[i]
      }
    }
    out = ""
    for (i = 1; i <= top; i++) {
      out = (out == "" ? stack[i] : out "/" stack[i])
    }
    return out
  }

  function parent_dir(p,    idx) {
    idx = match(p, /\/[^\/]+$/)
    if (idx == 0) return ""
    return substr(p, 1, idx - 1)
  }

  {
    mode = $1
    size = $3 + 0
    # Strip the first 5 whitespace-separated fields (mode owner size date time)
    # to preserve filenames/targets that may contain spaces or " -> ".
    rest = $0
    for (i = 1; i <= 5; i++) {
      sub(/^[[:space:]]*[^[:space:]]+[[:space:]]+/, "", rest)
    }

    target = ""
    ftype = substr(mode, 1, 1)
    if (ftype == "l") {
      arrow = index(rest, " -> ")
      if (arrow > 0) {
        path = substr(rest, 1, arrow - 1)
        target = substr(rest, arrow + 4)
      } else {
        path = rest
      }
    } else if (ftype == "h") {
      # GNU tar represents hardlinks as "path link to target"
      arrow = index(rest, " link to ")
      if (arrow > 0) {
        path = substr(rest, 1, arrow - 1)
        target = substr(rest, arrow + 9)
      } else {
        path = rest
      }
    } else {
      path = rest
    }

    sub(/^\.\//, "", path)
    sub(/^\//, "", path)
    sub(/\/+$/, "", path)
    if (path == "") next

    if (is_docker_stub(mode, size, path, target)) next
    seen[path] = 1

    # 1. Check setuid / setgid bits
    if (mode ~ /[sS]/) {
      printf "check-kit-overlay.sh: setuid/setgid bit not allowed: %s (%s)\n", path, mode > "/dev/stderr"
      bad++
    }

    # 2. Check allowed prefixes
    if (ftype == "d") {
      if (!is_allowed_dir(path)) {
        printf "check-kit-overlay.sh: directory outside allowed prefixes: %s\n", path > "/dev/stderr"
        bad++
      }
    } else {
      if (!is_allowed_path(path)) {
        printf "check-kit-overlay.sh: file outside allowed prefixes: %s\n", path > "/dev/stderr"
        bad++
      } else {
        files++
      }
    }

    # 3. Check symlink targets (both absolute and relative escaping allowed prefixes)
    if (ftype == "l") {
      if (substr(target, 1, 1) == "/") {
        norm = normalize_path(substr(target, 2))
        if (norm == "" || !is_allowed_path(norm)) {
          printf "check-kit-overlay.sh: absolute symlink escapes allowed prefixes: %s -> %s\n", path, target > "/dev/stderr"
          bad++
        } else {
          links[++nlinks] = path
          link_raw[nlinks] = target
          link_norm[nlinks] = norm
        }
      } else {
        base = parent_dir(path)
        norm = normalize_path((base == "" ? "" : base "/") target)
        if (norm == "" || !is_allowed_path(norm)) {
          printf "check-kit-overlay.sh: relative symlink escapes allowed prefixes: %s -> %s\n", path, target > "/dev/stderr"
          bad++
        } else {
          links[++nlinks] = path
          link_raw[nlinks] = target
          link_norm[nlinks] = norm
        }
      }
    }
  }

  END {
    for (i = 1; i <= nlinks; i++) {
      if (!(link_norm[i] in seen)) {
        printf "check-kit-overlay.sh: broken symlink: %s -> %s (resolved: /%s)\n", links[i], link_raw[i], link_norm[i] > "/dev/stderr"
        bad++
      }
    }
    if (bad > 0) exit 1
    if (files == 0) {
      printf "check-kit-overlay.sh: overlay image contains no files under allowed prefixes for kit %s\n", kit > "/dev/stderr"
      exit 1
    }
    printf "kit overlay ok: %s (%d entries)\n", kit, files
  }
'
