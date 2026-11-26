// worker/index.js
//
// Cloudflare Worker front door for the Homeworlds signalling channel
// (plan §4, §8.1). The worker only validates the request and routes it to the
// Durable Object that owns the room; it never inspects SDP, candidates, the
// full room id or the client id, and it logs nothing of those.
//
// Routes:
//   GET /signal  WebSocket upgrade -> Durable Object `ROOMS` (one per room id)
//   GET /health  plain 200, no Origin check (deployment check of S7)

import { isValidClientId, isValidRole, isValidRoomId } from '../signalling/protocol.js';
import { SignalRoom } from './room.js';

export { SignalRoom };

const SIGNAL_PATH = '/signal';
const HEALTH_PATH = '/health';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // `/health` stays open: the deployment check must not need an Origin.
    if (url.pathname === HEALTH_PATH) {
      return jsonResponse({ ok: true, service: 'homeworlds-signal' });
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

function textResponse(body, status) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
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
