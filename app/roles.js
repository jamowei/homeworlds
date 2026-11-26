// app/roles.js — which player this tab is: 'host' or 'guest'.
//
// A piece's owner is one of these two roles and the direction it is drawn in is
// derived from the owner and the local role, so no absolute rotation is ever
// stored or synced. The role is kept per game id in sessionStorage first (two
// tabs in the same browser stay distinct) with the preference store as fallback
// (so it survives a browser restart).
export const ROLE_PREFIX = 'hw-role:';

export function createRoles({ store, session = globalThis.sessionStorage } = {}) {
  function read(id) {
    try {
      const perTab = session?.getItem(ROLE_PREFIX + id);
      if (perTab) return perTab;
    } catch {
      // sessionStorage can be unavailable (private mode); fall through.
    }
    return store.getPreference(ROLE_PREFIX + id) || 'host';
  }

  function write(id, role) {
    store.setPreference(ROLE_PREFIX + id, role);
    try {
      session?.setItem(ROLE_PREFIX + id, role);
    } catch {
      // ignore
    }
  }

  // "Spiel verlassen" drops the role so the next load starts as host again.
  function forget(id) {
    store.removePreference(ROLE_PREFIX + id);
    try {
      session?.removeItem(ROLE_PREFIX + id);
    } catch {
      // ignore
    }
  }

  return { read, write, forget };
}
