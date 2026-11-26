import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createSignallingClient,
  MAX_BUFFERED_MESSAGES,
  BACKOFF_MS,
  MAX_RECONNECT_ATTEMPTS,
} from './signalling.js';

const ROOM_ID = 'A'.repeat(22);
const CLIENT_ID = 'client0001';

function createTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    runNext() {
      const first = pending.entries().next().value;
      if (!first) return null;
      const [id, item] = first;
      pending.delete(id);
      item.fn();
      return item.ms;
    },
    delay() {
      const first = pending.values().next().value;
      return first ? first.ms : null;
    },
    count() {
      return pending.size;
    },
  };
}

function makeHarness(overrides = {}) {
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closeCalls = [];
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      sockets.push(this);
    }

    send(data) {
      this.sent.push(data);
    }

    close(code, reason) {
      this.closeCalls.push({ code, reason });
      this.readyState = 3;
    }

    open() {
      this.readyState = 1;
      this.onopen?.({});
    }

    message(payload) {
      this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
    }

    serverClose(code, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }

    error(event = {}) {
      this.onerror?.(event);
    }
  }

  const timers = createTimers();
  const events = { statuses: [], messages: [], errors: [] };
  const client = createSignallingClient({
    url: 'wss://signal.example/signal',
    roomId: ROOM_ID,
    clientId: CLIENT_ID,
    role: 'host',
    WebSocket: FakeWebSocket,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onMessage: (message) => events.messages.push(message),
    onStatus: (status) => events.statuses.push(status),
    onError: (error) => events.errors.push(error),
    ...overrides,
  });
  return { client, sockets, timers, events };
}

test('the client builds the signalling URL and reports connecting then open', () => {
  const { client, sockets, events } = makeHarness();
  client.connect();
  assert.equal(sockets.length, 1);
  const url = new URL(sockets[0].url);
  assert.equal(url.searchParams.get('room'), ROOM_ID);
  assert.equal(url.searchParams.get('client'), CLIENT_ID);
  assert.equal(url.searchParams.get('role'), 'host');
  assert.deepEqual(events.statuses, ['connecting']);

  sockets[0].open();
  assert.deepEqual(events.statuses, ['connecting', 'open']);
  assert.equal(client.isOpen(), true);
  assert.equal(client.generation(), 1);
  client.close();
});

test('an existing query on the signal URL is preserved', () => {
  const { client, sockets } = makeHarness({ url: 'wss://signal.example/signal?debug=1' });
  client.connect();
  const url = new URL(sockets[0].url);
  assert.equal(url.searchParams.get('debug'), '1');
  assert.equal(url.searchParams.get('room'), ROOM_ID);
  client.close();
});

test('messages sent before open are buffered and flushed in order', () => {
  const { client, sockets } = makeHarness();
  client.connect();
  const offer = { type: 'offer', blob: { v: 1, role: 'host', gameId: 'g', sdp: 'v=0' } };
  const candidate = { type: 'candidate', candidates: [{ candidate: 'c' }], ufrag: 'u1' };

  assert.equal(client.send(offer), true);
  assert.equal(client.send(candidate), true);
  assert.equal(sockets[0].sent.length, 0);

  sockets[0].open();
  assert.equal(sockets[0].sent.length, 2);
  assert.deepEqual(JSON.parse(sockets[0].sent[0]), offer);
  assert.deepEqual(JSON.parse(sockets[0].sent[1]), candidate);
  client.close();
});

test('the 33rd buffered message reports an error and clears the buffer', () => {
  const { client, sockets, events } = makeHarness();
  client.connect();
  for (let i = 0; i < MAX_BUFFERED_MESSAGES; i += 1) {
    assert.equal(client.send({ type: 'bye', n: i }), true);
  }

  const offer = { type: 'offer', blob: { v: 1, role: 'host', gameId: 'g', sdp: 'v=0' } };
  assert.equal(client.send(offer), false);
  assert.equal(events.errors.length, 1);
  assert.equal(events.errors[0].code, 'buffer-overflow');

  sockets[0].open();
  assert.equal(sockets[0].sent.length, 0);
  client.close();
});

