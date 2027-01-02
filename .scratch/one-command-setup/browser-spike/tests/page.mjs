import http from 'node:http';
http.createServer((q, r) => { r.writeHead(200, {'content-type':'text/html'}); r.end('<title>SPIKE-DEV-LOCALHOST</title><h1>hello from dev loopback</h1>'); })
  .listen(5173, '127.0.0.1', () => console.log('page on 127.0.0.1:5173'));
