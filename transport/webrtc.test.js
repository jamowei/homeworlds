import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { createWebRtcTransport, isWebRtcSupported, DEFAULT_ICE_SERVERS, meteredCredentialsUrl, turnEndpoint, mergeIceServers, fetchMeteredIceServers, candidateSummary, iceServerSummary, summariseConnectionStats, waitForIceGathering } from './webrtc.js';

test('the ICE configuration is STUN only (no TURN relay)', () => {
  for (const server of DEFAULT_ICE_SERVERS) {
    assert.ok(!String(server.urls).includes('turn:'), `${server.urls} must not be a TURN server`);
    assert.ok(String(server.urls).includes('stun:'));
  }
});

test('several independent STUN servers are offered, so one blocked provider is survivable', () => {
  const hosts = DEFAULT_ICE_SERVERS.map((server) => String(server.urls));
  assert.ok(hosts.length >= 3, `expected at least 3 STUN servers, got ${hosts.length}`);
  assert.ok(hosts.some((url) => url.includes('google')), 'keeps the original Google servers');
  assert.ok(hosts.some((url) => url.includes('cloudflare')), 'adds Cloudflare');
  assert.equal(new Set(hosts).size, hosts.length, 'no duplicate servers');
});

test('WebRTC is reported unsupported outside a browser', () => {
  assert.equal(isWebRtcSupported(), false);
});

test('creating an offer without WebRTC fails with a clear message', async () => {
  const transport = createWebRtcTransport({ role: 'host', gameId: 'g' });
  await assert.rejects(() => transport.createOffer(), /WebRTC/);
});

test('accepting an answer without an offer fails', async () => {
  const transport = createWebRtcTransport({ role: 'host', gameId: 'g' });
  await assert.rejects(() => transport.acceptAnswer({ sdp: {} }), /Angebot/);
});

test('an answer from a different game is rejected before it can merge two boards', async () => {
  const transport = createWebRtcTransport({ role: 'host', gameId: 'game-a' });
  await assert.rejects(
    () => transport.acceptAnswer({ role: 'guest', gameId: 'game-b', sdp: {} }),
    /anderen Partie/,
  );
  // Same game id reaches the normal "no offer" path, so the check is scoped.
  await assert.rejects(
    () => transport.acceptAnswer({ role: 'guest', gameId: 'game-a', sdp: {} }),
    /Angebot/,
  );
});

test('an invalid invite is rejected', async () => {
  const transport = createWebRtcTransport({ role: 'guest' });
  await assert.rejects(() => transport.createAnswer(null), /Ungültig|WebRTC/);
});

test('a transport is not connected before the handshake', () => {
  const transport = createWebRtcTransport({ role: 'host', gameId: 'g' });
  assert.equal(transport.isConnected(), false);
  assert.equal(transport.role, 'host');
  transport.close();
});

test('the Metered credentials URL is built from the domain and key', () => {
  assert.equal(
    meteredCredentialsUrl('myapp.metered.live', 'KEY123'),
    'https://myapp.metered.live/api/v1/turn/credentials?apiKey=KEY123',
  );
  assert.equal(
    meteredCredentialsUrl('https://myapp.metered.live/', 'KEY123'),
    'https://myapp.metered.live/api/v1/turn/credentials?apiKey=KEY123',
  );
  assert.equal(meteredCredentialsUrl('', 'KEY'), null, 'no domain');
  assert.equal(meteredCredentialsUrl('myapp.metered.live', ''), null, 'no key');
});

test('the TURN endpoint is derived from the signalling URL', () => {
  assert.equal(turnEndpoint('wss://signal.example.workers.dev/signal'), 'https://signal.example.workers.dev/turn');
  assert.equal(turnEndpoint('ws://localhost:8787/signal'), 'http://localhost:8787/turn');
  assert.equal(turnEndpoint('wss://host/anything?x=1'), 'https://host/turn', 'the path is replaced');
  assert.equal(turnEndpoint('  wss://host/signal  '), 'https://host/turn', 'whitespace is ignored');
  assert.equal(turnEndpoint(''), null, 'no signalling URL');
  assert.equal(turnEndpoint('https://host/signal'), null, 'not a websocket URL');
  assert.equal(turnEndpoint('not a url'), null, 'garbage');
});

