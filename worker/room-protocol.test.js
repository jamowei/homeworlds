import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkRate,
  createRoomState,
  expireRoom,
  joinRoom,
  leaveRoom,
  MAX_PEERS,
  peerCount,
  RATE_LIMIT,
  routeMessage,
} from './room-protocol.js';

function join(state, socketId, clientId, role, extra = {}) {
  return joinRoom(state, { socketId, clientId, role, ...extra });
}

function sent(actions) {
  return actions.filter((action) => action.kind === 'send').map((action) => action.message);
}

function hostAndGuest() {
  const state = createRoomState();
  let result = join(state, 's-host', 'client0001', 'host');
  result = join(result.state, 's-guest', 'client0002', 'guest');
  return result.state;
}

test('a host can join and the guest triggers peer-joined with replaced:false', () => {
  const state = createRoomState();
  const hostJoin = join(state, 's-host', 'client0001', 'host');
  assert.equal(hostJoin.actions.length, 0);
  assert.equal(peerCount(hostJoin.state), 1);

  const guestJoin = join(hostJoin.state, 's-guest', 'client0002', 'guest');
  const messages = sent(guestJoin.actions);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'peer-joined');
  assert.equal(messages[0].clientId, 'client0002');
  assert.equal(messages[0].replaced, false);
  assert.equal(messages[0].peerCount, 2);
  assert.equal(peerCount(guestJoin.state), MAX_PEERS);
});

test('a third peer gets room-full 4001 and is not added', () => {
  const state = hostAndGuest();
  const third = join(state, 's-third', 'client0003', 'guest');
  const messages = sent(third.actions);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'room-full');
  assert.equal(messages[0].code, '4001');
  assert.deepEqual(
    third.actions.filter((action) => action.kind === 'close'),
    [{ kind: 'close', socketId: 's-third', code: '4001' }],
  );
  assert.equal(peerCount(third.state), 2);
});

test('a repeated clientId replaces the old socket with 4006 instead of room-full', () => {
  const state = createRoomState();
  let result = join(state, 's-old', 'client0001', 'host');
  result = join(result.state, 's-guest', 'client0002', 'guest');

  const reload = join(result.state, 's-new', 'client0001', 'host');
  const kinds = reload.actions.map((action) => action.kind);
  assert.deepEqual(kinds, ['send', 'close']);
  assert.deepEqual(reload.actions[0].message, { type: 'bye' });
  assert.equal(reload.actions[0].socketId, 's-old');
  assert.deepEqual(reload.actions[1], { kind: 'close', socketId: 's-old', code: '4006' });
  assert.equal(peerCount(reload.state), 2, 'the replacement does not fill the room');
});

test('peer-joined.replaced is true when the reload kicked the guest', () => {
  const state = createRoomState();
  let result = join(state, 's-host', 'client0001', 'host');
  result = join(result.state, 's-old-guest', 'client0002', 'guest');
  const reload = join(result.state, 's-new-guest', 'client0002', 'guest');

  const peerJoined = sent(reload.actions).find((message) => message.type === 'peer-joined');
  assert.ok(peerJoined);
  assert.equal(peerJoined.replaced, true);
  assert.equal(peerJoined.clientId, 'client0002');
});

test('a replaced socket close does not emit a late peer-left', () => {
  const state = createRoomState();
  let result = join(state, 's-host', 'client0001', 'host');
  result = join(result.state, 's-old-guest', 'client0002', 'guest');
  result = join(result.state, 's-new-guest', 'client0002', 'guest');

  const lateClose = leaveRoom(result.state, 's-old-guest');
  assert.deepEqual(lateClose.actions, []);
  assert.equal(peerCount(lateClose.state), 2);
});

test('a normal leave notifies the other open socket once', () => {
  const state = hostAndGuest();

  const first = leaveRoom(state, 's-guest');
  assert.equal(first.actions.length, 1);
  assert.deepEqual(first.actions[0].message, {
    type: 'peer-left',
    role: 'guest',
    clientId: 'client0002',
  });
  assert.equal(first.actions[0].socketId, 's-host');

  // A duplicate close for the same socket stays silent.
  const second = leaveRoom(first.state, 's-guest');
  assert.deepEqual(second.actions, []);
});

test('messages are routed to the other open socket only', () => {
  const state = hostAndGuest();
  const offer = { type: 'offer', blob: { v: 1, role: 'host', gameId: 'g', sdp: 'v=0' } };

  const toGuest = routeMessage(state, 's-host', offer, { now: 0 });
  assert.equal(toGuest.delivered, true);
  assert.equal(toGuest.actions[0].socketId, 's-guest');
  assert.deepEqual(toGuest.actions[0].message, offer);

  const fromGuest = routeMessage(toGuest.state, 's-guest', { type: 'bye' }, { now: 0 });
  assert.equal(fromGuest.delivered, true);
  assert.equal(fromGuest.actions[0].socketId, 's-host');

  // Unknown sockets deliver nothing.
  const ghost = routeMessage(fromGuest.state, 's-ghost', offer, { now: 0 });
  assert.equal(ghost.delivered, false);
  assert.deepEqual(ghost.actions, []);
});

test('the rate limit is a 60-per-10s sliding window', () => {
  assert.equal(RATE_LIMIT, 60);
  let timestamps = [];
  for (let i = 0; i < 60; i++) {
    const result = checkRate(timestamps, i);
    assert.equal(result.allowed, true, `message ${i}`);
    timestamps = result.timestamps;
  }
  const rejected = checkRate(timestamps, 59);
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.timestamps.length, 60, 'a rejected message is not counted');

  // Once the window slides past, the socket is allowed again.
  assert.equal(checkRate(timestamps, 10_001).allowed, true);
});

