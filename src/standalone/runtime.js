import fs from 'node:fs';
import path from 'node:path';
import { SqliteD1Database, SqliteDoStorage } from './sqliteDb.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.mjs': 'application/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=UTF-8'
};

export function getMimeType(filePath) {
  const ext = path.extname(String(filePath || '').split('?')[0]).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

export function installRuntimeShims() {
  if (!globalThis.Response.__cfsmStandalone) {
    const NativeResponse = globalThis.Response;
    class StandaloneResponse extends NativeResponse {
      constructor(body, init) {
        if (init && init.status === 101) {
          super(null, { status: 200, headers: init.headers });
          Object.defineProperty(this, 'status', { value: 101 });
          Object.defineProperty(this, 'webSocket', { value: init.webSocket });
          return;
        }
        super(body, init);
      }
    }
    StandaloneResponse.__cfsmStandalone = true;
    globalThis.Response = StandaloneResponse;
  }

  if (typeof globalThis.WebSocketRequestResponsePair !== 'function') {
    globalThis.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
      constructor(request, response) {
        this.request = request;
        this.response = response;
      }
    };
  }

  if (typeof globalThis.WebSocketPair !== 'function') {
    globalThis.WebSocketPair = class WebSocketPair {
      constructor() {
        const listeners = { message: new Set(), close: new Set(), error: new Set() };
        const pendingOutbound = [];
        let attachment = null;
        let realWs = null;
        let closed = false;
        let onHibernatedMessage = null;
        let onHibernatedClose = null;
        let autoResponsePair = null;

        const dispatch = (type, event) => {
          for (const handler of listeners[type]) {
            try {
              handler(event);
            } catch (err) {
              console.warn(`[standalone-ws] ${type} listener error:`, err?.message || err);
            }
          }
        };

        const serverSocket = {
          readyState: 1,
          accept() {},
          serializeAttachment(value) {
            attachment = value === undefined ? null : JSON.parse(JSON.stringify(value));
          },
          deserializeAttachment() {
            return attachment;
          },
          addEventListener(type, fn) {
            if (listeners[type] && typeof fn === 'function') {
              listeners[type].add(fn);
            }
          },
          removeEventListener(type, fn) {
            if (listeners[type]) {
              listeners[type].delete(fn);
            }
          },
          send(data) {
            if (closed) throw new Error('WebSocket is closed');
            if (realWs && realWs.readyState === 1) {
              realWs.send(data);
              return;
            }
            if (!realWs) {
              pendingOutbound.push(data);
            }
          },
          close(code, reason) {
            if (closed) return;
            closed = true;
            serverSocket.readyState = 3;
            if (realWs && realWs.readyState < 2) {
              try {
                if (typeof code === 'number' && Number.isInteger(code)) {
                  const safeReason = reason !== undefined ? String(reason).slice(0, 120) : undefined;
                  realWs.close(code, safeReason);
                } else {
                  realWs.close();
                }
              } catch (_) {
                try {
                  realWs.terminate();
                } catch (_) {}
              }
            }
          },
          _markHibernated({ onMessage, onClose, getAutoResponse }) {
            onHibernatedMessage = onMessage;
            onHibernatedClose = onClose;
            autoResponsePair = getAutoResponse;
          }
        };

        const clientSocket = {
          _server: serverSocket,
          _attachRealWebSocket(ws) {
            realWs = ws;
            if (closed) {
              try {
                ws.close();
              } catch (_) {}
              return;
            }
            while (pendingOutbound.length > 0 && ws.readyState === 1) {
              ws.send(pendingOutbound.shift());
            }
            ws.on('message', (rawData, isBinary) => {
              const payload = isBinary
                ? new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength)
                : rawData.toString('utf8');
              const pair = typeof autoResponsePair === 'function' ? autoResponsePair() : autoResponsePair;
              if (!isBinary && pair && payload === pair.request) {
                if (ws.readyState === 1) {
                  ws.send(pair.response);
                }
                return;
              }
              if (onHibernatedMessage) {
                Promise.resolve(onHibernatedMessage(serverSocket, payload)).catch(err => {
                  console.warn('[standalone-ws] hibernated message error:', err?.message || err);
                });
              } else {
                dispatch('message', { data: payload });
              }
            });
            ws.on('close', (code, reasonBuffer) => {
              closed = true;
              serverSocket.readyState = 3;
              const reason = Buffer.isBuffer(reasonBuffer) ? reasonBuffer.toString('utf8') : String(reasonBuffer || '');
              if (onHibernatedClose) {
                Promise.resolve(onHibernatedClose(serverSocket, code, reason, true)).catch(err => {
                  console.warn('[standalone-ws] hibernated close error:', err?.message || err);
                });
              } else {
                dispatch('close', { code, reason, wasClean: true });
              }
            });
            ws.on('error', err => {
              dispatch('error', { error: err, message: err?.message || 'WebSocket error' });
            });
          }
        };

        this[0] = clientSocket;
        this[1] = serverSocket;
      }
    };
  }

  if (typeof globalThis.caches === 'undefined') {
    const cacheMap = new Map();
    globalThis.caches = {
      default: {
        async match(request) {
          const key = typeof request === 'string' ? request : request.url;
          const entry = cacheMap.get(key);
          if (!entry) return undefined;
          if (entry.expiresAt && Date.now() > entry.expiresAt) {
            cacheMap.delete(key);
            return undefined;
          }
          return entry.response.clone();
        },
        async put(request, response) {
          const key = typeof request === 'string' ? request : request.url;
          const cacheControl = response.headers.get('Cache-Control') || '';
          const match = cacheControl.match(/max-age=(\d+)/i);
          const ttlMs = match ? Number(match[1]) * 1000 : 300_000;
          cacheMap.set(key, {
            response: response.clone(),
            expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0
          });
        },
        async delete(request) {
          const key = typeof request === 'string' ? request : request.url;
          return cacheMap.delete(key);
        }
      }
    };
  }
}

