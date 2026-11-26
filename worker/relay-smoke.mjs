// worker/relay-smoke.mjs
//
// Local relay smoke for the signalling worker (plan §13 "Lokaler Worker-Test").
// Two Node clients (Node 26 ships a global WebSocket, so no dependency) drive
// the real `wrangler dev` instance at the URL passed as argv.
//
//   node relay-smoke.mjs ws://localhost:8787/signal [--allow-missing-origin]
//                        [--origin=http://localhost:8000]
//
// `--allow-missing-origin` must match the worker: with `ALLOW_MISSING_ORIGIN=1`
// a client without `Origin` is accepted, otherwise it is rejected with HTTP 403.
//
// Output: one `ok` line per checked case. No SDP/Candidate content, no room id
// and no client id are printed — only message types, error codes and close
// codes. Never name this file `*.test.js`/`*-test.mjs`: `node --test` would
// pick it up.
//
// `npm test` at the repo root must not collect this file.

import http from 'node:http';
import { createRoomId } from '../signalling/protocol.js';

const DEFAULT_ALLOWED_ORIGIN = 'http://localhost:8000';
const WAIT_MS = 8000;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
const positional = argv.filter((arg) => !arg.startsWith('--'));
const target = positional[0];
if (!target) {
  console.error('usage: node relay-smoke.mjs ws://localhost:8787/signal [--allow-missing-origin] [--origin=<url>]');
  process.exit(2);
}

const allowMissingOrigin = flags.has('--allow-missing-origin');
const allowedOrigin =
  [...flags].find((flag) => flag.startsWith('--origin='))?.slice('--origin='.length) ??
  DEFAULT_ALLOWED_ORIGIN;

const targetUrl = new URL(target);
const httpBase = `${targetUrl.protocol === 'wss:' ? 'https:' : 'http:'}//${targetUrl.host}`;
const signalPath = targetUrl.pathname;

