import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import {
  clearDashboardLatencyHistoryCache,
  getDashboardLatencyHistory,
  getMetricsHistory,
  initDatabase,
  saveMetricsHistory
} from '../src/database/schema.js';
import { getHistoryMetrics } from '../src/handlers/update.js';
import { startStandaloneServer } from '../src/server.js';
import { SqliteD1Database } from '../src/standalone/sqliteDb.js';
import { clearAllCaches } from '../src/utils/cache.js';

function waitForSocketMessage(ws, predicate, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = raw => {
      const parsed = JSON.parse(raw.toString('utf8'));
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed);
      }
    };
    const onError = err => {
      cleanup();
      reject(err);
    };
    const onUnexpected = (_req, res) => {
      cleanup();
      reject(new Error(`Unexpected HTTP ${res.statusCode} during WebSocket upgrade`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
      ws.off('unexpected-response', onUnexpected);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
    ws.on('unexpected-response', onUnexpected);
  });
}

test('getHistoryMetrics averages custom ping_node_1..4 and preserves 1-minute rolling loss_node_1..4 from report metrics', () => {
  const samples = [
    { ts: 1000, metrics: { ping_ct: 20, ping_node_1: 40 } },
    { ts: 2000, metrics: { ping_ct: 40, ping_node_1: 60 } },
    { ts: 3000, metrics: { ping_ct: 30, ping_node_1: 50 } }
  ];
  const latest = samples[samples.length - 1];
  const agg = getHistoryMetrics({ metrics: { ...latest.metrics, loss_ct: '16.67', loss_node_1: '33.33' } }, samples, latest);

  assert.equal(Math.round(agg.ping_ct), 30);
  assert.equal(Math.round(agg.ping_node_1), 50);
  assert.equal(Number(agg.loss_ct), 16.67);
  assert.equal(Number(agg.loss_node_1), 33.33);
});

test('SQLite bucketed history preserves fractional packet loss across 1h and 6h windows', async () => {
  const db = new SqliteD1Database(':memory:');
  try {
    clearAllCaches();
    clearDashboardLatencyHistoryCache();
    await initDatabase(db);
    const now = Date.UTC(2026, 10, 23, 12, 0, 0);
    await db.prepare(`
      INSERT INTO servers (id, name, history_partition_id, timestamp)
      VALUES (?, ?, ?, ?)
    `).bind('srv-loss', 'Loss Node', 1, now - 6 * 3600_000).run();

    // Insert 4 rows inside one 22.5s bucket with loss_ct = [0, 0, 100, 0] -> 25% average
    const baseTs = now - 60_000;
    const losses = [0, 0, 100, 0];
    const pings = [20, 30, null, 40];
    for (let i = 0; i < losses.length; i++) {
      await saveMetricsHistory(db, 'srv-loss', 1, {
        cpu: 10,
        ping_ct: pings[i],
        loss_ct: losses[i],
        ping_node_1: 50,
        loss_node_1: i === 1 ? 100 : 0
      }, 'HK', baseTs + i * 2_000);
    }

    const dash = await getDashboardLatencyHistory(db, [{
      id: 'srv-loss',
      history_partition_id: 1,
      timestamp: now - 3600_000
    }], { now, cache: false });

    const win = dash.get('srv-loss');
    const lastLossPoint = win.loss.filter(p => typeof p.ct === 'number').at(-1);
    const lastPingPoint = win.ping.filter(p => typeof p.ct === 'number').at(-1);
    assert.equal(lastLossPoint.ct, 25);
    assert.equal(lastPingPoint.ct, 40);
    assert.equal(lastLossPoint.node_1, 25);

    const origNow = Date.now;
    Date.now = () => now;
    try {
      clearAllCaches();
      const shortRows = await getMetricsHistory(db, 'srv-loss', 1, 'ping_ct, loss_ct, ping_node_1, loss_node_1');
      assert.ok(shortRows.length >= 1);
      assert.equal(shortRows.at(-1).loss_ct, 25);
      assert.equal(shortRows.at(-1).ping_ct, 30);

      clearAllCaches();
      const longRows = await getMetricsHistory(db, 'srv-loss', 6, 'ping_ct, loss_ct, ping_node_1, loss_node_1');
      assert.ok(longRows.length >= 1);
      assert.equal(longRows.at(-1).loss_ct, 25);
      assert.equal(longRows.at(-1).ping_ct, 30);
    } finally {
      Date.now = origNow;
    }
  } finally {
    db.close();
  }
});

