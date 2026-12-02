import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { getEnabledPingNodes } from '../src/handlers/dashboard.js';

test('getEnabledPingNodes skips disabled upper nodes and falls through downward', () => {
  const sys = {
    custom_ct: 'gd-ct-dualstack.ip.zstaticcdn.com',
    custom_cu: 'gd-cu-dualstack.ip.zstaticcdn.com',
    custom_cm: 'gd-cm-dualstack.ip.zstaticcdn.com',
    custom_bd: 'ip.zstaticcdn.com',
    node_1: '',
    node_2: '',
    node_3: '',
    node_4: ''
  };

  const server = {
    custom_ct: '0',
    custom_cu: '0',
    custom_cm: '0',
    custom_bd: '1.1.1.1:443',
    node_1: '179.255.145.43:443',
    node_2: '185.218.5.225:2053',
    node_3: '',
    node_4: ''
  };

  assert.deepEqual(getEnabledPingNodes(server, sys), ['bd', 'node_1', 'node_2']);
});

test('getEnabledPingNodes restores global default when per-server override is cleared', () => {
  const sys = {
    custom_ct: 'ct.example.com',
    custom_cu: 'cu.example.com',
    custom_cm: 'cm.example.com',
    custom_bd: 'bd.example.com'
  };

  const server = {
    custom_ct: '',
    custom_cu: '0',
    custom_cm: '',
    custom_bd: ''
  };

  assert.deepEqual(getEnabledPingNodes(server, sys), ['ct', 'cm', 'bd']);
});

test('useServerCardData picks first 3 enabled nodes and prefers per-server custom names over global names', async () => {
  const prevLocalStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  const vite = await createServer({
    appType: 'custom',
    logLevel: 'silent',
    server: { middlewareMode: true }
  });

  try {
    const { useServerCardData } = await vite.ssrLoadModule('/src/frontend/composables/useServerCardData.js');

    const sysConfig = {
      show_three_net_details: true,
      custom_ct_name: 'CT',
      custom_cu_name: 'CU',
      custom_cm_name: 'CM',
      custom_bd_name: 'CF',
      node_1_name: 'DMIT',
      node_2_name: 'SF',
      node_3_name: 'Node 3',
      node_4_name: 'Node 4',
      latency_window: { points: 2, hours: 24 }
    };

    const server = {
      id: 'srv-1',
      name: 'Taxi',
      enabled_ping_nodes: ['bd', 'node_1', 'node_2'],
      custom_bd_name: 'Cloudflare',
      node_1_name: '', // cleared -> should fall back to global 'DMIT'
      node_2_name: 'SanJose',
      ping_ct: false,
      ping_cu: false,
      ping_cm: false,
      ping_bd: 12,
      ping_node_1: 45,
      ping_node_2: 68,
      ping: [
        { ts: 1700000000000, bd: 12, node_1: 45, node_2: 68 }
      ],
      loss: [
        { ts: 1700000000000, bd: 0, node_1: 0, node_2: 1.5 }
      ]
    };

    const card = useServerCardData({ server, sysConfig });
    assert.deepEqual(
      card.threeNetDetails.value.map(row => ({ key: row.key, label: row.label, latestPing: row.latestPing })),
      [
        { key: 'bd', label: 'Cloudflare', latestPing: 12 },
        { key: 'node_1', label: 'DMIT', latestPing: 45 },
        { key: 'node_2', label: 'SanJose', latestPing: 68 }
      ]
    );

    assert.deepEqual(
      card.pingList.value.map(item => ({ label: item.label, value: item.value })),
      [
        { label: 'Cloudflare', value: 12 },
        { label: 'DMIT', value: 45 },
        { label: 'SanJose', value: 68 }
      ]
    );
  } finally {
    await vite.close();
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
  }
});