test('offer, answer and candidate are dropped while reconnecting', () => {
  const { client, sockets, timers, events } = makeHarness();
  client.connect();
  sockets[0].open();
  sockets[0].serverClose(1006, 'network');
  assert.equal(events.statuses.at(-1), 'reconnecting');
  assert.equal(timers.count(), 1);

  assert.equal(client.send({ type: 'offer', blob: {} }), false);
  assert.equal(client.send({ type: 'answer', blob: {} }), false);
  assert.equal(client.sendCandidates([], 'u1'), false);
  assert.equal(sockets[0].sent.length, 0);

  timers.runNext();
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.equal(client.generation(), 2);
  client.close();
});

test('generation counts every open and every local renegotiation', () => {
  const { client, sockets, timers } = makeHarness();
  client.connect();
  sockets[0].open();
  assert.equal(client.generation(), 1);
  assert.equal(client.beginRenegotiation(), 2);
  assert.equal(client.beginRenegotiation(), 3);

  sockets[0].serverClose(1006);
  timers.runNext();
  sockets[1].open();
  assert.equal(client.generation(), 4);
  client.close();
});

test('generation does not filter candidate batches', () => {
  const { client, sockets } = makeHarness();
  client.connect();
  sockets[0].open();
  client.beginRenegotiation();
  assert.equal(client.sendCandidates([{ candidate: 'c' }], 'u1'), true);
  assert.equal(sockets[0].sent.length, 1);
  assert.deepEqual(JSON.parse(sockets[0].sent[0]), {
    type: 'candidate',
    candidates: [{ candidate: 'c' }],
    ufrag: 'u1',
  });
  client.close();
});

test('backoff follows 1/2/4/8/15 s and stops after six attempts', () => {
  const { client, sockets, timers, events } = makeHarness();
  client.connect();
  sockets[0].open();

  const expected = [1000, 2000, 4000, 8000, 15000, 15000];
  for (const delay of expected) {
    sockets.at(-1).serverClose(1006);
    assert.equal(timers.delay(), delay);
    timers.runNext();
  }

  sockets.at(-1).serverClose(1006);
  assert.equal(timers.count(), 0);
  assert.equal(events.statuses.at(-1), 'failed');
  assert.equal(events.errors.at(-1).terminal, true);
  assert.equal(BACKOFF_MS.length, 5);
  assert.equal(MAX_RECONNECT_ATTEMPTS, 6);
  client.close();
});

test('terminal close codes stop the reconnect for good', () => {
  for (const code of [4000, 4001, 4004, 4005, 4006]) {
    const { client, sockets, timers, events } = makeHarness();
    client.connect();
    sockets[0].open();
    sockets[0].serverClose(code, 'terminal');
    assert.equal(timers.count(), 0, `code ${code} must not schedule a retry`);
    assert.equal(events.statuses.at(-1), 'failed', `code ${code} must fail`);
    assert.ok(events.errors.some((error) => error.code === String(code)), `code ${code}`);
    assert.equal(client.isOpen(), false);
    client.close();
  }
});

test('4002 and 4003 close the socket but still reconnect', () => {
  for (const code of [4002, 4003]) {
    const { client, sockets, timers, events } = makeHarness();
    client.connect();
    sockets[0].open();
    sockets[0].serverClose(code, 'retry');
    assert.equal(events.statuses.at(-1), 'reconnecting', `code ${code}`);
    assert.equal(timers.count(), 1, `code ${code}`);
    timers.runNext();
    assert.equal(sockets.length, 2, `code ${code}`);
    client.close();
  }
});

test('incoming messages are decoded and forwarded', () => {
  const { client, sockets, events } = makeHarness();
  client.connect();
  sockets[0].open();
  const welcome = { type: 'welcome', v: 1, peerCount: 2, role: 'host' };
  sockets[0].message(welcome);
  assert.deepEqual(events.messages, [welcome]);

  sockets[0].message('not json');
  assert.equal(events.errors.at(-1).code, 'invalid-message');
  assert.equal(events.statuses.at(-1), 'open');
  client.close();
});