test('fetching ICE servers uses the worker endpoint and never appends a key', async () => {
  const servers = [{ urls: 'turn:standard.relay.metered.ca:80', username: 'u', credential: 'p' }];
  const seen = [];
  const fakeFetch = async (url) => {
    seen.push(url);
    return { ok: true, json: async () => servers };
  };

  assert.deepEqual(await fetchMeteredIceServers({ endpoint: 'https://host/turn', fetchImpl: fakeFetch }), servers);
  assert.deepEqual(seen, ['https://host/turn'], 'the endpoint is requested verbatim');

  // The endpoint wins over a stray key, so a leftover key in turn.config.js
  // cannot silently route around the worker.
  assert.deepEqual(
    await fetchMeteredIceServers({ endpoint: 'https://host/turn', domain: 'd', apiKey: 'k', fetchImpl: fakeFetch }),
    servers,
  );
  assert.deepEqual(seen, ['https://host/turn', 'https://host/turn']);
});

test('merging ICE servers keeps the first list and drops duplicates and junk', () => {
  const merged = mergeIceServers(
    [{ urls: 'stun:stun.l.google.com:19302' }],
    [
      { urls: 'stun:stun.l.google.com:19302' }, // duplicate url: ignored
      { urls: 'stun:stun.relay.metered.ca:80' },
      { urls: 'turn:standard.relay.metered.ca:80', username: 'u', credential: 'p' },
      { urls: 123 }, // malformed: dropped
      null,
    ],
  );
  assert.deepEqual(merged, [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.relay.metered.ca:80' },
    { urls: 'turn:standard.relay.metered.ca:80', username: 'u', credential: 'p' },
  ]);
});

test('fetching Metered ICE servers returns the array, or null on any problem', async () => {
  const servers = [{ urls: 'turn:standard.relay.metered.ca:80', username: 'u', credential: 'p' }];
  const fakeFetch = (payload, ok = true) => async () => ({ ok, json: async () => payload });

  assert.deepEqual(
    await fetchMeteredIceServers({ domain: 'myapp.metered.live', apiKey: 'k', fetchImpl: fakeFetch(servers) }),
    servers,
  );
  assert.equal(await fetchMeteredIceServers({ domain: '', apiKey: 'k' }), null, 'incomplete config');
  assert.equal(
    await fetchMeteredIceServers({ domain: 'd', apiKey: 'k', fetchImpl: fakeFetch(servers, false) }),
    null,
    'non-ok response',
  );
  assert.equal(
    await fetchMeteredIceServers({ domain: 'd', apiKey: 'k', fetchImpl: fakeFetch({ not: 'an array' }) }),
    null,
    'malformed body',
  );
  assert.equal(
    await fetchMeteredIceServers({
      domain: 'd',
      apiKey: 'k',
      fetchImpl: async () => {
        throw new Error('network down');
      },
    }),
    null,
    'throwing fetch',
  );
});

test('a TURN failure is reported to onError, so a silent STUN fallback is visible', async () => {
  const reasons = [];
  const result = await fetchMeteredIceServers({
    domain: 'd',
    apiKey: 'k',
    fetchImpl: async () => ({ ok: false, status: 503 }),
    onError: (reason) => reasons.push(reason),
  });
  assert.equal(result, null);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /503/);
});

test('candidateSummary counts SDP candidates by type', () => {
  const sdp = [
    'v=0',
    'a=candidate:1 1 udp 1 10.0.0.1 5000 typ host generation 0',
    'a=candidate:2 1 udp 2 203.0.113.5 6000 typ srflx raddr 10.0.0.1 rport 5000',
    'a=candidate:3 1 udp 3 1.2.3.4 7000 typ relay raddr 0.0.0.0 rport 0',
    'a=candidate:4 1 tcp 4 1.2.3.4 443 typ relay raddr 0.0.0.0 rport 0',
  ].join('\r\n');
  const summary = candidateSummary(sdp);
  assert.equal(summary.count, 4);
  assert.deepEqual(summary.types, { host: 1, srflx: 1, relay: 2 });
  assert.deepEqual(summary.protocols.relay, ['udp', 'tcp']);
  assert.equal(summary.hasRelay, true);
  assert.equal(summary.hasReflexive, true);
  assert.equal(candidateSummary('').count, 0);
  assert.equal(candidateSummary('').hasReflexive, false);
});

test('iceServerSummary never exposes TURN credentials', () => {
  assert.deepEqual(
    iceServerSummary([
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'turn:relay.example:80', username: 'user', credential: 'secret' },
    ]),
    [
      { urls: 'stun:stun.l.google.com:19302', authenticated: false },
      { urls: 'turn:relay.example:80', authenticated: true },
    ],
  );
});

