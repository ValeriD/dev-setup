#!/bin/sh
# Determines which Variant images, sidecar images, and Templates need testing
# or publishing for the current GitHub Actions event.
# Outputs JSON matrix arrays and boolean guards to stdout (and $GITHUB_OUTPUT).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=${REPO_ROOT:-$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)}
VARIANTS_DIR=${VARIANTS_DIR:-${REPO_ROOT}/variants}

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

# Discover Variants dynamically from <VARIANTS_DIR>/*/Dockerfile
all_variants=""
for df in "${VARIANTS_DIR}"/*/Dockerfile; do
  [ -f "$df" ] || continue
  v=$(basename "$(dirname "$df")")
  all_variants=$(add_unique "$v" "$all_variants")
done
if [ -n "$all_variants" ]; then
  all_variants=$(printf '%s\n' $all_variants | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//')
fi

# Discover sidecars dynamically from <REPO_ROOT>/{egress-proxy,mcp-gateway}/Dockerfile
all_sidecars=""
for s in egress-proxy mcp-gateway; do
  if [ -f "${REPO_ROOT}/${s}/Dockerfile" ]; then
    all_sidecars=$(add_unique "$s" "$all_sidecars")
  fi
done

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

img_variants=""
tpl_variants=""
tst_variants=""
changed_sidecars=""

if [ "$everything" = true ]; then
  img_variants=$all_variants
  tpl_variants=$all_variants
  tst_variants=$all_variants
  changed_sidecars=$all_sidecars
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
      base/*|installer/*|extensions/*|kits/*|.dockerignore)
        all_img=true
        all_tst=true
        ;;
      variants/*)
        rest=${f#variants/}
        v=${rest%%/*}
        if in_list "$v" "$all_variants"; then
          img_variants=$(add_unique "$v" "$img_variants")
          tpl_variants=$(add_unique "$v" "$tpl_variants")
          tst_variants=$(add_unique "$v" "$tst_variants")
        fi
        ;;
      templates/*)
        rest=${f#templates/}
        v=${rest%%/*}
        if in_list "$v" "$all_variants"; then
          tpl_variants=$(add_unique "$v" "$tpl_variants")
          tst_variants=$(add_unique "$v" "$tst_variants")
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
      scripts/*|tests/*|skills/dev-container/*|.github/*|renovate.json|package.json)
        all_tst=true
        ;;
    esac
  done
  set +f
  IFS=$old_ifs

  if [ "$all_img" = true ]; then
    img_variants=$all_variants
    tpl_variants=$all_variants
  fi
  if [ "$all_tpl" = true ]; then
    tpl_variants=$all_variants
  fi
  if [ "$all_tst" = true ]; then
    tst_variants=$all_variants
  fi
fi

test_variants=$(filter_order "$all_variants" "$tst_variants")

on_main=false
if [ "$EVENT_NAME" != "pull_request" ] && [ "$REF" = "refs/heads/main" ]; then
  on_main=true
fi

publish_variants=""
template_variants=""
publish_sidecars=""
if [ "$on_main" = true ]; then
  publish_variants=$(filter_order "$all_variants" "$img_variants")
  template_variants=$(filter_order "$all_variants" "$tpl_variants")
  publish_sidecars=$(filter_order "$all_sidecars" "$changed_sidecars")
fi

out=$(cat <<EOF
test_variants=$(to_json_array "$test_variants")
publish_variants=$(to_json_array "$publish_variants")
template_variants=$(to_json_array "$template_variants")
publish_sidecars=$(to_json_array "$publish_sidecars")
has_test_variants=$(has_items "$test_variants")
has_publish_variants=$(has_items "$publish_variants")
has_template_variants=$(has_items "$template_variants")
has_publish_sidecars=$(has_items "$publish_sidecars")
EOF
)

printf '%s\n' "$out"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf '%s\n' "$out" >> "$GITHUB_OUTPUT"
fi
