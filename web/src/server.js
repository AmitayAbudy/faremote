// HTTP (page + JSON API) and WebSocket (keys, text, screen) for the TV web remote.
// Run with `node src/server.js`.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, normalize, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { runTv as realRunTv, parseStatus, Tunnel } from './pi.js';
import { Hub } from './hub.js';

const ACTIONS = new Set(['restart', 'reboot', 'wake', 'sleep']);
const APP_RE = /^[A-Za-z0-9_.]+$/;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const MAX_BUFFERED = 2 * 1024 * 1024;   // drop video frames for a viewer this far behind

const DEFAULT_PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', d => {
      data += d;
      if (data.length > 10000) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

export function createServer({ hub, runTv = realRunTv, tunnel, publicDir = DEFAULT_PUBLIC }) {
  const tvResult = (res, r, extra = {}) =>
    r.ok ? send(res, 200, { ok: true, ...extra }) : send(res, 502, { ok: false, error: r.error });

  async function api(req, res, path) {
    if (req.method === 'GET' && path === '/api/status') {
      const r = await runTv(['status']);
      const base = { tunnel: Boolean(tunnel?.up), session: hub.mode };
      if (!r.ok) return send(res, 502, { ok: false, error: r.error, ...base });
      return send(res, 200, { ok: true, ...base, tv: parseStatus(r.out) });
    }
    if (req.method === 'GET' && path === '/api/apps') {
      const r = await runTv(['apps']);
      return tvResult(res, r, r.ok ? { apps: r.out.split('\n').map(s => s.trim()).filter(Boolean) } : {});
    }
    if (req.method === 'POST' && (path === '/api/action' || path === '/api/open')) {
      let body;
      try { body = await readJson(req); } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      const app = body.app;
      if (app !== undefined && (typeof app !== 'string' || !APP_RE.test(app))) {
        return send(res, 400, { ok: false, error: 'bad app name' });
      }
      if (path === '/api/open') {
        if (!app) return send(res, 400, { ok: false, error: 'app missing' });
        return tvResult(res, await runTv(['restart', app]));
      }
      if (!ACTIONS.has(body.action)) return send(res, 400, { ok: false, error: 'unknown action' });
      const r = await runTv(app ? [body.action, app] : [body.action]);
      return tvResult(res, r, r.ok ? { out: r.out.trim() } : {});
    }
    return send(res, 404, { ok: false, error: 'not found' });
  }

  async function staticFile(req, res, path) {
    const rel = normalize(decodeURIComponent(path === '/' ? '/index.html' : path)).replace(/^([/\\])+/, '');
    const file = join(publicDir, rel);
    if (!file.startsWith(publicDir.endsWith(sep) ? publicDir : publicDir + sep) || rel.startsWith('..')) {
      res.writeHead(404); return res.end('not found');
    }
    try {
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(data);
    } catch {
      res.writeHead(404); res.end('not found');
    }
  }

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    try {
      if (path.startsWith('/api/')) await api(req, res, path);
      else if (req.method === 'GET') await staticFile(req, res, path);
      else { res.writeHead(405); res.end(); }
    } catch (e) {
      if (!res.headersSent) send(res, 500, { ok: false, error: e.message });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', ws => {
    const viewer = {
      send(msg) {
        if (ws.readyState !== ws.OPEN) return;
        // A slow connection must not pile up video: drop non-key frames while far behind.
        if (Buffer.isBuffer(msg) && msg[0] === 2 && ws.bufferedAmount > MAX_BUFFERED) return;
        ws.send(msg);
      },
    };
    const reply = obj => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
    ws.on('message', async raw => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return reply({ type: 'error', error: 'bad message' }); }
      try {
        if (msg.type === 'key') {
          const r = await hub.press(String(msg.key));
          if (!r.ok) reply({ type: 'error', error: r.error });
        } else if (msg.type === 'text') {
          const r = await hub.type(String(msg.text ?? ''));
          if (!r.ok) reply({ type: 'error', error: r.error });
        } else if (msg.type === 'watch') {
          await hub.watch(viewer);
        } else if (msg.type === 'unwatch') {
          await hub.unwatch(viewer);
        } else {
          reply({ type: 'error', error: 'unknown message' });
        }
      } catch (e) {
        reply({ type: 'error', error: e.message });
      }
    });
    ws.on('close', () => { hub.unwatch(viewer); });
    ws.on('error', () => {});
    reply({ type: 'state', session: hub.mode });
  });
  hub.on('state', st => {
    const msg = JSON.stringify({ type: 'state', ...st });
    for (const c of wss.clients) if (c.readyState === c.OPEN) c.send(msg);
  });
  server.on('close', () => wss.close());
  return server;
}

/** Stop tunnels left behind by an earlier run that crashed (they hold our ports). */
function killStaleTunnels() {
  const pattern = `-L ${config.adbPort}:127.0.0.1:5037 -L ${config.scrcpyPort}:127.0.0.1:${config.scrcpyPort} root@${config.piHost}`;
  try { execFileSync('/usr/bin/pkill', ['-f', '--', pattern]); } catch { /* none running */ }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  killStaleTunnels();
  const tunnel = new Tunnel();
  tunnel.on('up', () => console.log(new Date().toISOString(), 'tunnel to the Pi is up'));
  tunnel.on('down', why => console.log(new Date().toISOString(), 'tunnel to the Pi is down:', why || '(no reason)'));
  tunnel.start();
  const hub = new Hub();
  const server = createServer({ hub, tunnel });
  server.listen(config.port, () => console.log(new Date().toISOString(), `TV remote on port ${config.port}`));
  const shutdown = () => { hub.stop(); tunnel.stop(); server.close(); setTimeout(() => process.exit(0), 300); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