test('summariseConnectionStats recognises a direct and a relayed path', () => {
  const makeReport = (localType, remoteType) => {
    const entries = new Map([
      ['pair', { id: 'pair', type: 'candidate-pair', selected: true, localCandidateId: 'l', remoteCandidateId: 'r', state: 'succeeded' }],
      ['l', { id: 'l', type: 'local-candidate', candidateType: localType, protocol: 'udp' }],
      ['r', { id: 'r', type: 'remote-candidate', candidateType: remoteType, protocol: 'udp' }],
    ]);
    return { values: () => entries.values() };
  };

  assert.equal(summariseConnectionStats(makeReport('srflx', 'srflx')).path, 'direct');
  assert.match(summariseConnectionStats(makeReport('srflx', 'srflx')).summary, /direkt/);
  assert.equal(summariseConnectionStats(makeReport('relay', 'srflx')).path, 'relay');
  assert.match(summariseConnectionStats(makeReport('relay', 'srflx')).summary, /TURN-Relay/);
  assert.equal(summariseConnectionStats(null), null);
});

function fakePeerConnection({ iceGatheringState = 'gathering', sdp = '' } = {}) {
  return {
    iceGatheringState,
    localDescription: { sdp },
    addEventListener() {},
    removeEventListener() {},
  };
}

test('ice gathering resolves early once reflexive candidates stop arriving', async () => {
  const pc = fakePeerConnection({
    sdp: 'a=candidate:2 1 udp 2 203.0.113.5 6000 typ srflx raddr 10.0.0.1 rport 5000\r\n',
  });
  const started = Date.now();
  const gathering = await waitForIceGathering(pc, { quietMs: 80, timeoutMs: 5000 });
  assert.equal(gathering.reason, 'idle');
  assert.ok(Date.now() - started < 2000, 'must not wait for the hard timeout');
  assert.equal(gathering.hasReflexive, true);
});

test('ice gathering reports a timeout when there are only local candidates', async () => {
  const pc = fakePeerConnection({
    sdp: 'a=candidate:1 1 udp 1 10.0.0.1 5000 typ host generation 0\r\n',
  });
  const gathering = await waitForIceGathering(pc, { quietMs: 50, timeoutMs: 150 });
  assert.equal(gathering.reason, 'timeout');
  assert.equal(gathering.hasReflexive, false);
  assert.equal(gathering.types.host, 1);
});

test('ice gathering resolves immediately when the browser reports complete', async () => {
  const pc = fakePeerConnection({ iceGatheringState: 'complete', sdp: '' });
  const gathering = await waitForIceGathering(pc, { quietMs: 5000, timeoutMs: 5000 });
  assert.equal(gathering.reason, 'complete');
});

test('with TURN configured, gathering waits for a relay candidate', async () => {
  const srflxOnly = fakePeerConnection({
    sdp: 'a=candidate:2 1 udp 2 203.0.113.5 6000 typ srflx raddr 10.0.0.1 rport 5000\r\n',
  });
  const noRelay = await waitForIceGathering(srflxOnly, { requireRelay: true, quietMs: 50, timeoutMs: 150 });
  assert.equal(noRelay.reason, 'timeout');
  assert.equal(noRelay.hasRelay, false);

  const withRelay = fakePeerConnection({
    sdp:
      'a=candidate:2 1 udp 2 203.0.113.5 6000 typ srflx raddr 10.0.0.1 rport 5000\r\n' +
      'a=candidate:3 1 udp 3 1.2.3.4 7000 typ relay raddr 0.0.0.0 rport 0\r\n',
  });
  const relay = await waitForIceGathering(withRelay, { requireRelay: true, quietMs: 50, timeoutMs: 5000 });
  assert.equal(relay.reason, 'idle');
  assert.equal(relay.hasRelay, true);
});

test('an unreachable TURN server does not stall a working STUN invite', async () => {
  const srflxOnly = fakePeerConnection({
    sdp: 'a=candidate:2 1 udp 2 203.0.113.5 6000 typ srflx raddr 10.0.0.1 rport 5000\r\n',
  });
  const started = Date.now();
  const gathering = await waitForIceGathering(srflxOnly, {
    requireRelay: true,
    quietMs: 30,
    relayGraceMs: 60,
    timeoutMs: 5000,
  });
  assert.equal(gathering.reason, 'relay-grace');
  assert.equal(gathering.hasRelay, false);
  assert.equal(gathering.hasReflexive, true);
  assert.ok(Date.now() - started < 2000, 'must use the relay grace period, not the hard timeout');
});

