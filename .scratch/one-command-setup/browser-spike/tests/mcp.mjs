// Tiny JSON-RPC client against the real gateway's HTTP bridge.
const name = process.argv[2], url = process.argv[3] || 'http://127.0.0.1:5173/';
const base = `http://mcp-gateway:8090/mcp/${name}`;
let id = 0;
async function rpc(method, params, notify) {
  const r = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id: ++id }), method, params }) });
  return notify ? null : r.json();
}
const i = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'spike', version: '1' } });
console.log(name, 'init', JSON.stringify(i.result?.serverInfo ?? i.error));
await rpc('notifications/initialized', {}, true);
for (const [tool, args] of [['browser_navigate', { url }], ['browser_snapshot', {}]]) {
  const r = await rpc('tools/call', { name: tool, arguments: args });
  console.log(name, tool, r.result?.isError ? 'ERROR' : 'ok', (r.result?.content?.map(c => c.text).join(' ') ?? JSON.stringify(r.error)).replace(/\s+/g, ' ').slice(0, 450));
}
