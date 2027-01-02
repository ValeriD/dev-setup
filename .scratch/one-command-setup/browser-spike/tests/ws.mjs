const dir = process.argv[2] || '1.63.0';
const ws = process.argv[3] || 'ws://127.0.0.1:3333/';
const { chromium } = await import(`/opt/spike/pw-${dir}/node_modules/playwright-core/index.mjs`);
let b;
try { b = await chromium.connect(ws, { timeout: 15000 }); } catch (e) { console.log(`client ${dir}: CONNECT FAIL: ${e.message.split('\n').slice(0,6).join(' | ')}`); process.exit(1); }
const p = await b.newPage();
for (const u of ['http://127.0.0.1:5173/', 'http://localhost:5173/', 'https://example.com/', 'http://1.1.1.1/']) {
  try { await p.goto(u, { timeout: 8000 }); console.log(`client ${dir} ${u} -> ${await p.title()}`); }
  catch (e) { console.log(`client ${dir} ${u} -> FAIL ${e.message.split('\n')[0]}`); }
}
console.log('browser', b.version()); await b.close();