class Client {
  constructor({ room, role, clientId }) {
    const url = `${target}?room=${encodeURIComponent(room)}&client=${encodeURIComponent(clientId)}&role=${role}`;
    this.role = role;
    this.clientId = clientId;
    this.messages = [];
    this.waiters = [];
    this.closed = null;
    this.closeWaiters = [];
    this.socket = new WebSocket(url);

    this.opened = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', () => resolve());
      this.socket.addEventListener('error', () => reject(new Error('websocket error before open')));
    });
    this.opened.catch(() => {}); // an awaited rejection is handled below

    this.socket.addEventListener('message', (event) => this.push(event.data));
    this.socket.addEventListener('close', (event) => {
      this.closed = { code: event.code, reason: event.reason };
      for (const waiter of this.closeWaiters.splice(0)) waiter(this.closed);
    });
  }

  push(data) {
    let message;
    try {
      message = JSON.parse(typeof data === 'string' ? data : String(data));
    } catch {
      message = { type: '__raw__', raw: String(data) };
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.type !== message.type) continue;
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve(message);
      return;
    }
    this.messages.push(message);
  }

  waitFor(type, timeoutMs = WAIT_MS) {
    const index = this.messages.findIndex((message) => message.type === type);
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);

    return new Promise((resolve, reject) => {
      const waiter = { type, done: false };
      waiter.resolve = (message) => {
        if (waiter.done) return;
        waiter.done = true;
        clearTimeout(waiter.timer);
        resolve(message);
      };
      waiter.timer = setTimeout(() => {
        if (waiter.done) return;
        waiter.done = true;
        const position = this.waiters.indexOf(waiter);
        if (position >= 0) this.waiters.splice(position, 1);
        reject(new Error(`timeout waiting for "${type}"`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  waitClosed(timeoutMs = WAIT_MS) {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for close')), timeoutMs);
      this.closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  // Fails the case when one of `types` arrives within `ms` (used for the
  // "no peer-left on a replaced socket" checks).
  async expectNo(types, ms = 400) {
    await sleep(ms);
    const found = this.messages.find((message) => types.includes(message.type));
    if (found) throw new Error(`unexpected "${found.type}"`);
  }

  sendRaw(text) {
    this.socket.send(text);
  }

  send(message) {
    this.socket.send(JSON.stringify(message));
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // already closed
    }
  }
}

const cases = [];
function testCase(name, fn) {
  cases.push({ name, fn });
}

let tracked = [];
async function connect({ room, role, clientId }) {
  const client = new Client({ room, role, clientId });
  tracked.push(client);
  await client.opened;
  return client;
}

function clientIdFor(room, label, suffix = '') {
  return `${label}${room.slice(0, 10)}${suffix}`.replace(/[^A-Za-z0-9_-]/gu, '');
}

function fullBlob(role) {
  // Shape only: createAnswer()/acceptAnswer() need {v, role, gameId, sdp}.
  return { v: 1, role, gameId: 'smoke-game', sdp: `v=0 smoke ${role}` };
}

async function startPair(room) {
  const host = await connect({ room, role: 'host', clientId: clientIdFor(room, 'host') });
  await host.waitFor('welcome');
  const guest = await connect({ room, role: 'guest', clientId: clientIdFor(room, 'guest') });
  await guest.waitFor('welcome');
  // Drain the first peer-joined so later cases see only their own event.
  await host.waitFor('peer-joined');
  return { host, guest };
}

// --- cases ----------------------------------------------------------------

testCase('relay: offer/answer/candidate arrive at the other peer', async () => {
  const room = createRoomId();
  const { host, guest } = await startPair(room);

  host.send({ type: 'offer', blob: fullBlob('host') });
  await guest.waitFor('offer');

  guest.send({ type: 'answer', blob: fullBlob('guest') });
  await host.waitFor('answer');

  host.send({ type: 'candidate', candidates: [{ candidate: 'candidate:1 1 udp 1 127.0.0.1 1 typ host' }], ufrag: 'ufrag-a' });
  await guest.waitFor('candidate');

  guest.send({ type: 'candidate', candidates: [], ufrag: 'ufrag-b' });
  await host.waitFor('candidate');
});

testCase('peer-joined: replaced:false on the first guest join', async () => {
  const room = createRoomId();
  const host = await connect({ room, role: 'host', clientId: clientIdFor(room, 'host') });
  await host.waitFor('welcome');
  await connect({ room, role: 'guest', clientId: clientIdFor(room, 'guest') });
  const joined = await host.waitFor('peer-joined');
  assert(joined.replaced === false, `replaced was ${String(joined.replaced)}`);
});

testCase('room-full: third client gets 4001', async () => {
  const room = createRoomId();
  await startPair(room);
  const third = await connect({ room, role: 'guest', clientId: clientIdFor(room, 'third') });
  await third.waitFor('room-full');
  const closed = await third.waitClosed();
  assert(closed.code === 4001, `close code ${closed.code}`);
});

testCase('replaced: same clientId gets 4006, no peer-left on the new socket, peer-joined.replaced:true', async () => {
  const room = createRoomId();
  const host = await connect({ room, role: 'host', clientId: clientIdFor(room, 'host') });
  await host.waitFor('welcome');

  // Fresh guest join -> replaced:false.
  const firstId = clientIdFor(room, 'reload');
  const first = await connect({ room, role: 'guest', clientId: firstId });
  await first.waitFor('welcome');
  const fresh = await host.waitFor('peer-joined');
  assert(fresh.replaced === false, `fresh join reported replaced:${String(fresh.replaced)}`);

  // Same clientId again (guest reload) -> replaced:true and 4006 for the old
  // socket. The old socket's late close must not produce a peer-left.
  const replacement = await connect({ room, role: 'guest', clientId: firstId });
  await replacement.waitFor('welcome');
  const rejoined = await host.waitFor('peer-joined');
  assert(rejoined.replaced === true, `replacement reported replaced:${String(rejoined.replaced)}`);
  await first.waitFor('bye');
  // Local dev delivers the close frame with the hibernation tick, so allow the
  // full hibernation interval here.
  const closed = await first.waitClosed(20_000);
  assert(closed.code === 4006, `close code ${closed.code}`);
  await host.expectNo(['peer-left']);
  await replacement.expectNo(['peer-left']);
});

testCase('replaced: host duplicate gets bye + 4006 and the new host stays', async () => {
  const room = createRoomId();
  const host = await connect({ room, role: 'host', clientId: clientIdFor(room, 'host') });
  await host.waitFor('welcome');
  const guest = await connect({ room, role: 'guest', clientId: clientIdFor(room, 'guest') });
  await guest.waitFor('welcome');
  await host.waitFor('peer-joined');

  const duplicate = await connect({ room, role: 'host', clientId: clientIdFor(room, 'host') });
  await duplicate.waitFor('welcome');
  await host.waitFor('bye');
  const closed = await host.waitClosed(20_000);
  assert(closed.code === 4006, `close code ${closed.code}`);
  await duplicate.expectNo(['peer-left']);
});

testCase('4002: non-JSON closes, the same clientId rejoins', async () => {
  const room = createRoomId();
  const { guest } = await startPair(room);

  guest.sendRaw('this is not json');
  const error = await guest.waitFor('error');
  assert(error.code === '4002', `error code ${error.code}`);
  assert((await guest.waitClosed()).code === 4002, 'close code');

  const rejoin = await connect({ room, role: 'guest', clientId: clientIdFor(room, 'guest') });
  await rejoin.waitFor('welcome');
});

testCase('4002: message over 64 KB closes, the same clientId rejoins', async () => {
  const room = createRoomId();
  const { host } = await startPair(room);

  host.send({ type: 'candidate', candidates: [], ufrag: 'x'.repeat(70 * 1024) });
  const error = await host.waitFor('error');
  assert(error.code === '4002', `error code ${error.code}`);
  assert((await host.waitClosed()).code === 4002, 'close code');

  const rejoin = await connect({ room, role: 'host', clientId: clientIdFor(room, 'host') });
  await rejoin.waitFor('welcome');
});

testCase('unknown type: dropped without a close, relaying still works', async () => {
  const room = createRoomId();
  const { host, guest } = await startPair(room);

  host.send({ type: 'definitely-not-a-signal-type' });
  await host.expectNo(['error', 'bye']);
  assert(host.closed === null, 'host was closed');

  host.send({ type: 'candidate', candidates: [], ufrag: 'ufrag-after-unknown' });
  const candidate = await guest.waitFor('candidate');
  assert(candidate.ufrag === 'ufrag-after-unknown', 'relay after unknown type broke');
});

testCase('4005: offer from the guest is terminal', async () => {
  const room = createRoomId();
  const { guest } = await startPair(room);

  guest.send({ type: 'offer', blob: fullBlob('host') });
  const error = await guest.waitFor('error');
  assert(error.code === '4005', `error code ${error.code}`);
  assert((await guest.waitClosed()).code === 4005, 'close code');
});

testCase('4003: 61st message in 10 s closes the socket', async () => {
  const room = createRoomId();
  const { host } = await startPair(room);

  for (let i = 0; i < 61; i += 1) {
    host.send({ type: 'candidate', candidates: [], ufrag: 'ufrag-rate' });
  }
  const error = await host.waitFor('error');
  assert(error.code === '4003', `error code ${error.code}`);
  assert((await host.waitClosed()).code === 4003, 'close code');
});

// --- http probes (health + origin) ---------------------------------------

testCase('health: 200 without Origin', async () => {
  const response = await probe(`${httpBase}/health`, {});
  assert(response.status === 200, `status ${response.status}`);
});

testCase('origin: allowed Origin reaches the upgrade', async () => {
  const room = createRoomId();
  const response = await probe(`${httpBase}${signalPath}?room=${room}&client=originok01&role=host`, {
    Origin: allowedOrigin,
    ...upgradeHeaders(),
  });
  assert(response.upgraded || response.status === 101, `status ${response.status} ${response.body ?? ''}`);
});

testCase('origin: foreign Origin is HTTP 403 "origin not allowed" (not close 4000)', async () => {
  const response = await probe(`${httpBase}${signalPath}?room=${createRoomId()}&client=originevil&role=guest`, {
    Origin: 'https://evil.example',
    ...upgradeHeaders(),
  });
  assert(!response.upgraded, 'upgrade was accepted');
  assert(response.status === 403, `status ${response.status}`);
  assert(/origin not allowed/u.test(response.body ?? ''), `body ${response.body}`);
});

testCase(`origin: missing Origin is ${allowMissingOrigin ? 'accepted' : 'HTTP 403'}`, async () => {
  const response = await probe(`${httpBase}${signalPath}?room=${createRoomId()}&client=originmiss&role=host`, {
    ...upgradeHeaders(),
  });
  if (allowMissingOrigin) {
    assert(response.upgraded || response.status === 101, `status ${response.status} ${response.body ?? ''}`);
    return;
  }
  assert(!response.upgraded, 'upgrade was accepted');
  assert(response.status === 403, `status ${response.status}`);
  assert(/origin not allowed/u.test(response.body ?? ''), `body ${response.body}`);
});

testCase('parameters: an invalid room id is HTTP 400, not an origin hit', async () => {
  const response = await probe(`${httpBase}${signalPath}?room=tooshort&client=paramcheck1&role=host`, {
    Origin: allowedOrigin,
    ...upgradeHeaders(),
  });
  assert(!response.upgraded, 'upgrade was accepted');
  assert(response.status === 400, `status ${response.status}`);
});

// --- runner ---------------------------------------------------------------

function upgradeHeaders() {
  return {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
  };
}

function probe(url, headers) {
  return new Promise((resolve, reject) => {
    const urlObject = new URL(url);
    const request = http.request({
      method: 'GET',
      host: urlObject.hostname,
      port: urlObject.port,
      path: `${urlObject.pathname}${urlObject.search}`,
      headers,
    });
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode, upgraded: true });
    });
    request.on('response', (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => resolve({ status: response.statusCode, upgraded: false, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

function assert(condition, detail) {
  if (!condition) throw new Error(detail);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  let failures = 0;
  for (const { name, fn } of cases) {
    tracked = [];
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (error) {
      failures += 1;
      console.log(`FAIL ${name}: ${error.message}`);
    } finally {
      for (const client of tracked) client.close();
      await sleep(50);
    }
  }

  console.log(failures === 0 ? `smoke: ${cases.length} cases ok` : `smoke: ${failures}/${cases.length} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

run();
