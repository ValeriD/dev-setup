// Stdio-to-HTTP/SSE JSON-RPC 2.0 MCP bridge (ADR-0007).
// Zero external dependencies; uses Node 24 stdlib only.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const SSE_KEEPALIVE_MS = 25_000;

const SAFE_BASELINE_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'NODE_ENV',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
];

function buildChildEnv(declaredNames, baseEnv) {
  const out = {};
  for (const k of SAFE_BASELINE_ENV_KEYS) {
    if (baseEnv[k] !== undefined) out[k] = baseEnv[k];
  }
  for (const k of declaredNames) {
    if (baseEnv[k] !== undefined) out[k] = baseEnv[k];
  }
  return out;
}

class StdioMcpProcess {
  constructor(spec, { baseEnv = process.env, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    this.spec = spec;
    this.baseEnv = baseEnv;
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map(); // internalId -> { clientId, resolve, reject, timer }
    this.sseClients = new Set(); // http.ServerResponse
    this.closed = false;
  }

  ensureStarted() {
    if (this.closed) throw new Error(`MCP server "${this.spec.name}" is shut down`);
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }

    const child = spawn(process.execPath, [this.spec.binPath, ...(this.spec.args ?? [])], {
      env: buildChildEnv(this.spec.env ?? [], this.baseEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => this.#handleStdoutLine(line));

    child.stderr.on('data', (chunk) => {
      process.stderr.write(`[mcp-gateway:${this.spec.name}] ${chunk}`);
    });

    const onTerminate = (reason) => {
      if (this.child === child) this.child = null;
      rl.close();
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
    };

    child.on('error', (err) => onTerminate(`process error: ${err.message}`));
    child.on('exit', (code, signal) => {
      onTerminate(`process exited (code=${code}, signal=${signal})`);
    });

    return child;
  }

  #handleStdoutLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg && typeof msg === 'object' && msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve({ ...msg, id: entry.clientId });
      return;
    }

    // Server-initiated notification or unsolicited message -> broadcast to SSE subscribers.
    const payload = `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
    for (const res of this.sseClients) {
      if (!res.writableEnded) {
        res.write(payload);
      }
    }
  }

  sendNotification(msg) {
    const child = this.ensureStarted();
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  sendRequest(msg) {
    const child = this.ensureStarted();
    const internalId = this.nextId++;
    const clientId = msg.id;
    const forwarded = { ...msg, id: internalId };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(internalId);
        const err = new Error(`MCP server "${this.spec.name}" timed out after ${this.requestTimeoutMs}ms`);
        err.code = 'TIMEOUT';
        reject(err);
      }, this.requestTimeoutMs);

      this.pending.set(internalId, { clientId, resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify(forwarded)}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(internalId);
        reject(err);
      }
    });
  }

  addSseClient(res) {
    this.ensureStarted();
    this.sseClients.add(res);
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, SSE_KEEPALIVE_MS);
    keepalive.unref();
    res.on('close', () => {
      clearInterval(keepalive);
      this.sseClients.delete(res);
    });
  }

  close() {
    this.closed = true;
    for (const res of this.sseClients) {
      if (!res.writableEnded) res.end();
    }
    this.sseClients.clear();
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('gateway shutting down'));
      this.pending.delete(id);
    }
    if (this.child && this.child.exitCode === null) {
      this.child.kill('SIGTERM');
    }
    this.child = null;
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        req.resume();
        const err = new Error('request body too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!tooLarge) reject(err);
    });
  });
}

function prefersSseOnly(acceptHeader) {
  if (!acceptHeader) return false;
  const lower = acceptHeader.toLowerCase();
  return lower.includes('text/event-stream') && !lower.includes('application/json') && !lower.includes('*/*');
}

function writeJson(res, statusCode, body) {
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function createGatewayServer(
  servers,
  { baseEnv = process.env, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = {},
) {
  const procs = new Map();
  for (const spec of servers) {
    procs.set(spec.name, new StdioMcpProcess(spec, { baseEnv, requestTimeoutMs }));
  }

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        writeJson(res, 405, { error: 'method not allowed' });
        return;
      }
      writeJson(res, 200, { status: 'ok', servers: [...procs.keys()] });
      return;
    }

    const match = url.pathname.match(/^\/mcp\/([a-z0-9][a-z0-9_-]*)$/);
    if (!match) {
      writeJson(res, 404, { error: 'not found' });
      return;
    }

    const name = match[1];
    const proc = procs.get(name);
    if (!proc) {
      writeJson(res, 404, { error: `unknown MCP server "${name}"` });
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      proc.addSseClient(res);
      return;
    }

    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'method not allowed' });
      return;
    }

    let rawBody;
    try {
      rawBody = await readBody(req, maxBodyBytes);
    } catch (err) {
      if (!res.headersSent) {
        writeJson(res, err.statusCode === 413 ? 413 : 400, { error: err.message });
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(rawBody);
    } catch {
      writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    if (typeof msg !== 'object' || msg === null || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } });
      return;
    }

    // Notification (no id): forward and return 202 Accepted immediately.
    if (msg.id === undefined) {
      try {
        proc.sendNotification(msg);
        res.writeHead(202);
        res.end();
      } catch (err) {
        writeJson(res, 502, { jsonrpc: '2.0', id: null, error: { code: -32000, message: err.message } });
      }
      return;
    }

    // Request (has id): forward and wait for matching response.
    try {
      const response = await proc.sendRequest(msg);
      if (prefersSseOnly(req.headers.accept)) {
        const sse = `event: message\ndata: ${JSON.stringify(response)}\n\n`;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          'content-length': Buffer.byteLength(sse),
        });
        res.end(sse);
      } else {
        writeJson(res, 200, response);
      }
    } catch (err) {
      const status = err.code === 'TIMEOUT' ? 504 : 502;
      writeJson(res, status, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: err.message },
      });
    }
  });

  return {
    listen(port = 8090, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject);
          resolve();
        });
      });
    },
    address() {
      return httpServer.address();
    },
    close() {
      for (const proc of procs.values()) proc.close();
      return new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}