test('the 61st message in 10 s closes with 4003 but is not fatal to the room', () => {
  const state = hostAndGuest();
  let result = { state, actions: [] };
  for (let i = 0; i < 60; i++) {
    result = routeMessage(result.state, 's-host', { type: 'bye' }, { now: i });
    assert.equal(result.delivered, true, `message ${i}`);
  }

  const overLimit = routeMessage(result.state, 's-host', { type: 'bye' }, { now: 60 });
  assert.equal(overLimit.delivered, false);
  const error = sent(overLimit.actions).find((message) => message.type === 'error');
  assert.equal(error.code, '4003');
  assert.deepEqual(
    overLimit.actions.filter((action) => action.kind === 'close'),
    [{ kind: 'close', socketId: 's-host', code: '4003' }],
  );
  // Rate limiting one socket leaves the other peer in the room.
  assert.equal(peerCount(overLimit.state), 2);
});

test('a candidate batch counts as one message for the rate limit', () => {
  const state = hostAndGuest();
  const batch = { type: 'candidate', candidates: new Array(20).fill('c'), ufrag: 'u1' };
  const result = routeMessage(state, 's-host', batch, { now: 0 });
  assert.equal(result.delivered, true);
  assert.equal(result.state.sockets.find((socket) => socket.id === 's-host').timestamps.length, 1);
});

test('room expiry notifies and closes both sockets and refuses later joins', () => {
  const state = hostAndGuest();
  const expired = expireRoom(state);
  assert.equal(expired.state.expired, true);

  const messages = sent(expired.actions);
  assert.equal(messages.length, 2);
  for (const message of messages) {
    assert.equal(message.type, 'room-expired');
    assert.equal(message.code, '4004');
  }
  const closes = expired.actions.filter((action) => action.kind === 'close');
  assert.equal(closes.length, 2);
  assert.deepEqual(closes.map((action) => action.code), ['4004', '4004']);

  const late = join(expired.state, 's-late', 'client0009', 'guest');
  assert.equal(peerCount(late.state), 0);
  assert.ok(sent(late.actions).some((message) => message.type === 'room-expired'));
});

// --- S6: reload race, tab duplicate, terminal codes ------------------------

test('a replaced guest socket can no longer relay messages after the reload', () => {
  const state = createRoomState();
  let result = join(state, 's-host', 'client0001', 'host');
  result = join(result.state, 's-old-guest', 'client0002', 'guest');
  result = join(result.state, 's-new-guest', 'client0002', 'guest');

  // The stale socket must not leak an offer/answer into the new generation and
  // must not consume its rate-limit budget for a message that never travels.
  const stale = routeMessage(result.state, 's-old-guest', { type: 'bye' }, { now: 0 });
  assert.equal(stale.delivered, false);
  assert.deepEqual(stale.actions, []);
  const staleSocket = stale.state.sockets.find((socket) => socket.id === 's-old-guest');
  assert.deepEqual(staleSocket.timestamps, []);
});

test('after a guest reload the new guest routes to the host', () => {
  const state = createRoomState();
  let result = join(state, 's-host', 'client0001', 'host');
  result = join(result.state, 's-old-guest', 'client0002', 'guest');
  result = join(result.state, 's-new-guest', 'client0002', 'guest');

  const batch = { type: 'candidate', candidates: ['c1'], ufrag: 'u2' };
  const routed = routeMessage(result.state, 's-new-guest', batch, { now: 0 });
  assert.equal(routed.delivered, true);
  assert.equal(routed.actions[0].socketId, 's-host');
  assert.deepEqual(routed.actions[0].message, batch);
});

test('a host tab duplicate replaces the host and leaves the guest untouched', () => {
  const state = hostAndGuest();
  const duplicate = join(state, 's-host-2', 'client0001', 'host');

  // Kicked host: `bye` + 4006, and no `peer-joined`/`peer-left` for the guest.
  assert.deepEqual(sent(duplicate.actions), [{ type: 'bye' }]);
  assert.deepEqual(
    duplicate.actions.filter((action) => action.kind === 'close'),
    [{ kind: 'close', socketId: 's-host', code: '4006' }],
  );
  assert.equal(peerCount(duplicate.state), 2);

  // The duplicate socket owns the room now and still relays to the guest.
  const routed = routeMessage(duplicate.state, 's-host-2', { type: 'bye' }, { now: 0 });
  assert.equal(routed.delivered, true);
  assert.equal(routed.actions[0].socketId, 's-guest');
});

test('the replaced host closing late emits no peer-left', () => {
  const state = hostAndGuest();
  const duplicate = join(state, 's-host-2', 'client0001', 'host');

  const lateClose = leaveRoom(duplicate.state, 's-host');
  assert.deepEqual(lateClose.actions, []);
  assert.equal(peerCount(lateClose.state), 2);
});

test('room expiry wins over a replacement join of the same clientId', () => {
  const state = hostAndGuest();
  const expired = expireRoom(state);

  const late = join(expired.state, 's-host-2', 'client0001', 'host');
  // Terminal 4004, not 4006: no `bye` to the old socket, no replacement.
  assert.deepEqual(
    late.actions.filter((action) => action.kind === 'send').map((action) => action.message.type),
    ['room-expired'],
  );
  assert.equal(sent(late.actions)[0].code, '4004');
  assert.deepEqual(
    late.actions.filter((action) => action.kind === 'close'),
    [{ kind: 'close', socketId: 's-host-2', code: '4004' }],
  );
  assert.equal(peerCount(late.state), 0);
});

test('an invalid role is refused with 4005', () => {
  const state = createRoomState();
  const result = join(state, 's-bad', 'client0001', 'spectator');
  assert.deepEqual(result.actions, [{ kind: 'close', socketId: 's-bad', code: '4005' }]);
  assert.equal(peerCount(result.state), 0);
});
