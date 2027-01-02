#!/bin/sh
# Determines which images to build/publish and whether Docker smoke tests need
# to run for the current GitHub Actions event.
# Outputs JSON matrix arrays and boolean guards to stdout (and $GITHUB_OUTPUT).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=${REPO_ROOT:-$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)}
TOOLCHAINS_DIR=${TOOLCHAINS_DIR:-${REPO_ROOT}/catalog/toolchains}
KITS_DIR=${KITS_DIR:-${REPO_ROOT}/catalog/kits}

EVENT_NAME=${EVENT_NAME:-}
REF=${REF:-}
BASE_REF=${BASE_REF:-}
BEFORE=${BEFORE:-}

in_list() {
  case " $2 " in
    *" $1 "*) return 0 ;;
    *) return 1 ;;
  esac
}

add_unique() {
  item=$1
  list=$2
  if in_list "$item" "$list"; then
    printf '%s' "$list"
  elif [ -z "$list" ]; then
    printf '%s' "$item"
  else
    printf '%s %s' "$list" "$item"
  fi
}

filter_order() {
  ordered=$1
  selected=$2
  res=""
  for item in $ordered; do
    if in_list "$item" "$selected"; then
      res=$(add_unique "$item" "$res")
    fi
  done
  printf '%s' "$res"
}

to_json_array() {
  res="["
  first=1
  for item in $1; do
    if [ "$first" -eq 1 ]; then
      res="${res}\"${item}\""
      first=0
    else
      res="${res},\"${item}\""
    fi
  done
  printf '%s]' "$res"
}

has_items() {
  if [ -n "$1" ]; then
    printf 'true'
  else
    printf 'false'
  fi
}

