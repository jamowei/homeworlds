// app/status.js — connection status: how the transports fold into one state,
// and what the status line says about it.
//
// Both functions are pure: no DOM, no transport objects. That is what makes the
// "connected" / "relay" wording testable without a browser.

const LABELS = {
  connected: 'Verbunden',
  waiting: 'Warte auf Gegner',
  failed: 'Verbindung fehlgeschlagen',
  disconnected: 'Getrennt',
  unavailable: 'Kein Sync verfügbar',
  offline: 'Nicht verbunden',
};

// Fold every transport status into one state. A registered peer is the
// strongest signal: same-browser tabs sync over BroadcastChannel, which never
// reports a `connected` transport, so a pending WebRTC offer must not hide the
// fact that we are already talking to the opponent.
export function aggregateStatus({ transportStatus, peerCount = 0 } = {}) {
  const values = transportStatus instanceof Map ? [...transportStatus.values()] : [...(transportStatus || [])];
  const active = values.filter((value) => value !== 'available');
  if (peerCount > 1) return 'connected';
  if (active.includes('connected')) return 'connected';
  if (active.includes('failed')) return 'failed';
  if (active.includes('waiting')) return 'waiting';
  if (active.some((value) => value === 'disconnected' || value === 'closed')) return 'disconnected';
  if (active.length > 0 && active.every((value) => value === 'unavailable')) return 'unavailable';
  if (active.length > 0) return 'disconnected';
  return 'offline';
}

// The visible status line. The opponent name and the connection path ("direkt"
// or "über Relay") only make sense once the boards are actually connected.
export function statusText(state, { opponentName = null, connectionPath = null } = {}) {
  let text = LABELS[state] || LABELS.offline;
  if (state !== 'connected') return text;
  if (opponentName) text += ` mit ${opponentName}`;
  if (connectionPath) text += connectionPath.path === 'relay' ? ' · über Relay' : ' · direkt';
  return text;
}
