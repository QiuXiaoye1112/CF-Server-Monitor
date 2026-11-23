import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createStandaloneEnv, getMimeType, installRuntimeShims, resolveDistFile } from './standalone/runtime.js';

function loadDotEnv(envPath = path.resolve(process.cwd(), '.env')) {
  try {
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex <= 0) continue;
      const key = trimmed.slice(0, eqIndex).trim();
      if (!key || Object.prototype.hasOwnProperty.call(process.env, key)) continue;
      let value = trimmed.slice(eqIndex + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    }
  } catch (err) {
    console.warn('[standalone] Failed to load .env:', err?.message || err);
  }
}

function resolveApiSecret(dataDir) {
  const configured = String(process.env.API_SECRET || '').trim();
  if (configured) return configured;

  const secretFile = path.join(dataDir, '.api_secret');
  try {
    if (fs.existsSync(secretFile)) {
      const saved = fs.readFileSync(secretFile, 'utf8').trim();
      if (saved) return saved;
    }
  } catch (_) {}

  const generated = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(secretFile, `${generated}\n`, { mode: 0o600 });
    console.log(`[standalone] Generated API_SECRET and saved to ${secretFile}`);
  } catch (err) {
    console.warn('[standalone] Could not persist generated API_SECRET:', err?.message || err);
  }
  console.log(`[standalone] API_SECRET=${generated}`);
  return generated;
}

function readNodeRequestBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      resolve(chunks.length > 0 ? Buffer.concat(chunks) : undefined);
    });
    req.on('error', reject);
  });
}

function buildWebHeaders(nodeHeaders, remoteAddress) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders || {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, String(value));
    }
  }
  if (remoteAddress && !headers.has('x-real-ip')) {
    headers.set('x-real-ip', remoteAddress);
  }
  return headers;
}

function buildRequestUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1').split(',')[0].trim();
  return `${proto}://${host}${req.url || '/'}`;
}

async function sendWebResponse(nodeRes, webResponse) {
  const headers = {};
  const setCookies = typeof webResponse.headers.getSetCookie === 'function'
    ? webResponse.headers.getSetCookie()
    : [];
  for (const [key, value] of webResponse.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    headers[key] = value;
  }
  if (setCookies.length > 0) {
    headers['set-cookie'] = setCookies;
  }

  nodeRes.writeHead(webResponse.status, headers);
  if (!webResponse.body || nodeRes.req.method === 'HEAD') {
    nodeRes.end();
    return;
  }
  const arrayBuffer = await webResponse.arrayBuffer();
  nodeRes.end(Buffer.from(arrayBuffer));
}

function shouldServeStaticDistFile(pathname) {
  if (!pathname || pathname === '/' || pathname === '/dashboard.html' || pathname === '/index.html') {
    return false;
  }
  if (pathname.startsWith('/api/') || pathname.startsWith('/admin')) {
    return false;
  }
  return true;
}

function getStaticCacheControl(pathname) {
  if (/^\/(?:assets|static)\/[^/]+-[A-Za-z0-9_-]{6,}\.(?:js|css|woff2?|png|svg|webp|avif)$/i.test(pathname)) {
    return 'public, max-age=31536000, immutable';
  }
  return 'public, max-age=300';
}

