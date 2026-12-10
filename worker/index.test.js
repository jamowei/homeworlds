// worker/index.test.js
//
// Front-door tests for `worker/index.js`: the Origin gate and the `/turn` route
// that vends TURN credentials without shipping the API key to the browser
// (`GET /signal` itself is covered by `room-protocol.test.js` and the relay
// smoke). The upstream call is stubbed, so no network is involved.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import worker from './index.js';

const ORIGIN = 'https://jamowei.github.io';
const BASE = 'https://signal.example.workers.dev';

function env(overrides = {}) {
  return {
    ALLOWED_ORIGINS: `http://localhost:8000, ${ORIGIN}`,
    ALLOW_MISSING_ORIGIN: '0',
    TURN_DOMAIN: 'homeworlds.metered.live',
    TURN_API_KEY: 'KEY123',
    ...overrides,
  };
}

function turnRequest({ origin = ORIGIN, method = 'GET', path = '/turn' } = {}) {
  const headers = new Headers();
  if (origin) headers.set('Origin', origin);
  return new Request(`${BASE}${path}`, { method, headers });
}

// Replaces globalThis.fetch for the duration of one call and reports the URLs
// the worker asked for, so a test can assert that no upstream call happened.
async function withUpstream(handler, run) {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return handler(String(url));
  };
  try {
    const response = await run();
    return { response, seen };
  } finally {
    globalThis.fetch = original;
  }
}

function okUpstream(body) {
  return () => ({ ok: true, status: 200, text: async () => body });
}

const ICE_JSON = JSON.stringify([{ urls: 'turn:standard.relay.metered.ca:80', username: 'u', credential: 'p' }]);

test('GET /turn passes the credentials through and echoes the allowed origin', async () => {
  const { response, seen } = await withUpstream(okUpstream(ICE_JSON), () =>
    worker.fetch(turnRequest(), env()),
  );

  assert.equal(response.status, 200);
  assert.equal(await response.text(), ICE_JSON);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store', 'credentials are never cached');
  assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(response.headers.get('vary'), 'origin');
  assert.deepEqual(seen, ['https://homeworlds.metered.live/api/v1/turn/credentials?apiKey=KEY123']);
});

test('GET /turn from a foreign origin is rejected before any upstream call', async () => {
  const { response, seen } = await withUpstream(okUpstream(ICE_JSON), () =>
    worker.fetch(turnRequest({ origin: 'https://evil.example' }), env()),
  );

  assert.equal(response.status, 403);
  assert.equal(await response.text(), 'origin not allowed');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(seen, [], 'the key never leaves the worker for a foreign origin');
});

test('GET /turn without an Origin is only open when ALLOW_MISSING_ORIGIN is set', async () => {
  const denied = await withUpstream(okUpstream(ICE_JSON), () => worker.fetch(turnRequest({ origin: null }), env()));
  assert.equal(denied.response.status, 403);

  const allowed = await withUpstream(okUpstream(ICE_JSON), () =>
    worker.fetch(turnRequest({ origin: null }), env({ ALLOW_MISSING_ORIGIN: '1' })),
  );
  assert.equal(allowed.response.status, 200);
});

test('GET /turn without a configured key answers 503 without touching the upstream', async () => {
  for (const overrides of [{ TURN_API_KEY: undefined }, { TURN_API_KEY: '   ' }, { TURN_DOMAIN: '' }]) {
    const { response, seen } = await withUpstream(okUpstream(ICE_JSON), () =>
      worker.fetch(turnRequest(), env(overrides)),
    );
    assert.equal(response.status, 503, JSON.stringify(overrides));
    assert.equal(await response.text(), 'turn not configured');
    assert.deepEqual(seen, [], JSON.stringify(overrides));
  }
});

test('an upstream failure becomes 502, never a leaked key', async () => {
  const { response } = await withUpstream(
    () => ({ ok: false, status: 500, text: async () => 'upstream boom' }),
    () => worker.fetch(turnRequest(), env()),
  );

  assert.equal(response.status, 502);
  const body = await response.text();
  assert.equal(body, 'turn upstream failed');
  assert.ok(!body.includes('KEY123'), 'the API key is never echoed');
});

test('the TURN domain is normalised, so a pasted URL still works', async () => {
  const { response, seen } = await withUpstream(okUpstream(ICE_JSON), () =>
    worker.fetch(turnRequest(), env({ TURN_DOMAIN: 'https://homeworlds.metered.live/' })),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(seen, ['https://homeworlds.metered.live/api/v1/turn/credentials?apiKey=KEY123']);
});

test('OPTIONS /turn answers the preflight for an allowed origin and refuses others', async () => {
  const allowed = await worker.fetch(turnRequest({ method: 'OPTIONS' }), env());
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
  assert.equal(allowed.headers.get('access-control-allow-origin'), ORIGIN);

  const denied = await worker.fetch(turnRequest({ method: 'OPTIONS', origin: 'https://evil.example' }), env());
  assert.equal(denied.status, 403);
});

test('POST /turn is rejected with 405', async () => {
  const { response, seen } = await withUpstream(okUpstream(ICE_JSON), () =>
    worker.fetch(turnRequest({ method: 'POST' }), env()),
  );
  assert.equal(response.status, 405);
  assert.deepEqual(seen, []);
});

test('/health and unknown paths keep their behaviour', async () => {
  const health = await worker.fetch(new Request(`${BASE}/health`), env());
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'homeworlds-signal' });

  const missing = await worker.fetch(new Request(`${BASE}/nope`), env());
  assert.equal(missing.status, 404);
});

test('/turn slows a hot client down without calling the upstream past the limit', async () => {
  const limitedEnv = env({ TURN_RATE_LIMIT: '1' });
  const makeRequest = () =>
    new Request(`${BASE}/turn`, { headers: { Origin: ORIGIN, 'CF-Connecting-IP': '198.51.100.77' } });

  const first = await withUpstream(okUpstream(ICE_JSON), () => worker.fetch(makeRequest(), limitedEnv));
  assert.equal(first.response.status, 200);

  const second = await withUpstream(okUpstream(ICE_JSON), () => worker.fetch(makeRequest(), limitedEnv));
  assert.equal(second.response.status, 429);
  assert.equal(second.response.headers.get('access-control-allow-origin'), ORIGIN, 'CORS stays readable');
  assert.equal(second.response.headers.get('retry-after'), '60');
  assert.deepEqual(second.seen, [], 'the upstream is never called past the limit');
});

test('/signal rate-limits upgrades before a Durable Object is involved', async () => {
  const hits = [];
  const stubEnv = env({
    SIGNAL_RATE_LIMIT: '1',
    ROOMS: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async () => {
          hits.push('do');
          return new Response('ok');
        },
      }),
    },
  });
  const makeRequest = () =>
    new Request(`${BASE}/signal?room=AAAAAAAAAAAAAAAAAAAAAA&role=host&client=cccccccccccccccccccccc`, {
      headers: { Origin: ORIGIN, Upgrade: 'websocket', 'CF-Connecting-IP': '198.51.100.78' },
    });

  assert.equal((await worker.fetch(makeRequest(), stubEnv)).status, 200);
  assert.equal((await worker.fetch(makeRequest(), stubEnv)).status, 429);
  assert.deepEqual(hits, ['do'], 'the second request never reaches the Durable Object');
});

test('/signal without an upgrade still answers 426 before any Origin check', async () => {
  const response = await worker.fetch(
    new Request(`${BASE}/signal?room=AAAAAAAAAAAAAAAAAAAAAA&role=host&client=cccccccccccccccccccccc`),
    env(),
  );
  assert.equal(response.status, 426);
});
