const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORT = process.env.PORT || 3400;
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---- Access token via gcloud (cached) ----
let cachedToken = null;
let tokenExpiry = 0;

function getAccessToken() {
  return new Promise((resolve, reject) => {
    if (cachedToken && Date.now() < tokenExpiry) return resolve(cachedToken);
    execFile('gcloud', ['auth', 'print-access-token'], (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(
          'Failed to get access token from gcloud. Run `gcloud auth login` first.\n' + (stderr || err.message)
        ));
      }
      cachedToken = stdout.trim();
      tokenExpiry = Date.now() + 45 * 60 * 1000; // tokens last 1h; refresh at 45min
      resolve(cachedToken);
    });
  });
}

// ---- Proxy handler ----
const MAX_PAYLOAD = 5 * 1024 * 1024; // 5 MB
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);

async function handleProxy(req, res) {
  // CSRF protection: a cross-origin page can only send "simple" requests
  // (e.g. text/plain) without a CORS preflight. Requiring a JSON content type
  // and rejecting foreign Origins means browsers won't let other websites
  // drive this proxy with the local user's credentials.
  const contentType = req.headers['content-type'] || '';
  if (!contentType.includes('application/json')) {
    res.writeHead(415, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
  }
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Cross-origin requests are not allowed' }));
  }

  let payload = '';
  let tooLarge = false;
  req.on('data', (c) => {
    payload += c;
    if (payload.length > MAX_PAYLOAD && !tooLarge) {
      tooLarge = true;
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Payload too large' }));
      req.destroy();
    }
  });
  req.on('end', async () => {
    if (tooLarge) return;
    let target;
    try {
      target = JSON.parse(payload);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
    }

    const { url, method = 'GET', body, project } = target;
    if (!url || !/^https:\/\/([a-z0-9]+(-[a-z0-9]+)*-)?discoveryengine\.googleapis\.com\//.test(url)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'URL must target discoveryengine.googleapis.com' }));
    }
    if (!ALLOWED_METHODS.has(method)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Method not allowed: ' + method }));
    }

    let token;
    try {
      token = await getAccessToken();
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }

    try {
      const upstream = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          // Required when authenticating with user credentials (gcloud ADC)
          ...(project ? { 'X-Goog-User-Project': project } : {}),
        },
        body: body !== undefined && body !== null ? JSON.stringify(body) : undefined,
      });

      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
        'Transfer-Encoding': 'chunked',
      });

      // Stream the body through (streamAssist responses arrive incrementally)
      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    } catch (e) {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Upstream request failed: ' + e.message }));
    }
  });
}

// ---- Static file serving ----
const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res) {
  let urlPath = req.url.split('?')[0];
  try {
    urlPath = decodeURIComponent(urlPath);
  } catch {
    res.writeHead(400);
    return res.end('Bad request');
  }
  const filePath = path.normalize(path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath));
  // path.sep suffix prevents prefix bypass via sibling dirs (e.g. public-x/)
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

http
  .createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/proxy') return handleProxy(req, res);
    serveStatic(req, res);
  })
  // Bind to loopback only: this proxy wields the local user's gcloud
  // credentials and must not be reachable from the network.
  .listen(PORT, '127.0.0.1', () => {
    console.log(`GE API Explorer running at http://localhost:${PORT}`);
    console.log('Auth: uses `gcloud auth print-access-token` — make sure you are logged in.');
  });