test('standalone server runs HTTP, SQLite, POST /update, and live WebSockets end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfsm-standalone-'));
  const dbPath = path.join(tmpDir, 'monitor.db');
  const distDir = path.join(tmpDir, 'dist');
  fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(distDir, 'dashboard.html'), '<!doctype html><html><head><title>Default</title></head><body><div id="app">ok</div></body></html>');
  fs.writeFileSync(path.join(distDir, 'assets', 'app-1234abcd.js'), 'console.log("ok");');

  clearAllCaches();
  clearDashboardLatencyHistoryCache();

  const instance = await startStandaloneServer({
    host: '127.0.0.1',
    port: 0,
    dbPath,
    distDir,
    apiSecret: 'standalone-test-secret-123456',
    apiUserName: 'admin',
    disableCron: true
  });

  const baseUrl = `http://127.0.0.1:${instance.port}`;
  const wsBaseUrl = `ws://127.0.0.1:${instance.port}`;

  try {
    // 1. Frontend & static asset
    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.match(await homeRes.text(), /id="app"/);

    const assetRes = await fetch(`${baseUrl}/assets/app-1234abcd.js`);
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.headers.get('cache-control') || '', /immutable/);

    // 2. Admin login + add server
    const loginRes = await fetch(`${baseUrl}/admin/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'login',
        username: 'admin',
        password: 'standalone-test-secret-123456'
      })
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /cfsm_auth=/);

    const addRes = await fetch(`${baseUrl}/admin/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        action: 'add',
        name: 'Standalone-HK-1',
        server_group: 'HK'
      })
    });
    assert.equal(addRes.status, 200);
    const added = await addRes.json();
    assert.equal(added.success, true);
    const serverId = added.id;

    // 3. Frontend WebSocket subscribes and receives batchUpdate from agent POST /update
    const frontendWs = new WebSocket(`${wsBaseUrl}/api/ws?subscribe=all`);
    await waitForSocketMessage(frontendWs, msg => msg.type === 'hello');
    frontendWs.send(JSON.stringify({ type: 'subscribe', scope: 'all', ids: [serverId] }));

    const updateTime = Date.now() + 5_000;
    const postRes = await fetch(`${baseUrl}/update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Agent-Version': 'v1.0.21',
        'X-Agent-Config-Schema': '7',
        'X-Agent-Config-Md5': 'none'
      },
      body: JSON.stringify({
        id: serverId,
        secret: 'standalone-test-secret-123456',
        samples: [
          { ts: updateTime - 4000, metrics: { cpu: 12.5, ping_ct: 20 } },
          { ts: updateTime - 2000, metrics: { cpu: 15.0, ping_ct: 'null' } },
          { ts: updateTime, metrics: { cpu: 14.0, ping_ct: 40 } }
        ],
        metrics: {
          cpu: '14.00',
          ram_total: '1024',
          ram_used: '256',
          disk_total: '20480',
          disk_used: '4096',
          net_in_speed: '100',
          net_out_speed: '200',
          ping_ct: '40',
          loss_ct: '33.33'
        }
      })
    });
    assert.ok(postRes.status === 200 || postRes.status === 204);

    const broadcast = await waitForSocketMessage(
      frontendWs,
      msg => msg.type === 'batchUpdate' && Array.isArray(msg.updates) && msg.updates.some(u => u.serverId === serverId)
    );
    assert.equal(broadcast.updates[0].serverId, serverId);

    // 4. Verify /api/servers and /api/history/all reflect fractional packet loss (33.3%)
    const serversRes = await fetch(`${baseUrl}/api/servers`, { headers: { Cookie: cookie } });
    assert.equal(serversRes.status, 200);
    const serversPayload = await serversRes.json();
    const found = serversPayload.servers.find(s => s.id === serverId);
    assert.ok(found);
    assert.ok(Math.abs(found.loss_ct - 33.33) < 0.1);

    const historyRes = await fetch(`${baseUrl}/api/history/all?id=${encodeURIComponent(serverId)}&hours=1`, {
      headers: { Cookie: cookie }
    });
    assert.equal(historyRes.status, 200);
    const historyPayload = await historyRes.json();
    assert.ok(Array.isArray(historyPayload) && historyPayload.length >= 1);
    assert.equal(historyPayload.at(-1).loss_ct, 33.3);

    // 5. Agent WSS connection to /update
    const agentWs = new WebSocket(`${wsBaseUrl}/update?config_schema=7&config_md5=none`);
    await waitForSocketMessage(agentWs, msg => msg.type === 'hello');
    agentWs.send(JSON.stringify({
      id: serverId,
      secret: 'standalone-test-secret-123456',
      metrics: { cpu: '22.0', ping_ct: '28', loss_ct: '0' }
    }));
    const ack = await waitForSocketMessage(agentWs, msg => msg.type === 'ack');
    assert.equal(ack.type, 'ack');

    agentWs.close();
    frontendWs.close();
  } finally {
    await instance.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
