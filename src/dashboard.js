// Web portal: dashboard page, JSON API, live update stream, login, and a public /health check.
// Runs locally (127.0.0.1) or on a host such as Railway (listens on $PORT, login required).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COOKIE = 'fb_session';
const hash = (s) => crypto.createHash('sha256').update(`flashbot:${s}`).digest('hex');
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function loginPage(msg = '') {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>FlashBot · sign in</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1117;color:#e6edf3;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
form{background:#161b22;border:1px solid #2a313c;border-radius:12px;padding:28px;width:min(340px,90vw)}
h1{font-size:18px;margin:0 0 4px}p{color:#8b949e;margin:0 0 18px;font-size:13px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #2a313c;background:#0d1117;color:#e6edf3;font-size:15px}
button{margin-top:12px;width:100%;padding:10px;border-radius:8px;border:0;background:#238636;color:#fff;font-weight:600;font-size:15px}
.err{color:#f85149;font-size:13px;margin-top:10px}</style></head><body>
<form method="POST" action="/login"><h1>⚡ FlashBot portal</h1><p>Enter your access token.</p>
<input name="token" type="password" autocomplete="current-password" autofocus required>
<button type="submit">Sign in</button>${msg ? `<div class="err">${msg}</div>` : ''}</form></body></html>`;
}

function startDashboard({ cfg, store, onPause, onSweep, extra }) {
  const adminToken = process.env.DASHBOARD_TOKEN || '';
  const viewToken = process.env.INVESTOR_TOKEN || ''; // optional read-only login
  const onHost = !!process.env.PORT; // Railway and similar hosts set PORT
  const host = onHost ? '0.0.0.0' : cfg.dashboard.host;
  const port = onHost ? Number(process.env.PORT) : cfg.dashboard.port;
  const isPublic = host !== '127.0.0.1' && host !== 'localhost';
  const authOn = !!adminToken || isPublic;
  const misconfigured = isPublic && adminToken.length < 12;
  if (misconfigured) store.log('PORTAL LOCKED: set DASHBOARD_TOKEN (12+ characters) to use the portal on a public address.');
  const page = path.join(__dirname, '..', 'public', 'index.html');

  const sessions = { admin: adminToken ? hash(adminToken) : null, viewer: viewToken ? hash(viewToken) : null };
  const roleOf = (req) => {
    if (!authOn) return 'admin';
    const m = /(?:^|;\s*)fb_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
    if (!m) return null;
    if (sessions.admin && safeEq(m[1], sessions.admin)) return 'admin';
    if (sessions.viewer && safeEq(m[1], sessions.viewer)) return 'viewer';
    return null;
  };
  const setCookie = (res, token) => res.setHeader('Set-Cookie',
    `${COOKIE}=${hash(token)}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Strict${onHost ? '; Secure' : ''}`);

  const snapshot = (role) => {
    const s = store.state;
    return {
      ...s,
      status: { ...s.status, uptimeSec: Math.round((Date.now() - s.status.startedAt) / 1000) },
      trades: s.trades.slice(0, 100),
      profitSeries: s.profitSeries.slice(-500),
      daily: store.daily(14),
      viewer: { role },
      ...(extra ? extra() : {}),
    };
  };

  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    // Public health check for the host (no data exposed)
    if (url.pathname === '/health') {
      const age = Math.round((Date.now() - (store.state.status.lastScanAt || store.state.status.startedAt)) / 1000);
      return json(res, 200, { ok: true, lastScanAgeSec: age });
    }

    if (misconfigured) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      return res.end('Portal locked: set the DASHBOARD_TOKEN variable (12+ characters), then redeploy.');
    }

    // Login / logout
    if (url.pathname === '/login' && req.method === 'POST') {
      let body = '';
      req.on('data', (d) => { body += d; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        const t = new URLSearchParams(body).get('token') || '';
        const ok = (adminToken && t === adminToken) || (viewToken && t === viewToken);
        if (!ok) {
          setTimeout(() => { res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(loginPage('Wrong token.')); }, 800);
          return;
        }
        setCookie(res, t);
        res.writeHead(303, { Location: '/' });
        res.end();
      });
      return;
    }
    if (url.pathname === '/logout') {
      res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`);
      res.writeHead(303, { Location: '/login' });
      return res.end();
    }
    // Old-style ?token= links still work once, then switch to a cookie
    const qt = url.searchParams.get('token');
    if (qt && ((adminToken && qt === adminToken) || (viewToken && qt === viewToken))) {
      setCookie(res, qt);
      res.writeHead(303, { Location: url.pathname });
      return res.end();
    }

    const role = roleOf(req);
    if (!role) {
      if (url.pathname.startsWith('/api/')) return json(res, 401, { error: 'sign in required' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(loginPage());
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(page).pipe(res);
    }
    if (url.pathname === '/api/state') return json(res, 200, snapshot(role));
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const send = () => res.write(`data: ${JSON.stringify(snapshot(role))}\n\n`);
      send();
      const t = setInterval(send, 1000);
      req.on('close', () => clearInterval(t));
      return;
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      if (role !== 'admin') return json(res, 403, { ok: false, error: 'Read-only access' });
      if (url.pathname === '/api/pause' || url.pathname === '/api/resume') {
        if (!onPause) return json(res, 503, { ok: false, error: 'Bot still starting' });
        onPause(url.pathname === '/api/pause');
        return json(res, 200, { paused: store.state.status.paused });
      }
      if (url.pathname === '/api/sweep') {
        Promise.resolve(onSweep ? onSweep() : { ok: false, error: 'Bot still starting' })
          .then((r) => json(res, 200, r))
          .catch((e) => json(res, 500, { ok: false, error: e.message }));
        return;
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(port, host, () => {
    const where = onHost ? `port ${port} (open your Railway domain)` : `http://${host === '0.0.0.0' ? 'YOUR-COMPUTER-IP' : host}:${port}`;
    store.log(`Portal: ${where}${authOn ? ' · sign-in required' : ''}`);
  });
  return server;
}

module.exports = { startDashboard };