# Discover Toolchains from <TOOLCHAINS_DIR>/*/Dockerfile
all_toolchains=""
for df in "${TOOLCHAINS_DIR}"/*/Dockerfile; do
  [ -f "$df" ] || continue
  t=$(basename "$(dirname "$df")")
  all_toolchains=$(add_unique "$t" "$all_toolchains")
done
if [ -n "$all_toolchains" ]; then
  all_toolchains=$(printf '%s\n' $all_toolchains | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//')
fi

# Discover Kit Images from <KITS_DIR>/*/Dockerfile (skipping _-prefixed dirs)
all_kits=""
for df in "${KITS_DIR}"/*/Dockerfile; do
  [ -f "$df" ] || continue
  k=$(basename "$(dirname "$df")")
  case "$k" in
    _*) continue ;;
  esac
  all_kits=$(add_unique "$k" "$all_kits")
done
if [ -n "$all_kits" ]; then
  all_kits=$(printf '%s\n' $all_kits | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//')
fi

# Discover sidecars from <REPO_ROOT>/core/{egress-proxy,mcp-gateway}/Dockerfile
all_sidecars=""
for s in egress-proxy mcp-gateway; do
  if [ -f "${REPO_ROOT}/core/${s}/Dockerfile" ]; then
    all_sidecars=$(add_unique "$s" "$all_sidecars")
  fi
done

has_addon_builder=false
if [ -f "${REPO_ROOT}/core/addon-builder/Dockerfile" ]; then
  has_addon_builder=true
fi

# Build canonical target order: toolchain/*, sidecar/*, kit/*, addon-builder
all_images=""
for t in $all_toolchains; do
  all_images=$(add_unique "toolchain/${t}" "$all_images")
done
for s in $all_sidecars; do
  all_images=$(add_unique "sidecar/${s}" "$all_images")
done
for k in $all_kits; do
  all_images=$(add_unique "kit/${k}" "$all_images")
done
if [ "$has_addon_builder" = true ]; then
  all_images=$(add_unique "addon-builder" "$all_images")
fi

everything=false
files=""

case "$EVENT_NAME" in
  workflow_dispatch)
    everything=true
    ;;
  *)
    if [ "${CHANGED_FILES+set}" = "set" ]; then
      files=$CHANGED_FILES
    else
      base=""
      case "$EVENT_NAME" in
        pull_request)
          base=$(git -C "$REPO_ROOT" merge-base "origin/${BASE_REF}" HEAD 2>/dev/null) || base=""
          ;;
        push)
          base=$BEFORE
          ;;
      esac
      case "$base" in
        ""|*[!0-9a-fA-F]*)
          base=""
          ;;
        *)
          case "$base" in
            *[!0]*) ;;
            *) base="" ;;
          esac
          ;;
      esac
      if [ -z "$base" ] || ! git -C "$REPO_ROOT" cat-file -e "${base}^{commit}" 2>/dev/null; then
        everything=true
      elif ! files=$(git -C "$REPO_ROOT" diff --name-only "$base" HEAD 2>/dev/null); then
        everything=true
      fi
    fi
    ;;
esac

build_targets=""
publish_targets=""
changed_kits=""
run_smoke=false

if [ "$everything" = true ]; then
  build_targets=$all_images
  publish_targets=$all_images
  changed_kits=$all_kits
  run_smoke=true
else
  all_tc=false
  all_kit_checks=false
  old_ifs=$IFS
  IFS='
'
  set -f
  for f in $files; do
    [ -n "$f" ] || continue
    case "$f" in
      core/base/*|.dockerignore)
        all_tc=true
        run_smoke=true
        ;;
      catalog/toolchains/*)
        rest=${f#catalog/toolchains/}
        t=${rest%%/*}
        if in_list "$t" "$all_toolchains"; then
          build_targets=$(add_unique "toolchain/${t}" "$build_targets")
          publish_targets=$(add_unique "toolchain/${t}" "$publish_targets")
          run_smoke=true
        fi
        ;;
      catalog/kits/*)
        rest=${f#catalog/kits/}
        k=${rest%%/*}
        if in_list "$k" "$all_kits"; then
          build_targets=$(add_unique "kit/${k}" "$build_targets")
          publish_targets=$(add_unique "kit/${k}" "$publish_targets")
          changed_kits=$(add_unique "$k" "$changed_kits")
          # The smoke tests assemble and boot every Kit; its docs change nothing they run.
          case "$f" in
            *.md) ;;
            *) run_smoke=true ;;
          esac
        fi
        ;;
      catalog/presets/frontend-development.json)
        # The one Preset a smoke test (one-command-smoke) adopts and boots.
        run_smoke=true
        ;;
      core/addon-builder/*|skills/dev-container/scripts/addons/*|skills/dev-container/scripts/package.json|skills/dev-container/scripts/pnpm-lock.yaml|skills/dev-container/scripts/pnpm-workspace.yaml)
        if [ "$has_addon_builder" = true ]; then
          build_targets=$(add_unique "addon-builder" "$build_targets")
          publish_targets=$(add_unique "addon-builder" "$publish_targets")
        fi
        run_smoke=true
        ;;
      core/egress-proxy/*|core/mcp-gateway/*)
        rest=${f#core/}
        s=${rest%%/*}
        if in_list "$s" "$all_sidecars"; then
          build_targets=$(add_unique "sidecar/${s}" "$build_targets")
          publish_targets=$(add_unique "sidecar/${s}" "$publish_targets")
        fi
        run_smoke=true
        ;;
      scripts/check-kit-image.sh)
        all_kit_checks=true
        ;;
      tests/*-smoke.test.mjs|tests/lib.mjs|tests/kit-fixtures.mjs|skills/dev-container/scripts/*.mjs|skills/dev-container/scripts/test/status.test.mjs|.github/workflows/*|.github/actions/*)
        run_smoke=true
        ;;
    esac
  done
  set +f
  IFS=$old_ifs

  if [ "$all_tc" = true ]; then
    for t in $all_toolchains; do
      build_targets=$(add_unique "toolchain/${t}" "$build_targets")
      publish_targets=$(add_unique "toolchain/${t}" "$publish_targets")
    done
  fi
  if [ "$all_kit_checks" = true ]; then
    for k in $all_kits; do
      build_targets=$(add_unique "kit/${k}" "$build_targets")
    done
  fi
fi

images=$(filter_order "$all_images" "$build_targets")

on_main=false
if [ "$EVENT_NAME" != "pull_request" ] && [ "$REF" = "refs/heads/main" ]; then
  on_main=true
fi

publish_images=""
publish_kits=""
if [ "$on_main" = true ]; then
  publish_images=$(filter_order "$all_images" "$publish_targets")
  publish_kits=$(filter_order "$all_kits" "$changed_kits")
fi

out=$(cat <<EOF
images=$(to_json_array "$images")
has_images=$(has_items "$images")
run_smoke=${run_smoke}
publish_images=$(to_json_array "$publish_images")
has_publish_images=$(has_items "$publish_images")
publish_kits=$(to_json_array "$publish_kits")
has_publish_kits=$(has_items "$publish_kits")
EOF
)

printf '%s\n' "$out"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf '%s\n' "$out" >> "$GITHUB_OUTPUT"
fi
