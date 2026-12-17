#!/bin/sh
# Determines which Toolchain images, Kit Images, sidecars, addon-builder,
# and Templates need testing or publishing for the current GitHub Actions event.
# Outputs JSON matrix arrays and boolean guards to stdout (and $GITHUB_OUTPUT).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=${REPO_ROOT:-$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)}
TOOLCHAINS_DIR=${TOOLCHAINS_DIR:-${REPO_ROOT}/toolchains}
KITS_DIR=${KITS_DIR:-${REPO_ROOT}/kits}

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

# Discover Toolchains dynamically from <TOOLCHAINS_DIR>/*/Dockerfile
all_toolchains=""
for df in "${TOOLCHAINS_DIR}"/*/Dockerfile; do
  [ -f "$df" ] || continue
  t=$(basename "$(dirname "$df")")
  all_toolchains=$(add_unique "$t" "$all_toolchains")
done
if [ -n "$all_toolchains" ]; then
  all_toolchains=$(printf '%s\n' $all_toolchains | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//')
fi

# Discover Kit Images dynamically from <KITS_DIR>/*/Dockerfile (skipping _-prefixed dirs)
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

# Discover sidecars dynamically from <REPO_ROOT>/{egress-proxy,mcp-gateway}/Dockerfile
all_sidecars=""
for s in egress-proxy mcp-gateway; do
  if [ -f "${REPO_ROOT}/${s}/Dockerfile" ]; then
    all_sidecars=$(add_unique "$s" "$all_sidecars")
  fi
done

has_addon_builder=false
if [ -f "${REPO_ROOT}/addon-builder/Dockerfile" ]; then
  has_addon_builder=true
fi

everything=false
files=""

case "$EVENT_NAME" in
  schedule|workflow_dispatch)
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

img_toolchains=""
tpl_toolchains=""
tst_toolchains=""
changed_kits=""
tst_kits=""
changed_sidecars=""
changed_addon_builder=false
test_addon_builder=false

if [ "$everything" = true ]; then
  img_toolchains=$all_toolchains
  tpl_toolchains=$all_toolchains
  tst_toolchains=$all_toolchains
  changed_kits=$all_kits
  tst_kits=$all_kits
  changed_sidecars=$all_sidecars
  changed_addon_builder=$has_addon_builder
  test_addon_builder=$has_addon_builder
else
  all_img=false
  all_tpl=false
  all_tst=false
  old_ifs=$IFS
  IFS='
'
  set -f
  for f in $files; do
    [ -n "$f" ] || continue
    case "$f" in
      base/*|addons/*|.dockerignore)
        all_img=true
        all_tst=true
        ;;
      toolchains/*)
        rest=${f#toolchains/}
        t=${rest%%/*}
        if in_list "$t" "$all_toolchains"; then
          img_toolchains=$(add_unique "$t" "$img_toolchains")
          tpl_toolchains=$(add_unique "$t" "$tpl_toolchains")
          tst_toolchains=$(add_unique "$t" "$tst_toolchains")
        fi
        ;;
      kits/*)
        rest=${f#kits/}
        k=${rest%%/*}
        if in_list "$k" "$all_kits"; then
          changed_kits=$(add_unique "$k" "$changed_kits")
          tst_kits=$(add_unique "$k" "$tst_kits")
          if [ "$k" = "claude" ] || [ "$k" = "codex" ]; then
            all_tpl=true
          fi
        fi
        ;;
      addon-builder/*|skills/dev-container/scripts/addons/*|skills/dev-container/scripts/package.json|skills/dev-container/scripts/pnpm-lock.yaml|skills/dev-container/scripts/pnpm-workspace.yaml)
        if [ "$has_addon_builder" = true ]; then
          changed_addon_builder=true
          test_addon_builder=true
          all_tpl=true
        fi
        all_tst=true
        ;;
      templates/*)
        rest=${f#templates/}
        t=${rest%%/*}
        if in_list "$t" "$all_toolchains"; then
          tpl_toolchains=$(add_unique "$t" "$tpl_toolchains")
          tst_toolchains=$(add_unique "$t" "$tst_toolchains")
        fi
        ;;
      egress-proxy/*|mcp-gateway/*)
        s=${f%%/*}
        if in_list "$s" "$all_sidecars"; then
          changed_sidecars=$(add_unique "$s" "$changed_sidecars")
        fi
        # Templates pin egressProxyImage.default, so an egress-proxy change republishes Templates.
        if [ "$s" = "egress-proxy" ]; then
          all_tpl=true
        fi
        all_tst=true
        ;;
      scripts/check-kit-image.sh)
        tst_kits=$all_kits
        all_tst=true
        ;;
      scripts/*|tests/*|skills/dev-container/*|.github/*|renovate.json|package.json)
        all_tst=true
        ;;
    esac
  done
  set +f
  IFS=$old_ifs

  if [ "$all_img" = true ]; then
    img_toolchains=$all_toolchains
    tpl_toolchains=$all_toolchains
  fi
  if [ "$all_tpl" = true ]; then
    tpl_toolchains=$all_toolchains
  fi
  if [ "$all_tst" = true ]; then
    tst_toolchains=$all_toolchains
  fi
fi

test_toolchains=$(filter_order "$all_toolchains" "$tst_toolchains")
test_kits=$(filter_order "$all_kits" "$tst_kits")

on_main=false
if [ "$EVENT_NAME" != "pull_request" ] && [ "$REF" = "refs/heads/main" ]; then
  on_main=true
fi

publish_toolchains=""
template_toolchains=""
publish_sidecars=""
publish_kits=""
publish_addon_builder=false
if [ "$on_main" = true ]; then
  publish_toolchains=$(filter_order "$all_toolchains" "$img_toolchains")
  template_toolchains=$(filter_order "$all_toolchains" "$tpl_toolchains")
  publish_sidecars=$(filter_order "$all_sidecars" "$changed_sidecars")
  publish_kits=$(filter_order "$all_kits" "$changed_kits")
  publish_addon_builder=$changed_addon_builder
fi

out=$(cat <<EOF
test_toolchains=$(to_json_array "$test_toolchains")
publish_toolchains=$(to_json_array "$publish_toolchains")
template_toolchains=$(to_json_array "$template_toolchains")
publish_sidecars=$(to_json_array "$publish_sidecars")
test_kits=$(to_json_array "$test_kits")
publish_kits=$(to_json_array "$publish_kits")
has_test_toolchains=$(has_items "$test_toolchains")
has_publish_toolchains=$(has_items "$publish_toolchains")
has_template_toolchains=$(has_items "$template_toolchains")
has_publish_sidecars=$(has_items "$publish_sidecars")
has_test_kits=$(has_items "$test_kits")
has_publish_kits=$(has_items "$publish_kits")
test_addon_builder=${test_addon_builder}
publish_addon_builder=${publish_addon_builder}
EOF
)

printf '%s\n' "$out"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf '%s\n' "$out" >> "$GITHUB_OUTPUT"
fi