// --- Trickle-ICE and renegotiation ---------------------------------------
//
// These tests run in Bun, where no real RTCPeerConnection exists. A minimal
// fake captures what the transport does with the connection instance.

const fakeCandidate = (id) => ({
  candidate: `candidate:${id} 1 udp 1 10.0.0.1 5000 typ host`,
  sdpMid: '0',
  sdpMLineIndex: 0,
  toJSON() {
    return { candidate: this.candidate, sdpMid: this.sdpMid, sdpMLineIndex: this.sdpMLineIndex };
  },
});

function fakeDataChannel() {
  return { readyState: 'connecting', send() {}, close() {}, addEventListener() {}, removeEventListener() {} };
}

function installFakeWebRtc() {
  const instances = [];
  class FakePeerConnection {
    constructor() {
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.iceGatheringState = 'complete';
      this.signalingState = 'stable';
      this.localDescription = null;
      this.remoteDescription = null;
      this.channels = 0;
      this.addedCandidates = [];
      instances.push(this);
    }
    createDataChannel() {
      this.channels += 1;
      return fakeDataChannel();
    }
    async createOffer() {
      return { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:local1\r\n' };
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:local1\r\n' };
    }
    async setLocalDescription(description) {
      this.localDescription = {
        type: description.type,
        sdp: description.sdp,
        toJSON() {
          return { type: description.type, sdp: description.sdp };
        },
      };
    }
    async setRemoteDescription(description) {
      this.remoteDescription = description;
    }
    async addIceCandidate(candidate) {
      this.addedCandidates.push(candidate);
    }
    addEventListener() {}
    removeEventListener() {}
    close() {
      this.connectionState = 'closed';
    }
  }
  globalThis.RTCPeerConnection = FakePeerConnection;
  return { instances, restore: () => delete globalThis.RTCPeerConnection };
}

const answerSdp = (ufrag) => ({ type: 'answer', sdp: `v=0\r\na=ice-ufrag:${ufrag}\r\n` });

test('the default (trickle: false) path never calls onCandidate and still records gathering', async () => {
  const fake = installFakeWebRtc();
  try {
    const seen = [];
    const transport = createWebRtcTransport({ role: 'host', gameId: 'g' });
    transport.setHandlers({ onCandidate: (candidate) => seen.push(candidate) });
    const blob = await transport.createOffer();
    assert.equal(blob.role, 'host');
    fake.instances[0].onicecandidate({ candidate: fakeCandidate(1) });
    assert.deepEqual(seen, [], 'manual path must not trickle');
    assert.equal(transport.getDiagnostics().trickle, false);
    assert.equal(transport.getDiagnostics().gathering?.reason, 'complete');
    transport.close();
  } finally {
    fake.restore();
  }
});

test('trickle: true does not block on gathering and reports candidates with their ufrag', async () => {
  const fake = installFakeWebRtc();
  try {
    const seen = [];
    const transport = createWebRtcTransport({ role: 'host', gameId: 'g', trickle: true });
    transport.setHandlers({ onCandidate: (candidate, ufrag) => seen.push({ candidate, ufrag }) });
    const started = Date.now();
    const blob = await transport.createOffer();
    assert.ok(Date.now() - started < 500, 'the offer must not wait for ICE gathering');
    assert.equal(blob.role, 'host');
    assert.equal(transport.getDiagnostics().trickle, true);

    const pc = fake.instances[0];
    pc.onicecandidate({ candidate: fakeCandidate(1) });
    pc.onicecandidate({ candidate: null });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].candidate.candidate.includes('candidate:1'), true);
    assert.equal(seen[0].ufrag, 'local1');
    assert.equal(seen[1].candidate, null, 'null candidate is the end-of-candidates marker');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(transport.getDiagnostics().gathering?.reason, 'complete');
    transport.close();
  } finally {
    fake.restore();
  }
});

