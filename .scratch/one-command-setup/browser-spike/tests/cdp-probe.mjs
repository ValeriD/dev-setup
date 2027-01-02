import http from 'node:http'; import dns from 'node:dns/promises';
const [host, port, hostHeader] = process.argv.slice(2);
const addr = (await dns.lookup(host)).address;
const h = hostHeader === 'ip' ? undefined : hostHeader;
http.get({ host: host === 'ip-of-dev' ? addr : hostHeader === 'ip' ? addr : host, port, path: '/json/version', headers: h ? { host: h } : {} }, r => { let b=''; r.on('data', d => b+=d); r.on('end', () => console.log(host, port, hostHeader||'', r.statusCode, b.replace(/\s+/g,' ').slice(0,250))); }).on('error', e => console.log(host, port, hostHeader||'', e.message));
