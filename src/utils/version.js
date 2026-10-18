import { CURRENT_VERSION } from './config.js';
const AGENT_RELEASE_URL = 'https://api.github.com/repos/QiuXiaoye1112/cfsm-agent/releases/latest';
const REMOTE_VERSION_TTL = 10 * 60 * 1000;
const REMOTE_VERSION_FAILURE_TTL = 30 * 1000;
const REMOTE_VERSION_FETCH_TIMEOUT_MS = 2000;

let cachedRemoteVersion = { workers: CURRENT_VERSION, agent: '' };
let cachedRemoteVersionAt = 0;
let cachedRemoteVersionFailureAt = 0;
let remoteVersionPromise = null;

export async function getRemoteVersion() {
  const now = Date.now();
  if (cachedRemoteVersion && now - cachedRemoteVersionAt < REMOTE_VERSION_TTL) {
    return cachedRemoteVersion;
  }
  if (cachedRemoteVersionFailureAt && now - cachedRemoteVersionFailureAt < REMOTE_VERSION_FAILURE_TTL) {
    return cachedRemoteVersion;
  }
  if (remoteVersionPromise) {
    return remoteVersionPromise;
  }

  remoteVersionPromise = fetchRemoteVersion(now).finally(() => {
    remoteVersionPromise = null;
  });

  return remoteVersionPromise;
}

async function fetchRemoteVersion(now) {
  try {
    const response = await fetchWithTimeout(AGENT_RELEASE_URL, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CF-Server-Monitor' }
    });
    if (!response.ok) throw new Error('Agent release request failed');
    const release = await response.json();
    const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : '';
    if (!tag) throw new Error('Agent release version is missing');

    cachedRemoteVersion = { workers: CURRENT_VERSION, agent: tag };
    cachedRemoteVersionAt = now;
    cachedRemoteVersionFailureAt = 0;
    return cachedRemoteVersion;
  } catch (_) {
    cachedRemoteVersionFailureAt = Date.now();
    return cachedRemoteVersion;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REMOTE_VERSION_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}