export function resolveDistFile(distDir, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(pathname || '/'));
  } catch (_) {
    return null;
  }
  const normalized = path.posix.normalize(decoded);
  if (normalized.includes('\0') || normalized.startsWith('..')) return null;
  const relativePath = normalized.replace(/^\/+/, '');
  if (!relativePath) return null;
  const resolvedRoot = path.resolve(distDir);
  const fullPath = path.resolve(resolvedRoot, relativePath);
  if (fullPath !== resolvedRoot && !fullPath.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return null;
    return fullPath;
  } catch (_) {
    return null;
  }
}

export async function createStandaloneEnv({
  dbPath = './data/monitor.db',
  distDir = path.resolve(process.cwd(), 'dist'),
  apiSecret = '',
  apiUserName = 'admin',
  corsAllowedOrigins = '',
  apiBase = '',
  turnstileSecretKey = '',
  debug = ''
} = {}) {
  installRuntimeShims();

  const { MetricsBroadcaster } = await import('../durable/MetricsBroadcaster.js');
  const db = new SqliteD1Database(dbPath);

  const hibernatedWebSockets = new Set();
  let autoResponsePair = null;
  let broadcaster = null;

  const storage = new SqliteDoStorage(db, async () => {
    if (broadcaster && typeof broadcaster.alarm === 'function') {
      await broadcaster.alarm();
    }
  });

  const doState = {
    storage,
    waitUntil(promise) {
      Promise.resolve(promise).catch(err => {
        console.warn('[standalone-do] background task failed:', err?.message || err);
      });
    },
    setWebSocketAutoResponse(pair) {
      autoResponsePair = pair;
    },
    acceptWebSocket(ws) {
      hibernatedWebSockets.add(ws);
      if (typeof ws._markHibernated === 'function') {
        ws._markHibernated({
          getAutoResponse: () => autoResponsePair,
          onMessage: (socket, payload) => {
            if (broadcaster && typeof broadcaster.webSocketMessage === 'function') {
              return broadcaster.webSocketMessage(socket, payload);
            }
          },
          onClose: (socket, code, reason, wasClean) => {
            hibernatedWebSockets.delete(socket);
            if (broadcaster && typeof broadcaster.webSocketClose === 'function') {
              return broadcaster.webSocketClose(socket, code, reason, wasClean);
            }
          }
        });
      }
    },
    getWebSockets() {
      for (const ws of hibernatedWebSockets) {
        if (ws.readyState >= 2) hibernatedWebSockets.delete(ws);
      }
      return Array.from(hibernatedWebSockets);
    }
  };

  const env = {
    DB: db,
    API_SECRET: apiSecret,
    API_USER_NAME: apiUserName,
    CORS_ALLOWED_ORIGINS: corsAllowedOrigins,
    API_BASE: apiBase,
    TURNSTILE_SECRET_KEY: turnstileSecretKey,
    DEBUG: debug,
    ASSETS: {
      async fetch(request) {
        const url = new URL(typeof request === 'string' ? request : request.url);
        const filePath = resolveDistFile(distDir, url.pathname);
        if (!filePath) {
          return new Response('Not Found', { status: 404 });
        }
        const content = await fs.promises.readFile(filePath);
        return new Response(content, {
          status: 200,
          headers: {
            'Content-Type': getMimeType(filePath)
          }
        });
      }
    }
  };

  broadcaster = new MetricsBroadcaster(doState, env);
  env.METRICS_BROADCASTER = {
    idFromName() {
      return 'global';
    },
    get() {
      return {
        fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init);
          return broadcaster.fetch(req);
        }
      };
    }
  };

  return {
    env,
    db,
    broadcaster,
    close() {
      storage.clearAlarm();
      for (const ws of hibernatedWebSockets) {
        try {
          ws.close(1001, 'Server shutting down');
        } catch (_) {}
      }
      hibernatedWebSockets.clear();
      db.close();
    }
  };
}
