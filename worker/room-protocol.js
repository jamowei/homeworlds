// worker/room-protocol.js
//
// Pure room logic for the signalling Durable Object (plan §5, §8.2, §13).
// Nothing here touches the Cloudflare API: the DO in `worker/room.js` owns the
// sockets and only translates the actions returned by these functions into
// `send`/`close` calls. That keeps the tricky rules — two peers, replacement of
// a stale socket, `peer-left` suppression, rate limiting, expiry — testable
// with plain objects.
//
// State shape:
//   {
//     ttlSeconds, expired,
//     sockets: [{ id, clientId, role, replaced, closed, timestamps }]
//   }
//
// Every mutation function returns `{ state, actions }` where an action is
//   { kind: 'send', socketId, message }   or
//   { kind: 'close', socketId, code }.

import { ERROR_CODES, isValidRole, signalError } from '../signalling/protocol.js';

export { ERROR_CODES };

export const MAX_PEERS = 2;
export const RATE_LIMIT = 60;
export const RATE_WINDOW_MS = 10_000;
export const DEFAULT_TTL_SECONDS = 7200;

export function createRoomState({ ttlSeconds = DEFAULT_TTL_SECONDS } = {}) {
  return { ttlSeconds, expired: false, sockets: [] };
}

// Only live sockets count against the two-peer limit. A replaced socket is
// marked before the new socket joins, so a reload never looks like a third
// peer (plan §5, replacement rule).
function openSockets(state) {
  return state.sockets.filter((socket) => !socket.replaced && !socket.closed);
}

function findSocket(state, socketId) {
  return state.sockets.find((socket) => socket.id === socketId) ?? null;
}

export function peerCount(state) {
  return openSockets(state).length;
}

export function otherOpenSocket(state, socketId) {
  return openSockets(state).find((socket) => socket.id !== socketId) ?? null;
}

// Sliding-window rate limit. `timestamps` is the per-socket list of accepted
// message times, `now` is passed in so tests need no timers. A message over
// the limit is rejected and the list stays untouched (the rejected message
// does not count).
export function checkRate(timestamps, now, { limit = RATE_LIMIT, windowMs = RATE_WINDOW_MS } = {}) {
  const recent = timestamps.filter((stamp) => now - stamp < windowMs);
  if (recent.length >= limit) return { allowed: false, timestamps: recent };
  return { allowed: true, timestamps: [...recent, now] };
}

// Joins a socket. `replaced` in the host's `peer-joined` says whether an older
// socket of the same `clientId` was kicked (guest reload, tab duplicate). The
// replacing order matters: kick + mark first, then count only open sockets.
export function joinRoom(state, { socketId, clientId, role } = {}) {
  const actions = [];
  if (!isValidRole(role)) {
    return { state, actions: [closeAction(socketId, ERROR_CODES.PROTOCOL)] };
  }

  if (state.expired) {
    // A late join learns the code the same way the sockets that were present
    // at alarm time did; `room-expired` is terminal.
    return {
      state,
      actions: [
        { kind: 'send', socketId, message: { type: 'room-expired', code: ERROR_CODES.ROOM_EXPIRED } },
        closeAction(socketId, ERROR_CODES.ROOM_EXPIRED),
      ],
    };
  }

  const previous = state.sockets.find(
    (socket) =>
      socket.clientId === clientId &&
      !socket.replaced &&
      !socket.closed &&
      socket.id !== socketId,
  );
  const replaced = Boolean(previous);
  if (previous) {
    previous.replaced = true;
    actions.push({ kind: 'send', socketId: previous.id, message: { type: 'bye' } });
    actions.push(closeAction(previous.id, ERROR_CODES.REPLACED));
  }

  if (openSockets(state).length >= MAX_PEERS) {
    return {
      state,
      actions: [
        { kind: 'send', socketId, message: { type: 'room-full', code: ERROR_CODES.ROOM_FULL } },
        closeAction(socketId, ERROR_CODES.ROOM_FULL),
      ],
    };
  }

  const socket = {
    id: socketId,
    clientId,
    role,
    replaced: false,
    closed: false,
    timestamps: [],
  };
  state.sockets.push(socket);

  // A guest arriving tells the host to offer. A reconnecting host learns
  // `peerCount:2` from `welcome` instead (plan §6.4), so no notification here.
  if (role === 'guest') {
    const host = openSockets(state).find((entry) => entry.role === 'host');
    if (host) {
      actions.push({
        kind: 'send',
        socketId: host.id,
        message: { type: 'peer-joined', v: 1, peerCount: 2, clientId, replaced },
      });
    }
  }

  return { state, actions };
}

// Leaves the room. A replaced socket is closed silently: its late close must
// not produce a `peer-left` (plan §5/§8.2). Double closes are deduplicated.
export function leaveRoom(state, socketId) {
  const socket = findSocket(state, socketId);
  if (!socket || socket.closed) return { state, actions: [] };
  socket.closed = true;
  if (socket.replaced) return { state, actions: [] };

  const other = openSockets(state).find((entry) => entry.id !== socketId);
  if (!other) return { state, actions: [] };
  return {
    state,
    actions: [
      {
        kind: 'send',
        socketId: other.id,
        message: { type: 'peer-left', role: socket.role, clientId: socket.clientId },
      },
    ],
  };
}

// Routes a client message to the other open socket. The caller has already
// validated the message shape (signalling/protocol.js); this only applies the
// per-socket rate limit and decides whether anything is delivered.
//
// Returns { state, actions, delivered } — `delivered` is true when the message
// was forwarded to the peer.
export function routeMessage(state, socketId, message, { now = 0 } = {}) {
  const socket = findSocket(state, socketId);
  if (!socket || socket.replaced || socket.closed) {
    return { state, actions: [], delivered: false };
  }

  const rate = checkRate(socket.timestamps, now);
  socket.timestamps = rate.timestamps;
  if (!rate.allowed) {
    // 4003 closes the socket but is not terminal: the client may reconnect.
    return {
      state,
      actions: [
        { kind: 'send', socketId, message: signalError(ERROR_CODES.RATE_LIMITED, 'rate limit') },
        closeAction(socketId, ERROR_CODES.RATE_LIMITED),
      ],
      delivered: false,
    };
  }

  const target = otherOpenSocket(state, socketId);
  if (!target) return { state, actions: [], delivered: false };
  return {
    state,
    actions: [{ kind: 'send', socketId: target.id, message }],
    delivered: true,
  };
}

// TTL alarm: notify every open socket with `room-expired` and close them.
export function expireRoom(state) {
  state.expired = true;
  const actions = expiredActions(state);
  for (const socket of openSockets(state)) socket.closed = true;
  return { state, actions };
}

function expiredActions(state) {
  const closeCode = ERROR_CODES.ROOM_EXPIRED;
  return openSockets(state).flatMap((socket) => [
    { kind: 'send', socketId: socket.id, message: { type: 'room-expired', code: closeCode } },
    closeAction(socket.id, closeCode),
  ]);
}

function closeAction(socketId, code) {
  return { kind: 'close', socketId, code: String(code) };
}
