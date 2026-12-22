for (const v of ['1.62.1','1.63.0','1.64.1','1.66.1']) {
  const { chromium } = await import(`/opt/spike/pw-${v}/node_modules/playwright-core/index.mjs`);
  try { const b = await chromium.connectOverCDP('http://127.0.0.1:9222'); const c = await b.newContext(); const p = await c.newPage(); await p.goto('http://127.0.0.1:5173/'); console.log(v, 'cdp', await p.title()); await c.close(); await b.close(); }
  catch (e) { console.log(v, 'cdp FAIL', e.message.split('\n')[0]); }
}
