import assert from 'node:assert/strict';
import test from 'node:test';
import { CURRENT_VERSION } from '../src/utils/config.js';

test('version discovery uses the public personal agent repository and shares concurrent requests', async (t) => {
  const outbound = t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://api.github.com/repos/QiuXiaoye1112/cfsm-agent/releases/latest');
    return Response.json({ tag_name: 'v1.0.20' });
  });
  const { getRemoteVersion } = await import('../src/utils/version.js?personal-release-success');
  const versions = await Promise.all([getRemoteVersion(), getRemoteVersion()]);
  for (const result of versions) {
    assert.deepEqual(result, { workers: CURRENT_VERSION, agent: 'v1.0.20' });
  }
  await getRemoteVersion();
  assert.equal(outbound.mock.callCount(), 1);
});

test('an unavailable GitHub release keeps local version metadata and backs off', async (t) => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  const { getRemoteVersion } = await import('../src/utils/version.js?personal-release-unavailable');
  assert.deepEqual(await getRemoteVersion(), { workers: CURRENT_VERSION, agent: '' });
  await getRemoteVersion();
  assert.equal(outbound.mock.callCount(), 1);
});
