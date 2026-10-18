import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverRouteChunkError } from '../src/frontend/router/chunkRecovery.js';

function fixture() {
  const storage = new Map();
  const calls = [];
  const browser = {
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    location: { assign: href => calls.push(['assign', href]), reload: () => calls.push(['reload']) }
  };
  const to = { fullPath: '/server/test?apiIndex=1' };
  const router = { resolve: route => ({ href: `/#${route.fullPath}` }) };
  return { browser, calls, to, router };
}

test('a removed lazy route chunk reloads at the requested detail URL once', () => {
  const { browser, calls, to, router } = fixture();
  const error = new TypeError('Failed to fetch dynamically imported module: https://monitor.example/static/ServerDetail-old.js');
  assert.equal(recoverRouteChunkError(error, to, router, browser), true);
  assert.deepEqual(calls, [['assign', '/#/server/test?apiIndex=1'], ['reload']]);
  assert.equal(recoverRouteChunkError(error, to, router, browser), false);
  assert.equal(calls.length, 2);
});

test('application errors and unavailable session storage cannot create reload loops', () => {
  const { browser, calls, to, router } = fixture();
  assert.equal(recoverRouteChunkError(new Error('Invalid server data'), to, router, browser), false);
  browser.sessionStorage.getItem = () => { throw new Error('Storage blocked'); };
  assert.equal(recoverRouteChunkError(new Error('Importing a module script failed.'), to, router, browser), false);
  assert.deepEqual(calls, []);
});