test('an error message is reported once and the following close does not duplicate it', () => {
  const { client, sockets, timers, events } = makeHarness();
  client.connect();
  sockets[0].open();
  sockets[0].message({ type: 'error', code: '4003', message: 'slow down' });
  assert.equal(events.errors.length, 1);
  assert.equal(events.errors[0].code, '4003');
  assert.equal(events.messages.at(-1).type, 'error');

  sockets[0].serverClose(4003, 'slow down');
  assert.equal(events.errors.length, 1);
  assert.equal(events.statuses.at(-1), 'reconnecting');
  assert.equal(timers.count(), 1);
  client.close();
});

test('a terminal error message is kept as lastSignalError', () => {
  const { client, sockets, events } = makeHarness();
  client.connect();
  sockets[0].open();
  sockets[0].message({ type: 'error', code: '4004', message: 'expired' });
  sockets[0].serverClose(4004, 'expired');
  assert.equal(events.errors.length, 1);
  assert.equal(events.statuses.at(-1), 'failed');
  assert.equal(client.lastSignalError().code, '4004');
  assert.equal(client.lastSignalError().message, 'expired');
  client.close();
});

test('sendCandidates sends one candidate batch and an empty end marker immediately', () => {
  const { client, sockets } = makeHarness();
  client.connect();
  sockets[0].open();
  client.sendCandidates([{ candidate: 'a' }, { candidate: 'b' }], 'u1');
  client.sendCandidates([], 'u1');
  assert.equal(sockets[0].sent.length, 2);
  assert.deepEqual(JSON.parse(sockets[0].sent[0]), {
    type: 'candidate',
    candidates: [{ candidate: 'a' }, { candidate: 'b' }],
    ufrag: 'u1',
  });
  assert.deepEqual(JSON.parse(sockets[0].sent[1]), {
    type: 'candidate',
    candidates: [],
    ufrag: 'u1',
  });
  client.close();
});

test('close() closes the socket and never reconnects', () => {
  const { client, sockets, timers, events } = makeHarness();
  client.connect();
  sockets[0].open();
  client.close();
  assert.equal(events.statuses.at(-1), 'closed');
  assert.equal(sockets[0].closeCalls.length, 1);
  assert.equal(sockets[0].closeCalls[0].code, 1000);
  assert.equal(client.isOpen(), false);
  assert.equal(client.send({ type: 'bye' }), false);
  assert.equal(timers.count(), 0);
});

test('close() during backoff clears the pending timer', () => {
  const { client, sockets, timers, events } = makeHarness();
  client.connect();
  sockets[0].open();
  sockets[0].serverClose(1006);
  assert.equal(timers.count(), 1);
  client.close();
  assert.equal(timers.count(), 0);
  assert.equal(events.statuses.at(-1), 'closed');
  assert.equal(sockets.length, 1);
});

test('connect() is idempotent while connecting and while open', () => {
  const { client, sockets } = makeHarness();
  client.connect();
  client.connect();
  assert.equal(sockets.length, 1);
  sockets[0].open();
  client.connect();
  assert.equal(sockets.length, 1);
  client.close();
});

test('a clean close code 1000 is treated as closed, not as a reconnect', () => {
  const { client, sockets, timers, events } = makeHarness();
  client.connect();
  sockets[0].open();
  sockets[0].serverClose(1000, 'bye');
  assert.equal(events.statuses.at(-1), 'closed');
  assert.equal(timers.count(), 0);
  client.close();
});

test('a socket error is reported without changing the open status', () => {
  const { client, sockets, events } = makeHarness();
  client.connect();
  sockets[0].open();
  sockets[0].error({});
  assert.equal(events.errors.at(-1).code, null);
  assert.equal(events.statuses.at(-1), 'open');
  client.close();
});

test('the constructor validates its required arguments', () => {
  assert.throws(
    () => createSignallingClient({ url: '', roomId: ROOM_ID, clientId: CLIENT_ID, role: 'host' }),
    /url/,
  );
  assert.throws(
    () => createSignallingClient({ url: 'wss://x', roomId: ROOM_ID, clientId: CLIENT_ID, role: 'nobody' }),
    /role/,
  );
});
