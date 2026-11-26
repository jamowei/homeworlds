import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createRoomId,
  decodeSignal,
  encodeSignal,
  isTerminalCode,
  isValidClientId,
  isValidRoomId,
  isWithinSizeLimit,
  MAX_MESSAGE_BYTES,
  validateSignalMessage,
} from './protocol.js';

const ROOM = 'AAAAAAAAAAAAAAAAAAAAAA'; // 22 chars, 16 decoded bytes

const HOST_BLOB = {
  v: 1,
  role: 'host',
  gameId: 'game-42',
  sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n',
};

const GUEST_BLOB = { ...HOST_BLOB, role: 'guest' };

test('createRoomId always yields exactly 22 base64url characters', () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const id = createRoomId();
    assert.equal(id.length, 22);
    assert.match(id, /^[A-Za-z0-9_-]{22}$/u);
    assert.ok(isValidRoomId(id));
    seen.add(id);
  }
  assert.ok(seen.size > 1, 'ids must not repeat');
});

test('isValidRoomId accepts 22-64 chars with at least 16 decoded bytes', () => {
  assert.equal(isValidRoomId(ROOM), true);
  assert.equal(isValidRoomId('A'.repeat(64)), true);
  // Correct alphabet and length, but only 15 decoded bytes.
  assert.equal(isValidRoomId('A'.repeat(20)), false);
  // Too short, too long, wrong alphabet, wrong type.
  assert.equal(isValidRoomId('A'.repeat(21)), false);
  assert.equal(isValidRoomId('A'.repeat(65)), false);
  assert.equal(isValidRoomId(`${ROOM.slice(0, 21)}+`), false);
  assert.equal(isValidRoomId(ROOM.replace('A', ' ')), false);
  assert.equal(isValidRoomId(null), false);
  assert.equal(isValidRoomId(42), false);
});

test('isValidClientId enforces 8-64 base64url characters', () => {
  assert.equal(isValidClientId('client0001'), true);
  assert.equal(isValidClientId('A'.repeat(64)), true);
  assert.equal(isValidClientId('short'), false);
  assert.equal(isValidClientId('A'.repeat(65)), false);
  assert.equal(isValidClientId('client 01'), false);
  assert.equal(isValidClientId(undefined), false);
});

test('encodeSignal/decodeSignal round-trip and reject non-objects', () => {
  const message = { type: 'bye' };
  assert.deepEqual(decodeSignal(encodeSignal(message)), message);

  assert.equal(decodeSignal('not json'), null);
  assert.equal(decodeSignal('[1,2,3]'), null);
  assert.equal(decodeSignal('"text"'), null);
  assert.equal(decodeSignal('null'), null);
  assert.equal(decodeSignal(7), null);
});

test('size limit is measured in UTF-8 bytes and capped at 64 KB', () => {
  assert.equal(isWithinSizeLimit('x'.repeat(MAX_MESSAGE_BYTES)), true);
  assert.equal(isWithinSizeLimit('x'.repeat(MAX_MESSAGE_BYTES + 1)), false);
  // 40 000 three-byte characters exceed 64 KB even though length is smaller.
  assert.equal(isWithinSizeLimit('ä'.repeat(40_000)), false);
  assert.equal(isWithinSizeLimit(42), false);
});

test('unknown types are dropped without a close code', () => {
  const verdict = validateSignalMessage({ type: 'poke' }, { role: 'host' });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, null);
});

test('board and server types from a client are protocol errors', () => {
  for (const type of ['move', 'flip', 'sync', 'hello', 'welcome', 'peer-joined', 'peer-left']) {
    const verdict = validateSignalMessage({ type }, { role: 'host' });
    assert.equal(verdict.ok, false, type);
    assert.equal(verdict.code, '4005', type);
  }
});

test('roles decide who may offer and who may answer', () => {
  assert.equal(validateSignalMessage({ type: 'offer', blob: HOST_BLOB }, { role: 'guest' }).code, '4005');
  assert.equal(validateSignalMessage({ type: 'answer', blob: GUEST_BLOB }, { role: 'host' }).code, '4005');

  const offer = validateSignalMessage({ type: 'offer', blob: HOST_BLOB }, { role: 'host' });
  assert.equal(offer.ok, true);
  assert.equal(offer.type, 'offer');

  const answer = validateSignalMessage({ type: 'answer', blob: GUEST_BLOB }, { role: 'guest' });
  assert.equal(answer.ok, true);
  assert.equal(answer.type, 'answer');
});

test('offer and answer require the full blob envelope', () => {
  const cases = [
    undefined,
    null,
    'sdp-only',
    { v: 1, role: 'host', gameId: 'g' }, // no sdp
    { v: 1, role: 'host', sdp: 'v=0' }, // no gameId
    { v: 2, role: 'host', gameId: 'g', sdp: 'v=0' }, // wrong version
    { v: 1, role: 'host', gameId: '', sdp: 'v=0' },
  ];
  for (const blob of cases) {
    const verdict = validateSignalMessage({ type: 'offer', blob }, { role: 'host' });
    assert.equal(verdict.ok, false, JSON.stringify(blob));
    assert.equal(verdict.code, '4002', JSON.stringify(blob));
  }
});

test('candidate batches require an array and a mandatory ufrag', () => {
  const ok = validateSignalMessage(
    { type: 'candidate', candidates: [{ candidate: 'candidate:1 1 udp 1 1.2.3.4 1 typ host' }], ufrag: 'u1' },
    { role: 'guest' },
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.payload.ufrag, 'u1');
  assert.equal(ok.payload.candidates.length, 1);

  // Empty array is the end marker and stays valid.
  const end = validateSignalMessage({ type: 'candidate', candidates: [], ufrag: 'u1' }, { role: 'guest' });
  assert.equal(end.ok, true);
  assert.deepEqual(end.payload.candidates, []);

  const missingUfrag = validateSignalMessage({ type: 'candidate', candidates: [] }, { role: 'guest' });
  assert.equal(missingUfrag.ok, false);
  assert.equal(missingUfrag.code, '4002');

  const notArray = validateSignalMessage({ type: 'candidate', candidates: 'x', ufrag: 'u1' }, { role: 'guest' });
  assert.equal(notArray.code, '4002');
});

test('malformed envelopes are 4002, bad roles are 4005', () => {
  assert.equal(validateSignalMessage(null, { role: 'host' }).code, '4002');
  assert.equal(validateSignalMessage([], { role: 'host' }).code, '4002');
  assert.equal(validateSignalMessage({}, { role: 'host' }).code, '4002');
  assert.equal(validateSignalMessage({ type: 7 }, { role: 'host' }).code, '4002');
  assert.equal(validateSignalMessage({ type: 'bye' }, { role: 'nobody' }).code, '4005');
  assert.equal(validateSignalMessage({ type: 'bye' }).code, '4005');
});

test('bye needs no payload and terminal codes are classified', () => {
  assert.equal(validateSignalMessage({ type: 'bye' }, { role: 'guest' }).ok, true);
  for (const code of ['4000', '4001', '4004', '4005', '4006']) {
    assert.equal(isTerminalCode(code), true, code);
  }
  for (const code of ['4002', '4003']) {
    assert.equal(isTerminalCode(code), false, code);
  }
});
