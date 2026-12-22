cd "$(dirname "$0")"
probe() {
  sleep 8
  D=$(docker inspect -f '{{.Id}} {{.State.StartedAt}}' browser-spike-a7-dev-1 | cut -c1-12,65-)
  S=$(docker inspect -f 'status={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{end}} netmode={{.HostConfig.NetworkMode}} started={{.State.StartedAt}}' browser-spike-a7-playwright-1 | sed -E 's/container:(.{12}).*( started)/container:\1\2/')
  echo "  dev=$D"; echo "  sidecar $S"
  timeout 40 docker compose exec -T dev node /tests/ws.mjs 1.63.0 2>&1 | grep -E '127.0.0.1:5173|FAIL' | head -2 | cut -c1-150
}
echo "## baseline"; probe
echo "## compose restart dev"; docker compose restart dev >/dev/null 2>&1; probe
echo "## up --force-recreate dev"; docker compose up -d --force-recreate --no-deps dev >/dev/null 2>&1; probe
echo "## up -d (after that)"; docker compose up -d >/dev/null 2>&1; probe
echo "## up --force-recreate dev (with deps)"; docker compose up -d --force-recreate dev 2>&1 | tail -4; probe
echo "## docker restart dev (outside compose)"; docker restart browser-spike-a7-dev-1 >/dev/null; probe
echo "## restart sidecar only"; docker compose restart playwright >/dev/null 2>&1; probe
echo "## stop then start whole project"; docker compose stop >/dev/null 2>&1; docker compose start 2>&1 | tail -3; probe
echo "## stop then up -d"; docker compose stop >/dev/null 2>&1; docker compose up -d >/dev/null 2>&1; probe
