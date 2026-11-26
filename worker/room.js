// worker/room.js
//
// Durable Object that owns one signalling room (plan §4, §8.2). It holds the
// sockets (WebSocket Hibernation API), translates the actions computed by the
// pure room logic in `room-protocol.js` into `send`/`close` calls, and owns the
// 2 h TTL alarm.
//
// State is rebuilt from `ctx.getWebSockets()` on every event, so the object
// survives hibernation: `clientId`, `role`, the socket id and the
// `replaced`/`closed` flags live in the socket attachment, only the
// rate-limit timestamps are in-memory (they restart after a hibernation,
// accepted by the plan).
//
// Nothing here logs SDP, candidates, the room id or the client id.

import {
  ERROR_CODES,
  decodeSignal,
  isWithinSizeLimit,
  signalError,
  validateSignalMessage,
} from '../signalling/protocol.js';
import {
  DEFAULT_TTL_SECONDS,
  createRoomState,
  expireRoom,
  joinRoom,
  leaveRoom,
  peerCount,
  routeMessage,
} from './room-protocol.js';

const UPGRADE = 'websocket';

export class SignalRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // socket id -> accepted message timestamps; in-memory on purpose.
    this.timestamps = new Map();
    // socket id -> live WebSocket, rebuilt in `loadState()`.
    this.sockets = new Map();
  }

  async fetch(request) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== UPGRADE) {
      return new Response('expected a websocket upgrade', { status: 426 });
    }

    const url = new URL(request.url);
    const clientId = url.searchParams.get('client');
    const role = url.searchParams.get('role');

    const socketId = crypto.randomUUID();
    const state = await this.loadState();
    const joined = joinRoom(state, { socketId, clientId, role });
    const self = state.sockets.find((socket) => socket.id === socketId);
    const open = Boolean(self) && !self.closed && !self.replaced;

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.sockets.set(socketId, server);

    if (open) {
      // Hibernatable socket; tags keep the identity after hibernation.
      this.ctx.acceptWebSocket(server, [clientId, role]);
      server.serializeAttachment({ id: socketId, clientId, role, replaced: false, closed: false });
      const actions = [
        // `welcome` reports the count *including* this socket.
        {
          kind: 'send',
          socketId,
          message: { type: 'welcome', v: 1, peerCount: peerCount(state), role },
        },
        ...joined.actions,
      ];
      await this.saveState(state);
      this.applyActions(actions);

      // TTL starts with the first successful join and is never extended by a
      // reconnect (`getAlarm()` is already set then). Only new rooms see a
      // changed `ROOM_TTL_SECONDS`, and only after `wrangler dev` restarted.
      if (!state.expired && (await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now() + ttlSeconds(this.env) * 1000);
      }
    } else {
      // Rejection (room-full, expired, bad role). The socket never joins and is
      // not hibernated: accept it, answer, then close — closing a hibernated
      // socket before the 101 response is returned would drop the close frame.
      server.accept();
      await this.saveState(state);
      this.applyActions(joined.actions);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const attachment = ws.deserializeAttachment();
    if (!attachment?.id) return;

    const state = await this.loadState();
    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);

    if (!isWithinSizeLimit(text)) {
      return this.reject(state, attachment.id, ERROR_CODES.INVALID_MESSAGE, 'message too large');
    }

    const parsed = decodeSignal(text);
    if (!parsed) {
      return this.reject(state, attachment.id, ERROR_CODES.INVALID_MESSAGE, 'invalid json');
    }

    const verdict = validateSignalMessage(parsed, { role: attachment.role });
    if (!verdict.ok) {
      // `code === null` means unknown type: one classification, drop without a
      // close. Everything else is 4002 or 4005 and closes the socket.
      if (verdict.code === null) return;
      return this.reject(state, attachment.id, verdict.code, verdict.reason);
    }

    const routed = routeMessage(
      state,
      attachment.id,
      { type: verdict.type, ...verdict.payload },
      { now: Date.now() },
    );
    await this.saveState(state);
    this.applyActions(routed.actions);
  }

  async webSocketClose(ws) {
    return this.handleGone(ws);
  }

  async webSocketError(ws) {
    return this.handleGone(ws);
  }

  // Close/close-error for one socket. A replaced socket is silent (its late
  // close must not emit `peer-left`); `leaveRoom` also deduplicates a close
  // followed by an error. The compat default (compatibility_date is after
  // 2026-04-07) answers the close handshake, so no explicit `ws.close()` here.
  async handleGone(ws) {
    const attachment = ws.deserializeAttachment();
    if (!attachment?.id) return;
    const state = await this.loadState();
    const left = leaveRoom(state, attachment.id);
    await this.saveState(state);
    this.applyActions(left.actions);
    // Completes the closing handshake for a socket the server closed first
    // (replacement, 4002/4003/4005). Safe on an already closed socket.
    try {
      ws.close();
    } catch {
      // already gone
    }
  }

  async alarm() {
    const state = await this.loadState();
    const expired = expireRoom(state);
    await this.saveState(state);
    this.applyActions(expired.actions);
  }

  // Rebuilds the pure room state from the live sockets, skipping `excludeId`
  // (the socket that is joining right now). The WebSocket itself stays in the
  // id map so the actions of `joinRoom` can be delivered.
  async loadState(excludeId = null) {
    const state = createRoomState({ ttlSeconds: ttlSeconds(this.env) });
    state.expired = (await this.ctx.storage.get('expired')) === true;
    this.sockets = new Map();

    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment();
      if (!attachment?.id) continue;
      this.sockets.set(attachment.id, ws);
      if (attachment.id === excludeId) continue;
      state.sockets.push({
        id: attachment.id,
        clientId: attachment.clientId,
        role: attachment.role,
        replaced: Boolean(attachment.replaced),
        closed: Boolean(attachment.closed),
        timestamps: this.timestamps.get(attachment.id) ?? [],
      });
      this.sockets.set(attachment.id, ws);
    }

    return state;
  }

  // Persists the socket flags that must survive hibernation plus the
  // in-memory rate-limit timestamps.
  async saveState(state) {
    for (const socket of state.sockets) {
      this.timestamps.set(socket.id, socket.timestamps);
      const ws = this.sockets.get(socket.id);
      if (!ws) continue;
      const attachment = ws.deserializeAttachment();
      if (!attachment?.id) continue;
      if (attachment.replaced === socket.replaced && attachment.closed === socket.closed) {
        continue;
      }
      ws.serializeAttachment({
        ...attachment,
        replaced: socket.replaced,
        closed: socket.closed,
      });
    }
    if (state.expired) await this.ctx.storage.put('expired', true);
  }

  reject(state, socketId, code, reason) {
    return this.finish(state, [
      { kind: 'send', socketId, message: signalError(code, reason ?? 'invalid message') },
      { kind: 'close', socketId, code: String(code) },
    ]);
  }

  async finish(state, actions) {
    await this.saveState(state);
    this.applyActions(actions);
  }

  applyActions(actions) {
    for (const action of actions) {
      const ws = this.sockets.get(action.socketId);
      if (!ws) continue;
      if (action.kind === 'send') {
        try {
          ws.send(JSON.stringify(action.message));
        } catch {
          // Socket vanished between action computation and send: ignore.
        }
      } else if (action.kind === 'close') {
        try {
          ws.close(Number(action.code), 'closed');
        } catch {
          // Already closed or replaced: ignore.
        }
      }
    }
  }
}

function ttlSeconds(env) {
  const value = Number(env?.ROOM_TTL_SECONDS ?? DEFAULT_TTL_SECONDS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TTL_SECONDS;
}
