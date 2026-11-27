// worker/index.js
//
// Cloudflare Worker front door for the Homeworlds signalling channel
// (plan §4, §8.1). The worker only validates the request and routes it to the
// Durable Object that owns the room; it never inspects SDP, candidates, the
// full room id or the client id, and it logs nothing of those.
//
// Routes:
//   GET /signal  WebSocket upgrade -> Durable Object `ROOMS` (one per room id)
//   GET /turn    short-lived TURN credentials (Origin-checked, key stays here)
//   GET /health  plain 200, no Origin check (deployment check of S7)

import { isValidClientId, isValidRole, isValidRoomId } from '../signalling/protocol.js';
import { SignalRoom } from './room.js';

export { SignalRoom };

const SIGNAL_PATH = '/signal';
const TURN_PATH = '/turn';
const HEALTH_PATH = '/health';
const TURN_UPSTREAM_PATH = '/api/v1/turn/credentials';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // `/health` stays open: the deployment check must not need an Origin.
    if (url.pathname === HEALTH_PATH) {
      return jsonResponse({ ok: true, service: 'homeworlds-signal' });
    }

    if (url.pathname === TURN_PATH) {
      return turnResponse(request, env);
    }

    if (url.pathname !== SIGNAL_PATH) {
      return textResponse('not found', 404);
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return textResponse('expected a websocket upgrade', 426);
    }

    const room = url.searchParams.get('room');
    const role = url.searchParams.get('role');
    const client = url.searchParams.get('client');
    if (!isValidRoomId(room) || !isValidRole(role) || !isValidClientId(client)) {
      return textResponse('invalid parameters', 400);
    }

    // Origin is checked *only* for the /signal upgrade. A rejection is an HTTP
    // response, not a close 4000: 4000 means bad parameters (plan §8.1/§13).
    if (!isOriginAllowed(request, env)) {
      return textResponse('origin not allowed', 403);
    }

    // One Durable Object per room id; the id itself is never logged.
    const roomObject = env.ROOMS.get(env.ROOMS.idFromName(room));
    return roomObject.fetch(request);
  },
};

function textResponse(body, status, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders },
  });
}

// TURN credentials for the TURN relay (Metered). The credential-scoped API key
// is a deployment secret (`TURN_API_KEY`), never shipped to the browser: the
// page asks the worker, the worker asks Metered. The Origin check is what keeps
// other deployments and forks off this account — it is the only restriction the
// upstream API cannot express itself. The upstream body is passed through
// unchanged and never cached, because it contains username/password.
async function turnResponse(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = isOriginAllowed(request, env);
  const cors = allowed && origin ? { 'access-control-allow-origin': origin, vary: 'origin' } : {};

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: allowed ? 204 : 403,
      headers: {
        ...cors,
        'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-max-age': '600',
      },
    });
  }

  if (request.method !== 'GET') return textResponse('method not allowed', 405, cors);
  // A rejection is an HTTP response, like on `/signal` — never a body with the
  // key or the upstream URL in it.
  if (!allowed) return textResponse('origin not allowed', 403);

  const domain = normaliseDomain(env.TURN_DOMAIN);
  const key = typeof env.TURN_API_KEY === 'string' ? env.TURN_API_KEY.trim() : '';
  if (!domain || !key) return textResponse('turn not configured', 503, cors);

  const upstream = await fetch(`https://${domain}${TURN_UPSTREAM_PATH}?apiKey=${encodeURIComponent(key)}`);
  if (!upstream.ok) return textResponse('turn upstream failed', 502, cors);

  return new Response(await upstream.text(), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...cors,
    },
  });
}

// Accepts `app.metered.live`, `https://app.metered.live/` and stray spaces, so
// the env var cannot silently produce an unusable upstream URL.
function normaliseDomain(value) {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

// `Origin` is missing for Node clients (global WebSocket sends none) and for
// non-browser clients in general. Such a request is only accepted when the
// deployment explicitly opted in with `ALLOW_MISSING_ORIGIN=1` (local dev).
function isOriginAllowed(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) return env.ALLOW_MISSING_ORIGIN === '1';
  return parseOrigins(env.ALLOWED_ORIGINS).includes(origin);
}

function parseOrigins(value) {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}
