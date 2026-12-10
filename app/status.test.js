import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { aggregateStatus, statusText } from './status.js';

test('aggregateStatus reports offline with no transports', () => {
  assert.equal(aggregateStatus({ transportStatus: new Map(), peerCount: 1 }), 'offline');
});

test('aggregateStatus prefers connected over waiting and failed', () => {
  const transportStatus = new Map([
    ['a', 'waiting'],
    ['b', 'connected'],
    ['c', 'failed'],
  ]);
  assert.equal(aggregateStatus({ transportStatus, peerCount: 1 }), 'connected');
});

test('aggregateStatus treats a second registered peer as connected', () => {
  const transportStatus = new Map([['a', 'waiting']]);
  assert.equal(aggregateStatus({ transportStatus, peerCount: 2 }), 'connected');
});

test('aggregateStatus ignores pending and available transports', () => {
  const transportStatus = new Map([
    ['a', 'available'],
    ['b', 'waiting'],
  ]);
  assert.equal(aggregateStatus({ transportStatus, peerCount: 1 }), 'waiting');
});

test('aggregateStatus reports unavailable only when every transport is', () => {
  assert.equal(
    aggregateStatus({ transportStatus: new Map([['a', 'unavailable']]), peerCount: 1 }),
    'unavailable',
  );
  assert.equal(
    aggregateStatus({
      transportStatus: new Map([
        ['a', 'unavailable'],
        ['b', 'disconnected'],
      ]),
      peerCount: 1,
    }),
    'disconnected',
  );
});

test('aggregateStatus reports failed before disconnected', () => {
  const transportStatus = new Map([
    ['a', 'disconnected'],
    ['b', 'failed'],
  ]);
  assert.equal(aggregateStatus({ transportStatus, peerCount: 1 }), 'failed');
});

test('statusText adds opponent and direct path', () => {
  assert.equal(statusText('connected', { opponentName: 'Ada' }), 'Verbunden mit Ada');
  assert.equal(
    statusText('connected', { opponentName: 'Ada', connectionPath: { path: 'direct' } }),
    'Verbunden mit Ada · direkt',
  );
  assert.equal(
    statusText('connected', { connectionPath: { path: 'relay' } }),
    'Verbunden · über Relay',
  );
});

test('statusText keeps opponent and path off non-connected states', () => {
  const text = statusText('waiting', { opponentName: 'Ada', connectionPath: { path: 'relay' } });
  assert.equal(text, 'Warte auf Gegner');
});

test('statusText falls back to the offline label for unknown states', () => {
  assert.equal(statusText('nonsense'), 'Nicht verbunden');
});
