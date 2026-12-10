import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { createRoles, ROLE_PREFIX } from './roles.js';

function fakeStore(initial = {}) {
  const prefs = new Map(Object.entries(initial));
  return {
    getPreference: (key) => prefs.get(key) ?? null,
    setPreference: (key, value) => prefs.set(key, String(value)),
    removePreference: (key) => prefs.delete(key),
  };
}

function fakeSession(initial = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: (key) => items.delete(key),
  };
}

test('readRole defaults to host', () => {
  const roles = createRoles({ store: fakeStore(), session: fakeSession() });
  assert.equal(roles.read('g1'), 'host');
});

test('writeRole is readable in the same tab and after a restart', () => {
  const store = fakeStore();
  const session = fakeSession();
  const roles = createRoles({ store, session });
  roles.write('g1', 'guest');
  assert.equal(roles.read('g1'), 'guest');
  assert.equal(store.getPreference(`${ROLE_PREFIX}g1`), 'guest');

  const afterRestart = createRoles({ store, session: fakeSession() });
  assert.equal(afterRestart.read('g1'), 'guest');
});

test('a per-tab role wins over the stored preference', () => {
  const store = fakeStore({ [`${ROLE_PREFIX}g1`]: 'host' });
  const session = fakeSession({ [`${ROLE_PREFIX}g1`]: 'guest' });
  const roles = createRoles({ store, session });
  assert.equal(roles.read('g1'), 'guest');
});

test('roles are scoped per game id', () => {
  const roles = createRoles({ store: fakeStore(), session: fakeSession() });
  roles.write('g1', 'guest');
  assert.equal(roles.read('g2'), 'host');
});

test('forgetRole drops both copies', () => {
  const store = fakeStore();
  const session = fakeSession();
  const roles = createRoles({ store, session });
  roles.write('g1', 'guest');
  roles.forget('g1');
  assert.equal(store.getPreference(`${ROLE_PREFIX}g1`), null);
  assert.equal(session.getItem(`${ROLE_PREFIX}g1`), null);
  assert.equal(roles.read('g1'), 'host');
});

test('a throwing sessionStorage falls back to the store', () => {
  const broken = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('denied');
    },
    removeItem() {
      throw new Error('denied');
    },
  };
  const store = fakeStore();
  const roles = createRoles({ store, session: broken });
  roles.write('g1', 'guest');
  assert.equal(roles.read('g1'), 'guest');
  assert.doesNotThrow(() => roles.forget('g1'));
});