export async function startStandaloneServer(options = {}) {
  loadDotEnv();
  installRuntimeShims();

  const port = Number(options.port ?? process.env.PORT ?? 3000);
  const host = String(options.host ?? process.env.HOST ?? '0.0.0.0');
  const dbPath = String(options.dbPath ?? process.env.DB_PATH ?? path.resolve(process.cwd(), 'data/monitor.db'));
  const distDir = path.resolve(options.distDir ?? process.env.DIST_DIR ?? path.resolve(process.cwd(), 'dist'));
  const dataDir = path.dirname(path.resolve(dbPath));
  const apiSecret = options.apiSecret !== undefined
    ? String(options.apiSecret)
    : resolveApiSecret(dataDir);
  const apiUserName = String(options.apiUserName ?? process.env.API_USER_NAME ?? 'admin');

  const { env, close: closeEnv } = await createStandaloneEnv({
    dbPath,
    distDir,
    apiSecret,
    apiUserName,
    corsAllowedOrigins: String(options.corsAllowedOrigins ?? process.env.CORS_ALLOWED_ORIGINS ?? ''),
    apiBase: String(options.apiBase ?? process.env.API_BASE ?? ''),
    turnstileSecretKey: String(options.turnstileSecretKey ?? process.env.TURNSTILE_SECRET_KEY ?? ''),
    debug: String(options.debug ?? process.env.DEBUG ?? '')
  });

  const { default: worker } = await import('./index.js');
  const { initDatabase } = await import('./database/schema.js');
  await initDatabase(env.DB);

  const ctx = {
    waitUntil(promise) {
      Promise.resolve(promise).catch(err => {
        console.warn('[standalone] waitUntil error:', err?.message || err);
      });
    },
    passThroughOnException() {}
  };

  const wss = new WebSocketServer({ noServer: true });

  const server = http.createServer(async (req, res) => {
    try {
      const requestUrl = buildRequestUrl(req);
      const parsedUrl = new URL(requestUrl);

      if ((req.method === 'GET' || req.method === 'HEAD') && shouldServeStaticDistFile(parsedUrl.pathname)) {
        const staticFile = resolveDistFile(distDir, parsedUrl.pathname);
        if (staticFile) {
          const content = await fs.promises.readFile(staticFile);
          res.writeHead(200, {
            'Content-Type': getMimeType(staticFile),
            'Cache-Control': getStaticCacheControl(parsedUrl.pathname),
            'X-Content-Type-Options': 'nosniff'
          });
          if (req.method === 'HEAD') {
            res.end();
          } else {
            res.end(content);
          }
          return;
        }
      }

      const body = await readNodeRequestBody(req);
      const webReq = new Request(requestUrl, {
        method: req.method,
        headers: buildWebHeaders(req.headers, req.socket?.remoteAddress),
        body
      });
      const webRes = await worker.fetch(webReq, env, ctx);
      await sendWebResponse(res, webRes);
    } catch (err) {
      console.error('[standalone] HTTP handler error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=UTF-8' });
      }
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    }
  });

  server.on('upgrade', async (req, socket, head) => {
    try {
      const requestUrl = buildRequestUrl(req);
      const webReq = new Request(requestUrl, {
        method: req.method || 'GET',
        headers: buildWebHeaders(req.headers, req.socket?.remoteAddress)
      });
      const webRes = await worker.fetch(webReq, env, ctx);
      if (webRes.status === 101 && webRes.webSocket) {
        wss.handleUpgrade(req, socket, head, realWs => {
          webRes.webSocket._attachRealWebSocket(realWs);
        });
        return;
      }

      const text = await webRes.text().catch(() => '');
      const statusText = webRes.statusText || http.STATUS_CODES[webRes.status] || 'Error';
      const headerLines = [`HTTP/1.1 ${webRes.status} ${statusText}`];
      for (const [key, value] of webRes.headers.entries()) {
        headerLines.push(`${key}: ${value}`);
      }
      headerLines.push(`Content-Length: ${Buffer.byteLength(text)}`, 'Connection: close', '', text);
      socket.write(headerLines.join('\r\n'));
      socket.destroy();
    } catch (err) {
      console.error('[standalone] WebSocket upgrade error:', err);
      try {
        socket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
      } catch (_) {}
      socket.destroy();
    }
  });

  let lastHourlyRunKey = '';
  let cronRunning = false;
  const runCronTick = async () => {
    if (cronRunning) return;
    cronRunning = true;
    try {
      const now = new Date();
      await worker.scheduled({ cron: '*/1 * * * *', scheduledTime: now.getTime() }, env, ctx);
      const hourKey = `${now.getUTCFullYear()}-${now.getUTCMonth()}-${now.getUTCDate()}-${now.getUTCHours()}`;
      if (now.getUTCMinutes() === 0 && lastHourlyRunKey !== hourKey) {
        lastHourlyRunKey = hourKey;
        await worker.scheduled({ cron: '0 * * * *', scheduledTime: now.getTime() }, env, ctx);
      }
    } catch (err) {
      console.warn('[standalone] scheduled job error:', err?.message || err);
    } finally {
      cronRunning = false;
    }
  };

  const cronTimer = options.disableCron
    ? null
    : setInterval(runCronTick, Number(options.cronIntervalMs || 60_000));
  if (cronTimer && typeof cronTimer.unref === 'function') {
    cronTimer.unref();
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const actualHost = typeof address === 'object' && address ? address.address : host;

  return {
    server,
    wss,
    env,
    host: actualHost,
    port: actualPort,
    async close() {
      if (cronTimer) clearInterval(cronTimer);
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch (_) {}
      }
      await new Promise(resolve => wss.close(() => resolve()));
      await new Promise(resolve => server.close(() => resolve()));
      closeEnv();
    }
  };
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntryPoint) {
  const instance = await startStandaloneServer();
  console.log(`[standalone] Server Monitor listening on http://${instance.host}:${instance.port}`);
  console.log(`[standalone] Admin panel: http://127.0.0.1:${instance.port}/admin`);

  const shutdown = async signal => {
    console.log(`[standalone] Received ${signal}, shutting down...`);
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
