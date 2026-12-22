// stdio JSON-RPC client; runs inside the gateway container so CLI args can be passed.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const [name, url, ...args] = process.argv.slice(2);
const c = spawn(process.execPath, [`/var/lib/mcp-gateway/servers/${name}/node_modules/@playwright/mcp/cli.js`, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
const pend = new Map(); let id = 0;
createInterface({ input: c.stdout }).on('line', l => { const m = JSON.parse(l); pend.get(m.id)?.(m); });
const rpc = (method, params) => new Promise(res => { pend.set(++id, res); c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); setTimeout(() => res({ error: 'timeout' }), 20000).unref(); });
await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 's', version: '1' } });
c.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
for (const [t, a] of [['browser_navigate', { url }], ['browser_snapshot', {}]]) {
  const r = await rpc('tools/call', { name: t, arguments: a });
  console.log(name, args.join(' '), t, r.result?.isError ? 'ERROR' : 'ok', (r.result?.content?.map(x => x.text).join(' ') ?? JSON.stringify(r.error)).replace(/\s+/g, ' ').slice(0, 450));
}
c.kill(); process.exit(0);
