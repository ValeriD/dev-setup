#!/bin/sh
# usage: cli.sh <cli-version> <mode> [endpoint]
B=/opt/spike/cli-$1/node_modules/.bin/playwright-cli
EP=${3:-ws://127.0.0.1:3333/?browser=chromium}
mkdir -p /tmp/w-$1-$2 && cd /tmp/w-$1-$2
run() { echo "\$ playwright-cli $*"; "$B" "$@" 2>&1 | grep -v '^ *$' | head -${N:-14}; }
case $2 in
  attach) run attach --endpoint="$EP" --session=a; run -s=a goto http://127.0.0.1:5173/; run -s=a snapshot; run -s=a detach;;
  config) run -s=c open --config=/tests/cli-remote.json http://127.0.0.1:5173/; run -s=c eval 'document.title'; run -s=c close;;
  env) export PLAYWRIGHT_MCP_CONFIG=/tests/cli-remote.json; run open http://127.0.0.1:5173/; run eval 'document.title'; run close;;
  global) mkdir -p $HOME/.playwright && cp /tests/cli-remote.json $HOME/.playwright/cli.config.json; run open http://127.0.0.1:5173/; run eval 'document.title'; run close; rm $HOME/.playwright/cli.config.json;;
esac