test('trickle + TURN still records the gathering report, so the relay warning survives', async () => {
  const fake = installFakeWebRtc();
  try {
    const transport = createWebRtcTransport({
      role: 'host',
      gameId: 'g',
      trickle: true,
      iceServers: [{ urls: 'turn:relay.example:80', username: 'u', credential: 'c' }],
    });
    const started = Date.now();
    await transport.createOffer();
    assert.ok(Date.now() - started < 500, 'must not wait for the relay candidate');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const diagnostics = transport.getDiagnostics();
    assert.equal(diagnostics.trickle, true);
    assert.ok(diagnostics.gathering, 'the requireRelay report is still collected');
    assert.equal(diagnostics.gathering.hasRelay, false, 'the warning condition is visible');
    transport.close();
  } finally {
    fake.restore();
  }
});

test('addIceCandidates buffers until the remote description and drops stale ufrags', async () => {
  const fake = installFakeWebRtc();
  try {
    const transport = createWebRtcTransport({ role: 'host', gameId: 'g', trickle: true });
    await transport.createOffer();
    const pc = fake.instances[0];
    const early = transport.addIceCandidates([fakeCandidate(1)], 'remote-a');
    assert.equal(early.buffered, true);
    assert.equal(pc.addedCandidates.length, 0, 'nothing is applied before the remote description');

    await transport.acceptAnswer({ role: 'guest', gameId: 'g', sdp: answerSdp('remote-a') });
    assert.deepEqual(
      pc.addedCandidates.map((candidate) => candidate.candidate.includes('candidate:1')),
      [true],
    );

    const stale = transport.addIceCandidates([fakeCandidate(2)], 'remote-old');
    assert.equal(stale.accepted, false);
    assert.equal(pc.addedCandidates.length, 1);
    transport.close();
  } finally {
    fake.restore();
  }
});

test('renegotiate() reuses the peer connection and never opens a second data channel', async () => {
  const fake = installFakeWebRtc();
  try {
    const transport = createWebRtcTransport({ role: 'host', gameId: 'g', trickle: true });
    await transport.createOffer();
    const pc = fake.instances[0];
    pc.connectionState = 'connected';
    await transport.acceptAnswer({ role: 'guest', gameId: 'g', sdp: answerSdp('remote-a') });
    assert.equal(transport.getDiagnostics().answered, true);

    const blob = await transport.renegotiate();
    assert.equal(fake.instances.length, 1, 'same RTCPeerConnection instance');
    assert.equal(pc.channels, 1, 'no second data channel');
    assert.equal(blob.role, 'host');
    assert.match(blob.sdp.sdp, /a=ice-ufrag:local1/);
    assert.equal(transport.getDiagnostics().answered, false, 'answered is reset for the new answer');
    transport.close();
  } finally {
    fake.restore();
  }
});

test('renegotiate() refuses a failed connection, so the caller rebuilds', async () => {
  const fake = installFakeWebRtc();
  try {
    const transport = createWebRtcTransport({ role: 'host', gameId: 'g', trickle: true });
    await transport.createOffer();
    fake.instances[0].connectionState = 'failed';
    await assert.rejects(() => transport.renegotiate(), /bestehende Verbindung/);
    transport.close();
  } finally {
    fake.restore();
  }
});

test('renegotiate() refuses while a negotiation is still running', async () => {
  const fake = installFakeWebRtc();
  try {
    const transport = createWebRtcTransport({ role: 'host', gameId: 'g', trickle: true });
    await transport.createOffer();
    fake.instances[0].signalingState = 'have-local-offer';
    await assert.rejects(() => transport.renegotiate(), /Aushandlung/);
    transport.close();
  } finally {
    fake.restore();
  }
});

test('the guest answers a renegotiation on the existing peer connection', async () => {
  const fake = installFakeWebRtc();
  try {
    const transport = createWebRtcTransport({ role: 'guest', gameId: 'g', trickle: true });
    await transport.createAnswer({ role: 'host', gameId: 'g', sdp: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:host1\r\n' } });
    const answer = await transport.acceptRenegotiation({
      role: 'host',
      gameId: 'g',
      sdp: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:host2\r\n' },
    });
    assert.equal(fake.instances.length, 1, 'same RTCPeerConnection instance');
    assert.equal(answer.role, 'guest');
    assert.match(answer.sdp.sdp, /a=ice-ufrag:local1/);
    assert.equal(transport.getDiagnostics().remoteCandidates.count, 0);
    transport.close();
  } finally {
    fake.restore();
  }
});

test('acceptRenegotiation() without an existing connection fails clearly', async () => {
  const transport = createWebRtcTransport({ role: 'guest', gameId: 'g', trickle: true });
  await assert.rejects(() => transport.acceptRenegotiation({ sdp: {} }), /WebRTC|bestehende Verbindung/);
});
