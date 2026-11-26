import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createIceQueue, parseUfrag } from './ice-queue.js';

const candidate = (id) => ({ candidate: `candidate:${id} 1 udp 1 10.0.0.${id} 5000 typ host`, sdpMid: '0', sdpMLineIndex: 0 });

test('parseUfrag reads the ufrag line of an SDP', () => {
  assert.equal(parseUfrag('v=0\r\na=ice-ufrag:abc123\r\n'), 'abc123');
  assert.equal(parseUfrag('v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=ice-ufrag:zzz\r\n'), 'zzz');
  assert.equal(parseUfrag('v=0\r\n'), null);
  assert.equal(parseUfrag(null), null);
});

test('a candidate before the remote description is buffered and released in order', () => {
  const queue = createIceQueue();
  const first = queue.add([candidate(1), candidate(2)], 'ufrag-a');
  assert.equal(first.accepted, true);
  assert.equal(first.buffered, true);
  assert.deepEqual(first.candidates, []);
  assert.equal(queue.pendingCount(), 2);

  queue.add([candidate(3)], 'ufrag-a');
  const released = queue.setRemoteUfrag('ufrag-a');
  assert.deepEqual(
    released.map((entry) => entry.candidate.match(/candidate:(\d+)/)[1]),
    ['1', '2', '3'],
  );
  assert.equal(queue.pendingCount(), 0);
});

test('a candidate after the remote description is applied immediately', () => {
  const queue = createIceQueue();
  queue.setRemoteUfrag('ufrag-a');
  const result = queue.add([candidate(1)], 'ufrag-a');
  assert.equal(result.accepted, true);
  assert.equal(result.buffered, false);
  assert.deepEqual(result.candidates, [candidate(1)]);
});

test('the empty batch is the end marker and closes the generation', () => {
  const queue = createIceQueue();
  queue.setRemoteUfrag('ufrag-a');
  const ended = queue.add([], 'ufrag-a');
  assert.equal(ended.accepted, true);
  assert.equal(ended.ended, true);
  assert.equal(queue.isEnded(), true);
  const late = queue.add([candidate(1)], 'ufrag-a');
  assert.equal(late.accepted, false);
  assert.equal(late.reason, 'ended');
});

test('duplicate candidates are dropped', () => {
  const queue = createIceQueue();
  queue.setRemoteUfrag('ufrag-a');
  assert.equal(queue.add([candidate(1), candidate(1)], 'ufrag-a').candidates.length, 1);
  assert.equal(queue.add([candidate(1)], 'ufrag-a').candidates.length, 0);
  assert.equal(queue.add([candidate(2)], 'ufrag-a').candidates.length, 1);

  const bufferedQueue = createIceQueue();
  bufferedQueue.add([candidate(1)], 'ufrag-b');
  bufferedQueue.add([candidate(1), candidate(2)], 'ufrag-b');
  assert.equal(bufferedQueue.setRemoteUfrag('ufrag-b').length, 2);
});

test('reset clears the queue so old-generation candidates cannot leak', () => {
  const queue = createIceQueue();
  queue.add([candidate(1)], 'ufrag-a');
  const before = queue.generation();
  queue.reset();
  assert.equal(queue.pendingCount(), 0);
  assert.equal(queue.remoteUfrag(), null);
  assert.equal(queue.generation(), before + 1);
  assert.deepEqual(queue.setRemoteUfrag('ufrag-b'), []);
  assert.equal(queue.add([candidate(2)], 'ufrag-a').accepted, false);
});

test('a batch with a stale ufrag is dropped, a batch with the current ufrag is accepted', () => {
  const queue = createIceQueue();
  queue.setRemoteUfrag('ufrag-new');
  const stale = queue.add([candidate(1)], 'ufrag-old');
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'stale-ufrag');
  const current = queue.add([candidate(2)], 'ufrag-new');
  assert.equal(current.accepted, true);
  assert.equal(current.candidates.length, 1);
});

test('switching the remote ufrag drops the buffered old generation', () => {
  const queue = createIceQueue();
  queue.add([candidate(1)], 'ufrag-old');
  queue.add([candidate(2)], 'ufrag-new');
  const released = queue.setRemoteUfrag('ufrag-new');
  assert.deepEqual(released.map((entry) => entry.candidate.match(/candidate:(\d+)/)[1]), ['2']);
  assert.equal(queue.add([candidate(1)], 'ufrag-old').accepted, false);
});

test('a batch without ufrag is rejected', () => {
  const queue = createIceQueue();
  const result = queue.add([candidate(1)], '');
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'missing-ufrag');
});
