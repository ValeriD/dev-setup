// CLI entrypoint for the isolated mcp-gateway sidecar (ADR-0007).
import http from 'node:http';
import { loadConfig } from './config.mjs';
import { installGatewayServers } from './install.mjs';
import { createGatewayServer } from './bridge.mjs';

function parseArgs(argv) {
  const opts = {
    config: process.env.MCP_GATEWAY_CONFIG || '/etc/mcp-gateway/config.json',
    mcpRoot: process.env.MCP_GATEWAY_ROOT || '/var/lib/mcp-gateway/servers',
    host: process.env.MCP_GATEWAY_HOST || '0.0.0.0',
    port: Number(process.env.MCP_GATEWAY_PORT || '8090'),
    healthcheck: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--healthcheck') opts.healthcheck = true;
    else if (a === '--config') opts.config = argv[++i];
    else if (a === '--mcp-root') opts.mcpRoot = argv[++i];
    else if (a === '--host') opts.host = argv[++i];
    else if (a === '--port') opts.port = Number(argv[++i]);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`invalid port: ${opts.port}`);
  }
  return opts;
}

function runHealthcheck(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200 ? 0 : 1);
    });
    req.on('error', () => resolve(1));
    req.on('timeout', () => {
      req.destroy();
      resolve(1);
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.healthcheck) {
    process.exit(await runHealthcheck(opts.port));
  }

  const config = loadConfig(opts.config);
  const installed = installGatewayServers(config.servers, { mcpRoot: opts.mcpRoot });
  const server = createGatewayServer(installed);

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  await server.listen(opts.port, opts.host);
  const addr = server.address();
  process.stderr.write(`mcp-gateway listening on http://${addr.address}:${addr.port} (${installed.length} servers)\n`);
}

main().catch((err) => {
  process.stderr.write(`mcp-gateway fatal: ${err.message}\n`);
  process.exit(1);
});
