// Unit tests for gateway-mode MCP config rendering (`extensions/mcp.mjs`).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import {
  writeMcpConfig,
  secretNames,
  renderMcpGatewayConfig,
  hasStdioMcp,
  gatewayMcpUrl,
  DEFAULT_MCP_GATEWAY_URL,
} from '../extensions/index.mjs';

const root = mkdtempSync(join(tmpdir(), 'extensions-mcp-'));
after(() => rmSync(root, { recursive: true, force: true }));

const paths = () => {
  const d = mkdtempSync(join(root, 't-'));
  return {
    claudeMcp: join(d, 'claude/managed-mcp.json'),
    codexConfig: join(d, 'codex.toml'),
    gatewayConfig: join(d, 'mcp-gateway.json'),
  };
};
const stdio = { kind: 'mcp', agents: ['claude', 'codex'], name: 'gh', source: { npm: '@acme/gh-server', version: '1.0.0' }, env: ['GH_TOKEN'] };
const remote = { kind: 'mcp-remote', agents: ['claude', 'codex'], name: 'docs', url: 'https://mcp.example.com/x', egress: ['mcp.example.com'], bearerTokenEnv: 'DOCS_TOKEN' };
const base = '# keep me\nsandbox_mode = "danger-full-access"\n';

test('gateway mode renders stdio MCPs as internal HTTP URLs for both Agents and writes mcp-gateway.json', () => {
  const p = paths();
  writeFileSync(p.codexConfig, base);

  const r = writeMcpConfig([stdio, remote], p);

  assert.equal(hasStdioMcp([stdio, remote]), true);
  assert.equal(gatewayMcpUrl('gh'), `${DEFAULT_MCP_GATEWAY_URL}/mcp/gh`);
  assert.equal(gatewayMcpUrl('gh', 'http://mcp-gateway:8090/'), 'http://mcp-gateway:8090/mcp/gh');
  assert.deepEqual(r.servers, ['gh', 'docs']);
  assert.deepEqual(r.gatewayServers, ['gh']);

  // Claude managed-mcp.json: stdio entry becomes internal HTTP URL with no env/secrets.
  const claude = JSON.parse(readFileSync(p.claudeMcp, 'utf8')).mcpServers;
  assert.deepEqual(claude.gh, { type: 'http', url: 'http://mcp-gateway:8090/mcp/gh' });
  assert.deepEqual(claude.docs, { type: 'http', url: 'https://mcp.example.com/x', headers: { Authorization: 'Bearer ${DOCS_TOKEN}' } });

  // Codex config.toml: hand-written part untouched; stdio entry becomes internal HTTP URL with no env_vars.
  const text = readFileSync(p.codexConfig, 'utf8');
  assert.ok(text.startsWith(base), 'hand-written part untouched');
  const codex = parse(text);
  assert.equal(codex.sandbox_mode, 'danger-full-access');
  assert.deepEqual({ ...codex.mcp_servers.gh }, { url: 'http://mcp-gateway:8090/mcp/gh' });
  assert.equal(codex.mcp_servers.docs.url, 'https://mcp.example.com/x');
  assert.equal(codex.mcp_servers.docs.bearer_token_env_var, 'DOCS_TOKEN');

  // mcp-gateway.json: only kind="mcp" entries, pinned npm@version, env names only (never values).
  const gw = JSON.parse(readFileSync(p.gatewayConfig, 'utf8'));
  assert.deepEqual(gw, {
    servers: [
      {
        name: 'gh',
        source: { npm: '@acme/gh-server', version: '1.0.0' },
        env: ['GH_TOKEN'],
      },
    ],
  });
});

test('rendering again replaces the generated Codex block instead of appending', () => {
  const p = paths();
  writeFileSync(p.codexConfig, base);
  writeMcpConfig([stdio], p);
  writeMcpConfig([stdio, remote], p);
  const text = readFileSync(p.codexConfig, 'utf8');
  assert.equal(text.split('BEGIN dev-setup').length, 2);
  assert.deepEqual(Object.keys(parse(text).mcp_servers), ['gh', 'docs']);
});

test('an entry for one Agent is not rendered for the other; no Claude entries write no Claude file', () => {
  const p = paths();
  writeFileSync(p.codexConfig, base);
  writeMcpConfig([{ ...remote, agents: ['codex'] }], p);
  assert.equal(existsSync(p.claudeMcp), false, 'managed-mcp.json takes exclusive control, so it needs a server');
  assert.deepEqual(Object.keys(parse(readFileSync(p.codexConfig, 'utf8')).mcp_servers), ['docs']);
  assert.deepEqual(secretNames({ kind: 'mcp-remote' }), []);
});

test('gateway mode omits mcp-gateway.json when no stdio MCP servers are declared', () => {
  const p = paths();
  writeFileSync(p.codexConfig, base);

  assert.equal(hasStdioMcp([remote]), false);
  assert.deepEqual(renderMcpGatewayConfig([remote]), { servers: [] });

  const r = writeMcpConfig([remote], p);

  assert.deepEqual(r.servers, ['docs']);
  assert.deepEqual(r.gatewayServers, []);
  assert.equal(existsSync(p.gatewayConfig), false, 'projects with zero stdio MCPs omit mcp-gateway.json');
});
