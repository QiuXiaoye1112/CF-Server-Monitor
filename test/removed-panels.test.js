import assert from 'node:assert/strict';
import test from 'node:test';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { serveFrontend } from '../src/handlers/frontend.js';
import { generateToken } from '../src/middleware/auth.js';

test('removed theme preview actions are unavailable to authenticated administrators', async (t) => {
  const env = { API_SECRET: 'test-only-removed-theme-preview-key' };
  const sys = {};
  const token = await generateToken(env, sys);
  const outbound = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Removed preview actions must not fetch a theme');
  });

  for (const action of ['start_theme_preview', 'clear_theme_preview_auth']) {
    const request = new Request('https://monitor.example/admin/api', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, theme_url: 'https://github.com/example/theme/tree/main' })
    });
    const response = await handleAdminAPI(request, env, sys);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'unknownAction');
    assert.equal(response.headers.get('Set-Cookie'), null);
  }
  assert.equal(outbound.mock.callCount(), 0);
});

test('old preview query parameters and cookies cannot replace the dashboard', async (t) => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Old preview state must not fetch a theme');
  });
  const env = {
    ASSETS: {
      fetch: async (request) => new Response(
        new URL(request.url).pathname === '/dashboard.html'
          ? '<html><head></head><body>builtin-dashboard</body></html>' : ''
      )
    }
  };
  const themeUrl = 'https://github.com/example/theme/tree/main';
  const request = new Request(`https://monitor.example/?theme_url=${encodeURIComponent(themeUrl)}`, {
    headers: { Cookie: `cfsm_theme_preview=${encodeURIComponent(themeUrl)}; cfsm_theme_preview_auth=old-token` }
  });
  const response = await serveFrontend(request, env, { theme_url: '', site_title: 'Monitor' });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /builtin-dashboard/);
  assert.equal(response.headers.get('Set-Cookie'), null);
  assert.equal(outbound.mock.callCount(), 0);
});

test('logout still clears the administrator session after preview removal', async () => {
  const response = await handleAdminAPI(new Request('https://monitor.example/admin/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'logout' })
  }), {}, {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Set-Cookie'), /cfsm_auth=;.*Max-Age=0/);
});
