// app.js — wiring for the shared board page.
//
// This file is the only place that touches DOM events, transports and timers at
// the same time: it connects the renderer, the hub, WebRTC, presence and the
// panels. Pure rules live in their own modules (`app/status.js`, `app/roles.js`),
// panel DOM in `app/ui.js`.

import {
  createDocument,
  applyMessage,
  buildCameraMessage,
  buildFlipMessage,
  buildPieceMessage,
  buildResetMessage,
  buildSendHomeMessage,
  messageId,
  mergeDocuments,
  migrateBoard,
} from './core/state.js';
import { createRenderer } from './render/svg.js';
import { buildCursorMessage, buildDragMessage, readPresence } from './presence/messages.js';
import { createStore } from './storage/store.js';
import { createHub } from './transport/hub.js';
import { createBroadcastTransport } from './transport/broadcast.js';
import { createPeerRegistry } from './transport/peers.js';
import { createWebRtcTransport, isWebRtcSupported, DEFAULT_ICE_SERVERS, fetchMeteredIceServers, mergeIceServers, turnEndpoint } from './transport/webrtc.js';
import { encodeFragment, decodeFragment, decodePaste } from './signalling/codec.js';
import { createRoomId, isValidRoomId } from './signalling/protocol.js';
import { createSignallingClient } from './transport/signalling.js';
import { exportDocument, importDocument } from './core/io.js';
import { TURN_CONFIG } from './turn.config.js';
import { SIGNAL_URL } from './signal.config.js';
import { aggregateStatus, statusText } from './app/status.js';
import { createRoles } from './app/roles.js';
import { createUi } from './app/ui.js';

const SAVE_DEBOUNCE_MS = 300;
const NAME_KEY = 'hw-name';
// Whether the player is currently in a game. It is what decides if the
// create/join gate is shown on load, so "Spiel verlassen" can bring it back
// without the player clearing storage by hand.
const ACTIVE_KEY = 'hw-active';
// Per-tab: the player already chose "ohne Gegner weiterarbeiten" for this saved
// game, so a reload should not put the resume gate in front of the board again.
const RESUME_SKIP_KEY = 'hw-resume-skip';
// Per-tab signalling session, split and versioned so an old tab with a
// different format can never break a new one (§6.4). The `clientId` stays for
// the life of the tab; the room state is what a terminal close code clears.
const SIGNAL_CLIENT_KEY = 'hw.signal.v1.clientId';
const SIGNAL_ROOM_KEY = 'hw.signal.v1.room';
// Close codes that end the room: no retry, and the stored room state goes away
// so no reconnect fights for a room that is gone (§6.4). `4002` (invalid/too
// large) and `4003` (rate limit) are deliberately absent: they reconnect and
// keep the room state.
// A guest waits this long for the host's offer after `welcome` before it falls
// back to the manual link. The host waits for a guest only through `welcome`'s
// `peerCount`, so no timer is needed on that side.
const SIGNAL_WELCOME_TIMEOUT_MS = 5000;
const SIGNAL_OFFER_TIMEOUT_MS = 15000;
// Candidates are trickled in small groups instead of one WebSocket message per
// candidate.
const SIGNAL_CANDIDATE_BATCH_MS = 120;
// The room id is the secret of a room, so new short links carry it in the URL
// fragment: a fragment is never sent to the HTTP server (or its logs), unlike
// `?room=`. Reading the query as well keeps links already in flight working.
const ROOM_HASH_PREFIX = '#room=';

function resumeSkipped() {
  try {
    return sessionStorage.getItem(RESUME_SKIP_KEY) === '1';
  } catch {
    return false;
  }
}
function setResumeSkipped(skipped) {
  try {
    if (skipped) sessionStorage.setItem(RESUME_SKIP_KEY, '1');
    else sessionStorage.removeItem(RESUME_SKIP_KEY);
  } catch {
    /* sessionStorage can be unavailable; the gate just appears again */
  }
}

// A per-session peer id: it is the last-write-wins tiebreak between two peers.
const PEER_ID = (globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)).slice(0, 12);

const ui = createUi();
// Panel DOM lives in `app/ui.js`; these aliases keep the call sites below short.
const { showGate, showControls, showError, showInviteGate, showDefaultGate, showResumeGate, showHandshake, hideHandshake, setBusy, nextPaint } = ui;
const $ = ui.$;
const svg = $('board');
const bankSvg = $('bank');
const statusEl = $('status');
const zoomEl = $('zoom-level');
const store = createStore();

// --- ICE servers (STUN always, optional Metered TURN) -------------------
//
// Public STUN servers connect most peers directly. A TURN relay is fetched as a
// full ICE array just before a peer connection is created (and cached briefly)
// so a long-open tab never uses stale relay credentials; any failure falls back
// to STUN only. The fallback is logged: a silent switch to STUN is exactly what
// makes a symmetric-NAT failure hard to diagnose.
//
// Two sources, in this order:
//   1. a key in `turn.config.js` (own Metered credential, no worker involved),
//   2. the worker's `/turn` route, derived from `SIGNAL_URL` — the default. The
//      API key stays in the worker, so a clone or a fork cannot mint
//      credentials for this account.
const ICE_CACHE_MS = 10 * 60 * 1000;
let cachedIceServers = null;
let cachedIceServersAt = 0;

const TURN_SOURCE = (() => {
  const own = TURN_CONFIG || {};
  if (own.domain && own.apiKey) return { domain: own.domain, apiKey: own.apiKey };
  const endpoint = turnEndpoint(SIGNAL_URL);
  return endpoint ? { endpoint } : {};
})();

async function getIceServers() {
  if (cachedIceServers && Date.now() - cachedIceServersAt < ICE_CACHE_MS) {
    return cachedIceServers;
  }

  const turn = await fetchMeteredIceServers({
    ...TURN_SOURCE,
    onError: (reason) =>
      console.warn(
        '[Homeworlds WebRTC] TURN-Zugangsdaten konnten nicht geladen werden – es wird nur STUN verwendet.',
        reason,
      ),
  });

  cachedIceServers = turn && turn.length ? mergeIceServers(DEFAULT_ICE_SERVERS, turn) : DEFAULT_ICE_SERVERS;
  cachedIceServersAt = Date.now();

  const turnCount = cachedIceServers.filter((server) => /^turns?:/iu.test(server.urls)).length;
  const turnConfigured = Boolean(TURN_SOURCE.endpoint || (TURN_SOURCE.domain && TURN_SOURCE.apiKey));
  console.info('[Homeworlds WebRTC] ICE-Konfiguration', {
    stun: cachedIceServers.length - turnCount,
    turn: turnCount,
    turnConfigured,
  });
  if (turnConfigured && turnCount === 0) {
    console.warn(
      '[Homeworlds WebRTC] TURN ist konfiguriert, aber es kamen keine TURN-Server zurück. ' +
        'Verbindungen hinter einem symmetrischen NAT werden wahrscheinlich scheitern.',
    );
  }
  return cachedIceServers;
}

// --- Identity -----------------------------------------------------------

const nameInput = $('player-name');
const savedName = store.getPreference(NAME_KEY);
if (nameInput && savedName) nameInput.value = savedName;

// The single place the name field is read. `ownName` falls back to "Gast" for
// presence labels; `requireName` refuses a blank name so creating or joining a
// game is never anonymous (the field still suggests "Gast" as its value).
function readName() {
  return (nameInput?.value || '').trim();
}
function ownName() {
  return readName() || 'Gast';
}
function requireName() {
  if (!readName()) return null;
  const name = ownName();
  store.setPreference(NAME_KEY, name);
  if (nameInput) nameInput.value = name;
  return name;
}

// --- Document + resume --------------------------------------------------

const requestedGameId = new URLSearchParams(location.search).get('game');
let gameId = requestedGameId || store.lastGameId() || 'local';
store.rememberGameId(gameId);

// Which player am I: 'host' (created the game, or playing alone) or 'guest'
// (joined via an invite). A piece's `owner` is one of these two roles, and the
// direction it is drawn in is derived from the owner and this local role, so no
// absolute rotation is ever stored or synced. The role is kept per tab
// (sessionStorage) so two tabs in the same browser stay distinct, falling back
// to localStorage so it survives a browser restart.
const roles = createRoles({ store });
let localRole = roles.read(gameId);

const saved = store.loadDocument(gameId);
// A board saved before the world was widened keeps its Bank pieces at the old
// coordinates; re-home them so they line up with the current Bank.
const restored = saved && saved.pieces && saved.camera ? migrateBoard(saved) : null;
let doc = restored || createDocument(gameId);

// Are we mid-game? An explicit flag wins; with no flag, an existing saved board
// counts as active (so upgrading players keep resuming their game). A `?game=`
// parameter is an explicit request to open that game.
const storedActive = store.getPreference(ACTIVE_KEY);
const isActive = requestedGameId ? true : storedActive === null ? !!restored : storedActive === '1';
// True while the "Weiterspielen" gate is up. A peer that connects (WebRTC or a
// second tab over BroadcastChannel) closes it without the player having to.
let resumeGateShown = false;

const renderer = createRenderer(svg, {
  bankSvg,
  onOperation: handleOperation,
  getLocalRole: () => localRole,
});

// Switch the local role (create/join) and repaint, since every ship's direction
// depends on it.
function setLocalRole(role) {
  localRole = role;
  roles.write(gameId, role);
  renderer.render(doc);
}

let saveTimer = null;
function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  store.saveDocument(doc);
}
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
}
function setDocument(next) {
  doc = next;
  renderer.render(doc);
  updateZoom();
  scheduleSave();
}

// --- Sync ---------------------------------------------------------------

let opponentName = null;
// How the peer connection runs: "direct" (host/srflx) or "relay" (TURN). Shown
// as a suffix in the status once WebRTC has selected a candidate pair.
let connectionPath = null;
const transportStatus = new Map();
// WS-only reconnect: the signalling socket is in backoff while the DataChannel
// keeps the board alive, so the status line says so instead of opening the gate
// (§6.4). Declared here because the first `updateStatus()` runs during module
// init, long before the signalling section below.
let signalRestoring = false;
let peers = createPeerRegistry({ self: PEER_ID, limit: 2 });
const rejectedPeers = new Set();
// Which transports have delivered messages from which peer. A peer can be
// reachable over BroadcastChannel *and* WebRTC in the same browser, so a closed
// transport may only forget a peer when no other source is left.
const peerSources = new Map();

function rememberPeerSource(peerId, source) {
  if (!peerId || !source) return;
  let sources = peerSources.get(peerId);
  if (!sources) {
    sources = new Set();
    peerSources.set(peerId, sources);
  }
  sources.add(source);
}

// Returns true when this was the peer's last transport, i.e. the peer is gone.
function dropPeerSource(peerId, source) {
  const sources = peerSources.get(peerId);
  if (!sources) return false;
  sources.delete(source);
  if (sources.size > 0) return false;
  peerSources.delete(peerId);
  return true;
}

function forgetTransport(transport) {
  if (!transport) return;
  let removed = false;
  for (const peerId of [...peerSources.keys()]) {
    if (dropPeerSource(peerId, transport)) {
      peers.remove(peerId);
      removed = true;
    }
  }
  if (removed) {
    opponentName = null;
    updateStatus();
  }
}
// Transports that have already sent their one `sync` for this connection. It is
// cleared on disconnect so a reconnected transport syncs again.
const syncedTransports = new Set();

const hub = createHub({
  onMessage: receiveRemote,
  onStatus: (status, transport) => {
    transportStatus.set(transport, status);
    updateStatus();
    if (status === 'connected' || status === 'available') onConnected(transport);
    else if (status === 'disconnected' || status === 'closed') {
      syncedTransports.delete(transport);
      forgetTransport(transport);
    }
    if (status === 'failed') {
      showError(
        'handshake-error',
        'Die Verbindung konnte nicht hergestellt werden. Das Netzwerk blockiert vermutlich die direkte ' +
          'Verbindung (NAT/Firewall). Details stehen in der Browser-Konsole unter „[Homeworlds WebRTC]“; ' +
          'mit „Diagnose kopieren“ kannst du sie weitergeben. Klicke „Verbindung erneuern“ für einen neuen Versuch.',
      );
    }
  },
});

let broadcast = null;
// Declared with the transport state: `hub` callbacks (and the first status
// paint) can run during module init, before the handshake section below.
let webrtc = null;
function useBroadcast(id) {
  if (broadcast) hub.remove(broadcast);
  broadcast = createBroadcastTransport(`hw-board:${id}`);
  hub.add(broadcast);
}
useBroadcast(gameId);

function currentStatus() {
  return aggregateStatus({ transportStatus, peerCount: peers.size() });
}

function updateStatus() {
  if (!statusEl) return;
  const state = currentStatus();
  if (state === 'connected' && resumeGateShown) {
    resumeGateShown = false;
    showGate(false);
  }
  statusEl.dataset.state = state;
  // A WS-only reconnect leaves the board connected (the DataChannel is a
  // separate socket), so the relay gap is a status note, not a gate (§6.4).
  statusEl.textContent = signalRestoring
    ? 'Verbindung wird wiederhergestellt …'
    : statusText(state, { opponentName, connectionPath });
}

// The zoom readout sits next to the status. Zoom lives on the document camera,
// so every camera change already flows through `setDocument`.
function updateZoom() {
  if (!zoomEl) return;
  const zoom = doc?.camera?.zoom;
  zoomEl.textContent = `Zoom ${Math.round((Number.isFinite(zoom) ? zoom : 1) * 100)}%`;
}

// `getStats()` has the selected candidate pair a moment after `connected`, so
// poll a few times instead of reading it once too early. The status then says
// "· direkt" or "· über Relay", which answers "was STUN enough?" without DevTools.
function recordConnectionPath(transport, attempt = 0) {
  if (!transport || transport.kind !== 'webrtc') return;
  if (transport.getDiagnostics?.().path) {
    connectionPath = transport.getDiagnostics().path;
    updateStatus();
    return;
  }
  if (attempt < 5) setTimeout(() => recordConnectionPath(transport, attempt + 1), 400);
}

function onConnected(transport) {
  // Only a finished peer handshake makes the invite hash single-use. The
  // BroadcastChannel transport reports `available` immediately on load; clearing
  // there would throw away the invite before the guest has answered it.
  if (transport?.kind === 'webrtc') clearInviteHash();
  hideHandshake();
  recordConnectionPath(transport);
  // One hello + one document sync per connection. A peer that hears our hello
  // answers with a sync of its own, so both boards always cross — this matters
  // for BroadcastChannel, whose `available` fires before any peer exists, so
  // the sync sent here can be lost. Receiving a `sync` never triggers one in
  // return, so the exchange cannot loop.
  if (transport && syncedTransports.has(transport)) return;
  if (transport) syncedTransports.add(transport);
  hub.send({ type: 'hello', id: messageId(), by: PEER_ID, name: ownName() });
  sendSync();
}

// Send the whole local document so the two boards can be merged per piece.
function sendSync() {
  hub.send({ type: 'sync', id: messageId(), by: PEER_ID, document: doc });
}

function dispatch(message) {
  if (!message) return;
  setDocument(applyMessage(doc, message));
  hub.send(message);
}

function receiveRemote(message, source) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'hello') {
    if (message.by === PEER_ID || !message.by) return;
    if (!peers.has(message.by) && !peers.register(message.by)) {
      // Exactly two players: reject and ignore a third.
      rejectedPeers.add(message.by);
      hub.send({ type: 'reject', id: messageId(), by: PEER_ID });
      return;
    }
    rememberPeerSource(message.by, source);
    if (message.name) opponentName = message.name;
    // A registered peer means the handshake is done. WebRTC also fires a
    // `connected` status, but BroadcastChannel connects same-browser tabs
    // without one, so fold the invite panel here for both transports.
    hideHandshake();
    updateStatus();
    // Answer once so the other side also learns our name, without looping.
    hub.send({ type: 'hello-ack', id: messageId(), by: PEER_ID, name: ownName() });
    // Send our board in answer too: a BroadcastChannel peer's own connect-sync
    // happened before we existed, so this is the only copy it will receive.
    sendSync();
    return;
  }
  if (message.type === 'hello-ack') {
    if (message.by && message.by !== PEER_ID && (peers.has(message.by) || peers.register(message.by))) {
      rememberPeerSource(message.by, source);
      if (message.name) opponentName = message.name;
      hideHandshake();
      updateStatus();
    }
    return;
  }
  // "Spiel verlassen" sends this before closing so the other side can drop the
  // peer immediately. WebRTC also emits `onclose`; BroadcastChannel has no
  // close notification at all, so this is the only signal for same-browser tabs.
  if (message.type === 'bye') {
    if (message.by && message.by !== PEER_ID && peers.has(message.by)) {
      // Reflect the goodbye immediately, even before the socket close arrives.
      if (source) transportStatus.set(source, 'disconnected');
      if (dropPeerSource(message.by, source)) {
        peers.remove(message.by);
        opponentName = null;
      }
      updateStatus();
    }
    return;
  }
  if (message.type === 'reject') return;
  if (message.by && rejectedPeers.has(message.by)) return;
  if (message.by && message.by !== PEER_ID) rememberPeerSource(message.by, source);
  // A reconnect sync carries a whole document; merge it per piece by newest
  // version (tie-broken by peer id) so offline divergence resolves itself.
  if (message.type === 'sync') {
    if (!message.by || message.by === PEER_ID || !message.document) return;
    setDocument(mergeDocuments(doc, message.document));
    return;
  }
  // Presence never mutates the document: it only updates the opponent overlay.
  if (message.type === 'cursor' || message.type === 'drag') {
    applyPresence(message);
    return;
  }
  // Clamp an incoming camera to our own viewport, so a peer on a different
  // screen size can never leave the field off our screen.
  if (message.type === 'camera' && message.camera) {
    message = { ...message, camera: { ...message.camera, ...renderer.clampCamera(message.camera) } };
  }
  const next = applyMessage(doc, message);
  if (next !== doc) setDocument(next);
}

function switchGame(nextGameId, { fresh = false } = {}) {
  if (!nextGameId || nextGameId === gameId) return;
  gameId = nextGameId;
  store.rememberGameId(gameId);
  // A different game means a different role: start from that game's saved role
  // (the caller then overrides it for create/join).
  localRole = roles.read(gameId);
  useBroadcast(gameId);
  // A brand-new game starts from the deterministic initial table; joining an
  // existing game resumes its saved board when there is one. Always go through
  // `setDocument` so the renderer and autosave stay in sync.
  const savedDoc = fresh ? null : store.loadDocument(gameId);
  const next = savedDoc && savedDoc.pieces && savedDoc.camera ? savedDoc : createDocument(gameId);
  setDocument(next);
}

// --- Presence -----------------------------------------------------------
//
// Transient opponent cursor and drag highlight. Presence rides the same hub as
// board changes but is never fed through `applyMessage`: it does not mutate the
// document.

function sendPresence(message) {
  hub.send({ ...message, id: messageId(), by: PEER_ID, name: ownName() });
}

function applyPresence(message) {
  if (!message.by || message.by === PEER_ID) return;
  const patch = readPresence(message);
  if (!patch) return;
  if (patch.name && patch.name !== opponentName) {
    opponentName = patch.name;
    updateStatus();
  }
  renderer.setPresence({ ...patch, name: opponentName || patch.name || '' });
}

// --- Handshake UI -------------------------------------------------------

// WebRTC needs a secure context and browser support. On `file://` the warning
// is shown and peer connections are refused outright (BroadcastChannel tab sync
// and JSON export/import keep working). Returns null when WebRTC is usable.
function webRtcBlockReason() {
  if (location.protocol === 'file:') {
    return 'Peer-Sync (WebRTC) benötigt HTTPS. Öffne die Seite über eine HTTPS-Adresse.';
  }
  if (!isWebRtcSupported()) {
    return 'Dieser Browser kann kein WebRTC – Peer-Verbindungen sind nicht möglich.';
  }
  return null;
}

// Name is mandatory before creating or joining: returns true (and shows the
// error) when the field is blank, so the caller can bail out.
function missingName() {
  if (requireName()) return false;
  showError('gate-error', 'Bitte gib zuerst deinen Namen ein.');
  return true;
}

function baseUrl() {
  return location.origin + location.pathname + location.search;
}

// An invite/reply hash in the address bar is single-use: once the handshake is
// complete (or the link turned out to be stale), drop it. Otherwise a reload
// re-runs the old offer and silently replaces the working transport with a new
// answer nobody picks up — which looks exactly like "verbindet manchmal nicht".
function clearInviteHash() {
  if (!location.hash) return;
  try {
    history.replaceState(null, '', location.pathname + location.search);
  } catch {
    /* history is not available (e.g. some file:// setups): the reload guard
       below still handles a stale reply */
  }
}
async function linkFor(blob) {
  return baseUrl() + (await encodeFragment(blob));
}
// Accept either a link/fragment or a paste-box code. The codec functions are
// async (deflate runs through the platform streams), so this is too.
async function decodeAnyBlob(text) {
  if (!text) return null;
  const trimmed = String(text).trim();
  return (await decodeFragment(trimmed)) || (await decodePaste(trimmed)) || null;
}

// Remember whether the player is in a game (drives whether the gate shows on
// the next load). "Spiel verlassen" clears it; create/join set it.
function setActive(active) {
  store.setPreference(ACTIVE_KEY, active ? '1' : '0');
}

function newGameId() {
  return (globalThis.crypto?.randomUUID?.() || `g-${Math.random().toString(36).slice(2)}`).slice(0, 16);
}

// Drop the current WebRTC transport cleanly before building a new one. Closing
// it removes it from the hub, so a stale channel can never deliver messages
// into the fresh connection.
function teardownWebRtc() {
  connectionPath = null;
  if (!webrtc) return;
  const old = webrtc;
  webrtc = null;
  syncedTransports.delete(old);
  hub.remove(old);
}

function attachWebRtc(transport) {
  teardownWebRtc();
  webrtc = transport;
  hub.add(transport);
  // Errors use the same handler mechanism as messages/status (setHandlers).
  transport.setHandlers({ onError: (event) => console.warn('[Homeworlds WebRTC] Datenkanal-Fehler', event) });
  return transport;
}

// A support-friendly snapshot. The transport logs the same object to the
// console on failure; this makes it available to the "Diagnose kopieren"
// button without asking the player to dig through DevTools.
globalThis.__hwDiagnostics = () => {
  try {
    return {
      time: new Date().toISOString(),
      page: location.origin + location.pathname,
      gameId,
      localRole,
      opponent: opponentName || null,
      status: currentStatus(),
      userAgent: navigator.userAgent,
      transport: webrtc?.getDiagnostics?.() || null,
      // Signalling fields (§6.3): never the full room id — only its hash, which
      // is precomputed at connect because this function is synchronous.
      signalConnected: signal?.isOpen?.() === true,
      roomIdHash: signalRoomHash,
      reconnectAttempts: signal?.getDiagnostics?.().reconnectAttempts ?? 0,
      lastSignalError: signal?.lastSignalError?.() ?? null,
    };
  } catch (error) {
    return { time: new Date().toISOString(), error: String(error) };
  }
};

// --- Leave game ---------------------------------------------------------
//
// A complete local reset that returns to the create/join gate without the
// player having to clear storage by hand: disconnect any peer, drop this game's
// saved board and remembered role, and start again from a clean table. The
// player's name is deliberately kept — it is a preference, not game state.

function leaveGame() {
  const confirmed = window.confirm(
    'Spiel verlassen? Die lokale Partie auf diesem Gerät wird gelöscht und du kommst zurück zur Auswahl. Eine bestehende Verbindung zum Gegner wird getrennt.',
  );
  if (!confirmed) return;

  // Say goodbye while the channels are still open. Then detach both transports
  // from the hub (so the reset below cannot send into the old connection) and
  // drop their handlers (so a late message cannot mutate the fresh board). The
  // close itself waits one tick: BroadcastChannel.close() discards queued
  // messages and has no close event, so an immediate close would lose the bye.
  hub.send({ type: 'bye', id: messageId(), by: PEER_ID });
  // The signalling socket outlives the board, so it is closed explicitly.
  stopSignalling();
  storeSignalSession(null);
  clearSignalFailure();
  const oldWebrtc = webrtc;
  const oldBroadcast = broadcast;
  webrtc = null;
  broadcast = null;
  connectionPath = null;
  if (oldWebrtc) {
    syncedTransports.delete(oldWebrtc);
    oldWebrtc.setHandlers({ onMessage: null, onStatus: null, onError: null });
    hub.detach(oldWebrtc);
  }
  if (oldBroadcast) {
    oldBroadcast.setHandlers({ onMessage: null, onStatus: null });
    hub.detach(oldBroadcast);
  }
  setTimeout(() => {
    oldWebrtc?.close?.();
    oldBroadcast?.close?.();
  }, 100);

  // Forget this game locally: board, remembered id and role.
  store.removeDocument(gameId);
  store.forgetGameId();
  roles.forget(gameId);
  setActive(false);
  // Start over on a clean, unsaved table so the gate sits over the initial
  // board. A fresh peer registry means a new game is not blocked by old peers.
  gameId = 'local';
  localRole = 'host';
  peers = createPeerRegistry({ self: PEER_ID, limit: 2 });
  peerSources.clear();
  rejectedPeers.clear();
  transportStatus.clear();
  opponentName = null;
  useBroadcast(gameId);
  doc = createDocument(gameId);
  renderer.render(doc);
  updateZoom();
  updateStatus();
  hideHandshake();
  const joinInput = $('join-input');
  if (joinInput) joinInput.value = '';
  resumeGateShown = false;
  setResumeSkipped(false);
  showDefaultGate();
  showError('gate-error', '');
  showGate(true);
}

// --- Reconnect (ticket 11) ----------------------------------------------
//
// WebRTC cannot silently reconnect, so resuming the *same* game needs a fresh
// invite/reply exchange. This keeps the current gameId (and therefore the
// saved board) and only rebuilds the transport; on connect the peers merge.

async function reconnect() {
  if (missingName()) return;
  const block = webRtcBlockReason();
  if (block) {
    showError('gate-error', block);
    return;
  }
  showError('gate-error', '');
  setResumeSkipped(false);
  setBusy(true, 'Neue Einladung wird vorbereitet …');
  try {
    const transport = attachWebRtc(createWebRtcTransport({ role: 'host', gameId, iceServers: await getIceServers() }));
    const offer = await transport.createOffer();
    showGate(false);
    showHandshake({
      title: 'Verbindung erneuern',
      help: 'Dieselbe Partie: Sende diesen neuen Einladungs-Link und füge danach die Antwort wieder unten ein.',
      link: await linkFor(offer),
      reply: true,
    });
  } catch (error) {
    // Surface the error where it can be read, even though the gate was hidden.
    showGate(true);
    showError('gate-error', error?.message || 'Verbindung konnte nicht erneuert werden.');
  } finally {
    setBusy(false);
  }
}

async function createGame() {
  if (missingName()) return;
  const block = webRtcBlockReason();
  if (block) {
    showError('gate-error', block);
    return;
  }
  showError('gate-error', '');
  setBusy(true, 'Neues Spiel wird vorbereitet …');
  try {
    setResumeSkipped(false);
    switchGame(newGameId(), { fresh: true });
    setLocalRole('host');
    setActive(true);
    const transport = attachWebRtc(createWebRtcTransport({ role: 'host', gameId, iceServers: await getIceServers() }));
    const offer = await transport.createOffer();
    showGate(false);
    showHandshake({
      title: 'Einladung teilen',
      help: 'Sende diesen Link an deine Mitspielerin oder deinen Mitspieler. Sobald du die Antwort erhältst, füge sie unten ein.',
      link: await linkFor(offer),
      reply: true,
    });
  } catch (error) {
    showGate(true);
    showError('gate-error', error?.message || 'Verbindung konnte nicht aufgebaut werden.');
  } finally {
    setBusy(false);
  }
}

async function joinAsGuest(offerBlob) {
  if (missingName()) return false;
  const block = webRtcBlockReason();
  if (block) {
    showError('gate-error', block);
    return false;
  }
  setBusy(true, 'Einladung wird verarbeitet …');
  try {
    setResumeSkipped(false);
    switchGame(offerBlob.gameId);
    setLocalRole('guest');
    setActive(true);
    const transport = attachWebRtc(createWebRtcTransport({ role: 'guest', gameId: offerBlob.gameId, iceServers: await getIceServers() }));
    const answer = await transport.createAnswer(offerBlob);
    showGate(false);
    showHandshake({
      title: 'Antwort senden',
      help: 'Schicke diesen Antwort-Link zurück an den Gastgeber. Danach seid ihr verbunden.',
      link: await linkFor(answer),
      reply: false,
    });
    return true;
  } catch (error) {
    showGate(true);
    showError('gate-error', error?.message || 'Einladung konnte nicht verarbeitet werden.');
    return false;
  } finally {
    setBusy(false);
  }
}

// A double click on „Übernehmen“ used to run two setRemoteDescription calls:
// the second one fails and paints an error over a connection that just worked.
let replyInFlight = false;

async function acceptReplyText(text) {
  if (replyInFlight) return false;
  replyInFlight = true;
  try {
    const block = webRtcBlockReason();
    if (block) {
      showError('handshake-error', block);
      return false;
    }
    const blob = await decodeAnyBlob(text);
    if (!blob) {
      showError('handshake-error', 'Das ist kein gültiger Antwort-Code.');
      showError('gate-error', 'Das ist kein gültiger Antwort-Code.');
      return false;
    }
    if (!webrtc) {
      // Reopening an old reply link: the offer that belonged to it is gone, so
      // say that in the gate instead of leaving a hidden panel with the error.
      clearInviteHash();
      showDefaultGate();
      showGate(true);
      showError('gate-error', 'Keine offene Einladung. Erstelle zuerst ein neues Spiel.');
      return false;
    }
    showError('handshake-error', '');
    setBusy(true, 'Verbindung wird hergestellt …');
    // Let the browser paint the spinner before the (possibly multi-second) wait.
    await nextPaint();
    try {
      await webrtc.acceptAnswer(blob);
      // Keep the spinner up until ICE/DTLS actually connected (or failed with a
      // readable reason). Without this, the panel looked frozen while the
      // connection attempt ran in the background.
      await webrtc.waitForConnection?.({ timeoutMs: 25000 });
      showError('handshake-error', '');
      clearInviteHash();
      return true;
    } catch (error) {
      showError('handshake-error', error?.message || 'Antwort konnte nicht übernommen werden.');
      // Keep the full object in the console as well, for a copyable diagnosis.
      console.error('[Homeworlds] Verbindungsaufbau fehlgeschlagen', {
        error: error?.message || String(error),
        diagnostics: globalThis.__hwDiagnostics?.(),
      });
      return false;
    } finally {
      setBusy(false);
    }
  } finally {
    replyInFlight = false;
  }
}

// --- Signalling (plan §6.1/§6.2/§6.3, §10) ------------------------------
//
// With `SIGNAL_URL` set the invite/reply copy-paste is replaced by a short room
// link: the two browsers exchange offer, answer and candidates over a WebSocket
// relay; the board itself keeps riding the DataChannel. An empty `SIGNAL_URL`
// leaves every function here unused, so the manual flow is untouched.

// The signal → clientId map is deliberately separate from `peers`: the peer
// registry is keyed by `PEER_ID` and holds at most two entries (including
// `self`). A `clientId` key there would count the guest as a third entry and
// reject it (§10.5). Key is the remote role, value the `clientId` the server
// reported.
const signalPeers = new Map();
let signal = null;
let signalRoomId = null;
let signalRoomHash = null;
let offerInFlight = false;
let lastShownSignalError = null;
let pendingSignalCandidates = [];

// A tiny queue between the socket callbacks and the async join flow: events
// (welcome, peer-joined) are handled immediately, while offer/answer/candidate
// bytes are either handed to a waiting `next()` or parked until one arrives.
function createSignalInbox() {
  const queue = [];
  const waiters = [];

  function deliver(message) {
    for (let i = 0; i < waiters.length; i += 1) {
      const waiter = waiters[i];
      if (!waiter.match(message)) continue;
      waiters.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    queue.push(message);
  }

  function next(match, { timeoutMs = SIGNAL_OFFER_TIMEOUT_MS, timeoutMessage } = {}) {
    const index = queue.findIndex(match);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
        reject(new Error(timeoutMessage || 'Zeitüberschreitung beim Signalisieren.'));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  function reset() {
    queue.length = 0;
    for (const waiter of waiters) clearTimeout(waiter.timer);
    waiters.length = 0;
  }

  return { deliver, next, reset };
}

function readSignalClientId() {
  try {
    const value = sessionStorage.getItem(SIGNAL_CLIENT_KEY);
    return typeof value === 'string' && value.length >= 8 ? value : null;
  } catch {
    return null;
  }
}

function storeSignalClientId(clientId) {
  try {
    sessionStorage.setItem(SIGNAL_CLIENT_KEY, clientId);
  } catch {
    /* sessionStorage can be unavailable; the tab then reconnects with a new id */
  }
}

// The guest remembers the room so a reload can rejoin it; the host deliberately
// does not (`roomId: null`), otherwise a host reload would revive an old link
// that no longer has a host (§6.4). Both remember the game and their role.
function readSignalSession() {
  try {
    const raw = sessionStorage.getItem(SIGNAL_ROOM_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const role = parsed.role === 'host' ? 'host' : 'guest';
    return {
      roomId: role === 'guest' && typeof parsed.roomId === 'string' ? parsed.roomId : null,
      role,
      gameId: typeof parsed.gameId === 'string' ? parsed.gameId : null,
    };
  } catch {
    return null;
  }
}

// `null` (or a guest entry without a valid room) removes the room state and
// keeps the `clientId` — a terminal error must not force a new socket identity.
function storeSignalSession(session) {
  try {
    const role = session?.role === 'host' ? 'host' : 'guest';
    const roomId = typeof session?.roomId === 'string' ? session.roomId : null;
    if (!session || (role === 'guest' && !isValidRoomId(roomId))) {
      sessionStorage.removeItem(SIGNAL_ROOM_KEY);
      return;
    }
    const stored = role === 'host'
      ? { role, gameId: session.gameId ?? gameId }
      : { roomId, role, gameId: session.gameId ?? gameId };
    sessionStorage.setItem(SIGNAL_ROOM_KEY, JSON.stringify(stored));
  } catch {
    /* sessionStorage can be unavailable; the room is then simply not remembered */
  }
}

// The signalling `client` parameter must match `^[A-Za-z0-9_-]{8,64}$`, which a
// dashless 22-character room id already does.
function ensureSignalClientId() {
  const existing = readSignalClientId();
  if (existing) return existing;
  const created = createRoomId();
  storeSignalClientId(created);
  return created;
}

// A short link keeps every other query parameter (`?game=`, …), drops a legacy
// `?room` and carries the room in the fragment. `baseUrl()` would carry the
// current query along, hence a real URL.
function roomLinkFor(roomId) {
  const url = new URL(location.href);
  url.searchParams.delete('room');
  url.hash = `${ROOM_HASH_PREFIX}${roomId}`;
  return url.toString();
}

// Single use: the guest copies the room into the tab state and drops it from
// the address bar *before* the WebSocket connect (§6.2). A reload then starts
// the resume gate instead of re-joining a room that is already full.
async function prepareRoomHash(roomId) {
  signalRoomHash = null;
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(roomId));
    signalRoomHash = [...new Uint8Array(digest).slice(0, 8)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    // No SubtleCrypto (or no secure context): the hash stays absent rather than
    // the room id leaking into the diagnostics.
    signalRoomHash = null;
  }
}

function clearRoomParam() {
  let url;
  try {
    url = new URL(location.href);
  } catch {
    return null;
  }
  const hash = url.hash || '';
  const hasRoomHash = hash.startsWith(ROOM_HASH_PREFIX);
  const fromHash = hasRoomHash ? hash.slice(ROOM_HASH_PREFIX.length) : null;
  const room = fromHash || url.searchParams.get('room');
  if (hasRoomHash) url.hash = '';
  if (!room) {
    if (hasRoomHash) clearAddressBar(url);
    return null;
  }
  url.searchParams.delete('room');
  clearAddressBar(url);
  return room;
}

// Drops the consumed room from the address bar. A failure is harmless: the tab
// state already holds the room, and the single-use guard is best effort.
function clearAddressBar(url) {
  try {
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  } catch {
    /* history is not available */
  }
}

// Close codes arrive as numbers in an `error` message and as strings on the
// WebSocket close frame; one normalised form keeps both paths identical.
function normalizeSignalCode(code) {
  const value = Number(code);
  return Number.isInteger(value) ? value : null;
}

const TERMINAL_SIGNAL_CODES = new Set([4000, 4001, 4004, 4005, 4006]);

// One German line per terminal code (§6.5). The same text comes from the
// `error` message and from the close frame, so `showSignalFailure()` dedupes it.
function terminalSignalText(code, message) {
  if (code === 4006) return 'In einem anderen Tab geöffnet. Das Spiel läuft dort weiter.';
  if (code === 4004) return 'Diese Einladung ist abgelaufen. Erstelle einen neuen Link.';
  if (code === 4001) return 'Dieser Raum ist bereits voll.';
  if (code === 4000 || code === 4005) return 'Die Signalisierung wurde abgelehnt. Nutze den manuellen Link.';
  return `Signalisierung beendet${code === null ? '' : ` (${code})`}: ${message || 'unbekannter Fehler'}`;
}

// One visible error plus the manual way out (§6.5). Repeated reports of the same
// failure (a `room-expired` message and the matching close code, say) must not
// stack up.
function showSignalFailure(message, { fallback = true } = {}) {
  const text = message || 'Signalisierung fehlgeschlagen.';
  if (text === lastShownSignalError) return;
  lastShownSignalError = text;
  showGate(true);
  showError('gate-error', text);
  ui.setGateFallback(fallback);
}

function clearSignalFailure() {
  lastShownSignalError = null;
  ui.setGateFallback(false);
}

// Drop every non-self entry from the peer registry and the source bookkeeping
// that keeps it alive. Used only for the reload race: the board key of the
// reloaded guest is gone with its page, so nothing else can clear it (§6.4).
function dropSignalOpponentPeer() {
  let removed = false;
  for (const id of peers.ids) {
    if (id === PEER_ID) continue;
    peers.remove(id);
    peerSources.delete(id);
    removed = true;
  }
  if (!removed) return;
  opponentName = null;
  updateStatus();
}

function stopSignalling() {
  const client = signal;
  signalRestoring = false;
  signal = null;
  signalRoomId = null;
  pendingSignalCandidates = [];
  if (client) {
    try {
      client.close();
    } catch {
      /* already gone */
    }
  }
}

function startSignalling({ roomId, clientId, role }) {
  stopSignalling();
  const inbox = createSignalInbox();
  signalRoomId = roomId;
  prepareRoomHash(roomId);

  signal = createSignallingClient({
    url: SIGNAL_URL,
    roomId,
    clientId,
    role,
    onMessage: (message) => {
      inbox.deliver(message);
      handleIncomingSignal(message, role);
    },
    onStatus: (status) => {
      // WS-only reconnect: same room, same clientId, same PC and DataChannel.
      // Nothing here may call `attachWebRtc()`/`teardownWebRtc()` or send a
      // second `hello`/`sync` — the connection never went down (§6.4).
      if (status === 'reconnecting') {
        signalRestoring = true;
        updateStatus();
        return;
      }
      if (status === 'open') {
        signalRestoring = false;
        clearSignalFailure();
        updateStatus();
        return;
      }
      if (status === 'failed') {
        signalRestoring = false;
        updateStatus();
        showSignalFailure('Der Signalisierungs-Server ist nicht erreichbar. Nutze den manuellen Link.');
      }
    },
    onError: (error) => {
      const code = normalizeSignalCode(error?.code);
      if (TERMINAL_SIGNAL_CODES.has(code)) {
        // Terminal: no retry. Only the room state goes, the clientId stays.
        storeSignalSession(null);
        showSignalFailure(terminalSignalText(code, error?.message), { fallback: code !== 4006 });
        return;
      }
      // `4002`/`4003` and a plain socket error reconnect and keep the room.
      if (!error?.terminal) return;
      showSignalFailure(
        `Signalisierung beendet: ${error.message || 'unbekannter Fehler'}. Nutze den manuellen Link.`,
      );
    },
  });
  signal.connect();
  return { client: signal, inbox };
}

// The signalling envelope validates `blob.sdp` as a string (plan §5), while the
// manual-link blob carries the whole `RTCSessionDescription` object. Wrap it on
// the way out and restore it on arrival, so both paths share one blob shape.
function toSignalBlob(blob) {
  if (!blob || typeof blob.sdp === 'string') return blob;
  return { ...blob, sdp: JSON.stringify(blob.sdp) };
}

function fromSignalBlob(blob) {
  if (!blob || typeof blob.sdp !== 'string') return blob;
  try {
    const parsed = JSON.parse(blob.sdp);
    if (parsed && typeof parsed === 'object') return { ...blob, sdp: parsed };
  } catch {
    /* plain SDP string: keep it as it is */
  }
  return blob;
}

function signalSendCandidates(candidates, ufrag) {
  if (!signal || !ufrag || !candidates?.length) return;
  signal.sendCandidates(candidates, ufrag);
}

// Host side: trickle out of the transport goes into small batches so the relay
// sees one message per flurry instead of one per candidate (§9.2). The handlers
// merge, so the hub keeps message/status delivery.
function wireSignalledWebRtc(transport, client = signal) {
  if (!transport) return transport;
  let batch = [];
  let batchUfrag = null;
  let timer = null;

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!batch.length) return;
    const pending = batch;
    const ufrag = batchUfrag;
    batch = [];
    if (client) client.sendCandidates(pending, ufrag);
    else signalSendCandidates(pending, ufrag);
  }

  transport.setHandlers({
    onCandidate: (candidate, ufrag) => {
      if (ufrag) batchUfrag = ufrag;
      if (candidate) batch.push(candidate);
      if (!candidate) flush();
      else if (!timer) timer = setTimeout(flush, SIGNAL_CANDIDATE_BATCH_MS);
    },
  });
  return transport;
}

function handleSignalCandidate(message) {
  if (!Array.isArray(message?.candidates) || !message.ufrag) return;
  if (!webrtc) {
    // The guest's transport is created in the same tick as the offer; anything
    // earlier is held until `createAnswer()` has set the remote description.
    pendingSignalCandidates.push(message);
    return;
  }
  webrtc.addIceCandidates(message.candidates, message.ufrag);
}

function flushPendingSignalCandidates() {
  const pending = pendingSignalCandidates;
  pendingSignalCandidates = [];
  if (!webrtc) return;
  for (const message of pending) webrtc.addIceCandidates(message.candidates, message.ufrag);
}

function handleIncomingSignal(message, role) {
  if (!message || typeof message !== 'object') return;
  switch (message.type) {
    case 'welcome':
      // A reconnecting host also learns from `welcome` that the guest is there
      // (no `peer-joined` on that path, §6.4). A live DataChannel means the
      // board never went down, so this is a WS-only reconnect: no second offer,
      // no new PC, no extra sync.
      if (role === 'host' && (message.peerCount ?? 0) >= 2 && !webrtc?.isConnected?.()) {
        sendSignalOffer({ replaced: false });
      }
      break;
    case 'peer-joined':
      // Separate map, never the peer registry (§10.5).
      signalPeers.set('guest', message.clientId || null);
      // Reload race (§6.4): a reloaded guest brings a new page-level `PEER_ID`
      // and a brand-new PC, so the stale entry must go before its `hello`.
      if (message.replaced === true) dropSignalOpponentPeer();
      scheduleGuestOffer({ replaced: message.replaced === true });
      break;
    case 'peer-left':
      signalPeers.delete(role === 'host' ? 'guest' : 'host');
      // The DataChannel may still be open; the transport status decides when the
      // peer leaves the registry, not the socket going quiet. A guest whose
      // board link died is in the host-missing state: say so and offer the
      // manual way out instead of a generic NAT error (§6.4/§6.5).
      if (role === 'guest' && !webrtc?.isConnected?.()) {
        showSignalFailure('Gastgeber ist nicht im Raum. Warte auf den neuen Link oder nutze den manuellen Link.');
      }
      break;
    case 'bye':
      // Two quite different sources: the server kicks a replaced socket (tab
      // duplicate / reload, terminal close `4006`) or the peer itself said
      // goodbye from `pagehide` over the relay. Only the close code separates
      // them, so `bye` stays silent here: the terminal `4006` handler clears
      // the room state, `peer-left` plus the DataChannel rule the board (§6.4).
      break;
    case 'room-full':
      storeSignalSession(null);
      showSignalFailure(terminalSignalText(4001));
      break;
    case 'room-expired':
      storeSignalSession(null);
      showSignalFailure(terminalSignalText(4004));
      break;
    case 'answer':
      if (role === 'host' && message.blob) acceptSignalAnswer(fromSignalBlob(message.blob));
      break;
    case 'candidate':
      handleSignalCandidate(message);
      break;
    case 'error': {
      const code = message.code === undefined || message.code === null ? '' : ` (${message.code})`;
      showSignalFailure(`Signalisierungs-Fehler${code}: ${message.message || 'unbekannt'}`);
      break;
    }
    default:
      break;
  }
}

async function acceptSignalAnswer(blob) {
  if (!webrtc) return;
  try {
    setBusy(true, 'Verbindung wird hergestellt …');
    await webrtc.acceptAnswer(blob);
    await webrtc.waitForConnection?.({ timeoutMs: 25000 });
    showError('handshake-error', '');
    hideHandshake();
  } catch (error) {
    showError('handshake-error', error?.message || 'Antwort konnte nicht übernommen werden.');
    console.error('[Homeworlds] Signal-Verbindung fehlgeschlagen', {
      error: error?.message || String(error),
      diagnostics: globalThis.__hwDiagnostics?.(),
    });
  } finally {
    setBusy(false);
  }
}

// A joining guest can mean two very different things (§6.4): a WS-only
// reconnect (page alive, PC/DataChannel open in the same tab → do nothing) or a
// reload (new page, new PC → fresh offer). `peer-joined.replaced` cannot tell
// them apart and the reloaded guest's DataChannel often closes a moment *after*
// `peer-joined`, so a still-connected PC gets a short settle window before it
// is declared dead.
let guestOfferTimer = null;
function scheduleGuestOffer({ replaced = false, delayMs = 2000 } = {}) {
  clearTimeout(guestOfferTimer);
  // `replaced` means the old socket was still open: tab duplicate or the reload
  // race. The old page is on its way out, so its PC is never the one to reuse —
  // build a fresh one and offer at once (§6.4).
  if (replaced) {
    void offerOnFreshHostTransport();
    return;
  }
  if (!webrtc || !webrtc.isConnected?.()) {
    // First guest of a new room, or a PC that already reported dead.
    void offerOnFreshHostTransport();
    return;
  }
  // Same page reconnected its socket (WS-only): its PC/DataChannel is alive, so
  // nothing is rebuilt or re-synced. A reload whose old socket had already
  // closed looks identical for a moment — if the PC dies inside the grace
  // window, this turns into a fresh offer instead.
  guestOfferTimer = setTimeout(() => {
    guestOfferTimer = null;
    if (webrtc?.isConnected?.()) return;
    void offerOnFreshHostTransport();
  }, delayMs);
}

// Drop the stale board peer and the dead PC, then offer on a fresh one.
// `teardownWebRtc()` also removes the old transport from `hub` and
// `syncedTransports`, so the new connection syncs exactly once (§6.4).
async function offerOnFreshHostTransport() {
  try {
    dropSignalOpponentPeer();
    teardownWebRtc();
    const transport = attachWebRtc(
      createWebRtcTransport({ role: 'host', gameId, trickle: true, iceServers: await getIceServers() }),
    );
    wireSignalledWebRtc(transport);
    await sendSignalOffer();
  } catch (error) {
    showGate(true);
    showError('gate-error', error?.message || 'Neues Angebot konnte nicht gesendet werden.');
  }
}

async function sendSignalOffer({ replaced = false } = {}) {
  if (!webrtc || offerInFlight) return;
  offerInFlight = true;
  try {
    const open = webrtc.isConnected?.() === true;
    // `replaced` with an open channel means the guest reloaded: the DataChannel
    // still looks open, so renegotiate on the live PC instead of tearing it down
    // (§6.1). A fresh offer builds a new PC either way.
    signal?.beginRenegotiation();
    const offer = open && replaced ? await webrtc.renegotiate() : await webrtc.createOffer();
    signal?.send({ type: 'offer', blob: toSignalBlob(offer) });
    if (open) hideHandshake();
  } catch (error) {
    showGate(true);
    showError('gate-error', error?.message || 'Angebot konnte nicht gesendet werden.');
  } finally {
    offerInFlight = false;
  }
}

function showSignalHandshake(title, help) {
  showGate(false);
  showHandshake({ title, help, link: signalRoomId ? roomLinkFor(signalRoomId) : '', reply: false, signal: true });
}

// Guest side: room in the tab state, short link out of the address bar, then the
// room handshake (§6.2).
async function joinViaSignal(roomId) {
  if (missingName()) return false;
  const block = webRtcBlockReason();
  if (block) {
    showError('gate-error', block);
    return false;
  }
  if (!isValidRoomId(roomId)) {
    showSignalFailure('Der Einladungs-Link ist ungültig oder unvollständig.', { fallback: false });
    return false;
  }
  // A same-browser tab is already connected over BroadcastChannel: starting a
  // WebSocket now would only produce a duplicate, second connection (§10.5).
  if (peers.size() > 1) {
    stopSignalling();
    showGate(false);
    return true;
  }

  clearSignalFailure();
  showError('gate-error', '');
  setBusy(true, 'Verbindung wird aufgebaut …');
  try {
    setResumeSkipped(false);
    const clientId = ensureSignalClientId();
    storeSignalSession({ roomId, role: 'guest', gameId });
    const { inbox } = startSignalling({ roomId, clientId, role: 'guest' });
    const welcome = await inbox.next((message) => message.type === 'welcome', {
      timeoutMs: SIGNAL_WELCOME_TIMEOUT_MS,
      timeoutMessage: 'Der Signalisierungs-Server antwortet nicht. Nutze den manuellen Link.',
    });
    if ((welcome.peerCount ?? 0) < 2) {
      throw new Error('Gastgeber ist nicht im Raum. Bitte den Link erneut öffnen oder den manuellen Link verwenden.');
    }
    const offerMessage = await inbox.next((message) => message.type === 'offer', {
      timeoutMs: SIGNAL_OFFER_TIMEOUT_MS,
      timeoutMessage: 'Der Gastgeber hat kein Angebot geschickt. Nutze den manuellen Link.',
    });
    await acceptSignalOffer(fromSignalBlob(offerMessage.blob));
    return true;
  } catch (error) {
    showSignalFailure(error?.message || 'Einladung konnte nicht angenommen werden.');
    return false;
  } finally {
    setBusy(false);
  }
}

async function acceptSignalOffer(blob) {
  if (!blob || !blob.sdp) throw new Error('Ungültige Einladung über den Signalisierungs-Kanal.');
  // Clear the old peer/transport before the new handshake so a reload does not
  // reject the fresh offer (§6.2 step 5).
  teardownWebRtc();
  switchGame(blob.gameId || gameId);
  // The host names the game, so the guest's stored room only learns its
  // `gameId` here — after the offer, before the reload could happen (§6.4).
  if (signalRoomId) storeSignalSession({ roomId: signalRoomId, role: 'guest', gameId });
  setLocalRole('guest');
  setActive(true);
  const transport = attachWebRtc(
    createWebRtcTransport({ role: 'guest', gameId, trickle: true, iceServers: await getIceServers() }),
  );
  wireSignalledWebRtc(transport);
  const answer = await transport.createAnswer(blob);
  // Only now is the remote description set, so buffered candidates are accepted.
  flushPendingSignalCandidates();
  signal?.send({ type: 'answer', blob: toSignalBlob(answer) });
  // The gate was up for the name; the board takes over now.
  showGate(false);
  hideHandshake();
  clearSignalFailure();
}

// Host: new game, new room, one offer per guest join.
async function createGameViaSignal() {
  if (missingName()) return;
  const block = webRtcBlockReason();
  if (block) {
    showError('gate-error', block);
    return;
  }
  if (!SIGNAL_URL) {
    await createGame();
    return;
  }
  if (peers.size() > 1) {
    // BroadcastChannel already has a peer in this browser: no second socket.
    showGate(false);
    return;
  }

  clearSignalFailure();
  showError('gate-error', '');
  setBusy(true, 'Neues Spiel wird vorbereitet …');
  try {
    setResumeSkipped(false);
    switchGame(newGameId(), { fresh: true });
    setLocalRole('host');
    setActive(true);
    // `attachWebRtc()` runs before the offer (it wires `hub`/status), and only
    // on the first build: a reconnect keeps the existing transport (§6.1).
    const transport = attachWebRtc(
      createWebRtcTransport({ role: 'host', gameId, trickle: true, iceServers: await getIceServers() }),
    );
    wireSignalledWebRtc(transport);
    const roomId = createRoomId();
    const clientId = ensureSignalClientId();
    storeSignalSession({ roomId, role: 'host', gameId });
    startSignalling({ roomId, clientId, role: 'host' });
    showSignalHandshake(
      'Einladung teilen',
      'Teile diesen kurzen Link. Dein Gegenüber öffnet ihn und ist dabei – nichts kopieren, keine Antwort einfügen.',
    );
  } catch (error) {
    showGate(true);
    showError('gate-error', error?.message || 'Verbindung konnte nicht aufgebaut werden.');
  } finally {
    setBusy(false);
  }
}

// Resume of the *same* game (§10.4): the host opens a new room, the guest
// rejoins the room it was in. Without `SIGNAL_URL` this is the manual flow.
async function reconnectViaSignal() {
  if (!SIGNAL_URL) {
    await reconnect();
    return;
  }
  if (missingName()) return;
  const block = webRtcBlockReason();
  if (block) {
    showError('gate-error', block);
    return;
  }
  // The stored guest session wins over `localRole`: a reloaded tab may carry a
  // stale `?game` in its URL (the room link keeps the host's old parameters),
  // so `localRole` can read "host" even though this tab is the guest. Rejoining
  // the remembered room is the correct resume (§6.4); the offer then restores
  // the real `gameId` and with it the saved board.
  const session = readSignalSession();
  if (session?.role === 'guest' && isValidRoomId(session.roomId)) {
    await joinViaSignal(session.roomId);
    return;
  }

  clearSignalFailure();
  showError('gate-error', '');
  setResumeSkipped(false);
  setBusy(true, 'Verbindung wird wiederhergestellt …');
  try {
    // Same gameId, so the saved board is kept — no `switchGame(..., { fresh })`.
    const transport = attachWebRtc(
      createWebRtcTransport({ role: 'host', gameId, trickle: true, iceServers: await getIceServers() }),
    );
    wireSignalledWebRtc(transport);
    const roomId = createRoomId();
    const clientId = ensureSignalClientId();
    storeSignalSession({ roomId, role: 'host', gameId });
    startSignalling({ roomId, clientId, role: 'host' });
    showSignalHandshake(
      'Verbindung erneuern',
      'Dieselbe Partie: Teile diesen neuen Link. Der Spielstand bleibt erhalten.',
    );
  } catch (error) {
    showGate(true);
    showError('gate-error', error?.message || 'Verbindung konnte nicht erneuert werden.');
  } finally {
    setBusy(false);
  }
}

// The visible way out of every signalling failure (§6.5). Host: build a full
// manual offer (no room id in it); guest: back to the paste-the-invite gate.
async function useManualLinkFallback() {
  stopSignalling();
  clearSignalFailure();
  storeSignalSession(null);
  showError('gate-error', '');
  if (localRole === 'guest') {
    showDefaultGate();
    showGate(true);
    return;
  }
  if (missingName()) return;
  setBusy(true, 'Manueller Link wird vorbereitet …');
  try {
    const transport = attachWebRtc(createWebRtcTransport({ role: 'host', gameId, iceServers: await getIceServers() }));
    const offer = await transport.createOffer();
    showGate(false);
    showHandshake({
      title: 'Einladung teilen',
      help: 'Manueller Modus: Sende diesen Link und füge danach die Antwort unten ein.',
      link: await linkFor(offer),
      reply: true,
    });
  } catch (error) {
    showGate(true);
    showError('gate-error', error?.message || 'Manueller Link konnte nicht erzeugt werden.');
  } finally {
    setBusy(false);
  }
}

async function joinFromText(text) {
  const blob = await decodeAnyBlob(text);
  if (!blob || !blob.sdp) {
    showError('gate-error', 'Das ist kein gültiger Einladungs-Code.');
    return;
  }
  const block = webRtcBlockReason();
  if (block) {
    showError('gate-error', block);
    return;
  }
  if (missingName()) return;
  if (blob.role === 'guest') {
    await acceptReplyText(text);
    return;
  }
  await joinAsGuest(blob);
}

// --- JSON export / import fallback (ticket 13) --------------------------
//
// The escape hatch when WebRTC is impossible: a pure JSON blob hand-copied
// through any chat. It never requires a peer connection. Kept in its own
// section so sibling tickets can merge without touching it.

function exportBoard() {
  const json = exportDocument(doc);
  const out = $('export-output');
  if (out) out.value = json;
  const copy = navigator.clipboard?.writeText?.(json);
  if (copy) {
    copy.catch(() => out?.select());
  } else {
    out?.select();
  }
  showError('import-error', '');
}

function downloadBoard() {
  const out = $('export-output');
  const json = out?.value || exportDocument(doc);
  if (out && !out.value) out.value = json;
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `homeworlds-${gameId}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function importBoard() {
  const raw = $('import-input')?.value || '';
  const restored = importDocument(raw, { fallbackGameId: gameId });
  if (!restored) {
    showError('import-error', 'Ungültiges Board-JSON. Bitte den Code vollständig einfügen.');
    return;
  }
  showError('import-error', '');
  // Adopt the imported identity so a re-export keeps matching the opponent.
  if (restored.gameId && restored.gameId !== gameId) {
    gameId = restored.gameId;
    store.rememberGameId(gameId);
    useBroadcast(gameId);
  }
  // An imported board from before the world was widened needs re-homing too.
  setDocument(migrateBoard(restored));
}

// --- Local operations ---------------------------------------------------

function handleOperation(op) {
  switch (op.type) {
    case 'move':
      // Moving a piece claims it: it will point away from this player.
      dispatch(buildPieceMessage(doc, op.id, { x: op.x, y: op.y, owner: localRole }, PEER_ID));
      break;
    case 'flip':
      dispatch(buildFlipMessage(doc, op.id, PEER_ID, localRole));
      break;
    case 'send-home':
      dispatch(buildSendHomeMessage(doc, op.id, PEER_ID));
      break;
    case 'camera':
      dispatch(buildCameraMessage(doc, op.camera, PEER_ID));
      break;
    case 'cursor':
      sendPresence(buildCursorMessage(op.cursor?.x, op.cursor?.y));
      break;
    case 'drag':
      sendPresence(buildDragMessage(op.phase === 'end' ? null : op.id));
      break;
    default:
      break;
  }
}

// --- Init ---------------------------------------------------------------

renderer.render(doc);
updateZoom();
requestAnimationFrame(() => {
  renderer.measure();
  if (!restored) {
    // No saved board: fit the play field on screen immediately.
    renderer.fitToWorld();
  } else {
    // A restored camera may predate the current play field (the world or the
    // Bank may have changed); keep it inside so the Bank stays off the board.
    const camera = renderer.clampCamera(doc.camera);
    if (camera.x !== doc.camera.x || camera.y !== doc.camera.y || camera.zoom !== doc.camera.zoom) {
      setDocument({ ...doc, camera: { ...doc.camera, ...camera } });
    }
  }
  // The first paint is done: cancel the slow-load spinner and hide it.
  clearTimeout(globalThis.__hwLoadTimer);
  const overlay = $('busy');
  if (overlay) overlay.dataset.ready = '1';
  setBusy(false);
});

// Leaving the page is a clean goodbye, not a reconnect: send `bye` while the
// socket is still open, then close it, then persist the board (§6.4). Without
// the `bye` the other peer waits for the WebSocket timeout.
addEventListener('pagehide', () => {
  try {
    signal?.send?.({ type: 'bye' });
  } catch {
    /* socket already gone */
  }
  try {
    signal?.close?.();
  } catch {
    /* socket already gone */
  }
  signal = null;
  flushSave();
});

$('reset')?.addEventListener('click', () => {
  const confirmed = window.confirm(
    'Wirklich zurücksetzen? Alle 36 Steine gehen in die Bank zurück und der Gegner sieht denselben Zustand.',
  );
  if (!confirmed) return;
  dispatch(buildResetMessage(doc, PEER_ID));
});

$('create-game')?.addEventListener('click', () => createGameViaSignal());
$('reconnect')?.addEventListener('click', () => reconnectViaSignal());
$('resume-reconnect')?.addEventListener('click', () => reconnectViaSignal());
$('gate-manual-fallback')?.addEventListener('click', () => useManualLinkFallback());
$('manual-fallback')?.addEventListener('click', () => useManualLinkFallback());
$('leave-game')?.addEventListener('click', () => leaveGame());
$('join-game')?.addEventListener('click', () => joinFromText($('join-input')?.value));
$('gate-accept-invite')?.addEventListener('click', async () => {
  // A room invite needs no blob: the offer arrives over the signalling channel.
  const room = ui.pendingRoom;
  if (room) {
    if (await joinViaSignal(room)) ui.pendingRoom = null;
    return;
  }
  const blob = ui.pendingInvite;
  if (!blob) return;
  if (await joinAsGuest(blob)) ui.pendingInvite = null;
});
$('accept-reply')?.addEventListener('click', () => acceptReplyText($('reply-input')?.value));
$('copy-diagnostics')?.addEventListener('click', async () => {
  const text = JSON.stringify(globalThis.__hwDiagnostics?.() || {}, null, 2);
  // Always print it, so it can be selected by hand if the clipboard is blocked.
  console.info('[Homeworlds] Diagnose', text);
  try {
    await navigator.clipboard.writeText(text);
    const btn = $('copy-diagnostics');
    if (btn) {
      btn.textContent = 'Diagnose kopiert!';
      setTimeout(() => {
        btn.textContent = 'Diagnose kopieren';
      }, 1500);
    }
  } catch {
    // The console line above is the fallback.
  }
});
$('gate-skip')?.addEventListener('click', () => {
  if (resumeGateShown) setResumeSkipped(true);
  resumeGateShown = false;
  setActive(true);
  showGate(false);
});

// "Steuerung" dialog: open from the toolbar, close by button, backdrop or Esc.
$('controls-open')?.addEventListener('click', () => showControls(true));
$('controls-close')?.addEventListener('click', () => showControls(false));
$('controls')?.addEventListener('click', (event) => {
  if (event.target === $('controls')) showControls(false);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') showControls(false);
});

// ticket 13: JSON export/import fallback
$('export-board')?.addEventListener('click', () => exportBoard());
$('download-board')?.addEventListener('click', () => downloadBoard());
$('import-board')?.addEventListener('click', () => importBoard());

$('copy-link')?.addEventListener('click', async () => {
  const value = $('handshake-link')?.value || '';
  try {
    await navigator.clipboard.writeText(value);
    const btn = $('copy-link');
    if (btn) {
      btn.textContent = 'Kopiert!';
      setTimeout(() => {
        btn.textContent = 'Kopieren';
      }, 1500);
    }
  } catch {
    $('handshake-link')?.select();
  }
});

// --- Fallback warnings (ticket 13) --------------------------------------

// Opening the page straight from disk means no secure context: WebRTC needs
// HTTPS, but same-browser tab sync (BroadcastChannel) and JSON exchange work.
if (location.protocol === 'file:') {
  const warn = $('file-warning');
  if (warn) warn.hidden = false;
}

// A browser without WebRTC — or a page opened from `file://` — can still use
// the board, the tab sync and JSON, but not peer connections.
if (webRtcBlockReason()) {
  const notice = $('gate-webrtc');
  if (notice) notice.hidden = false;
}

// Opening a host invite link asks the guest for a name before joining, then
// produces the reply. A reply link is handled immediately (the host already
// named themselves when creating the game).
// A `#room=` invite (legacy `?room=`) wins over both the hash invite and the resume gate (§6.2,
// §10.4): the room is taken into the tab state and removed from the address bar
// *here*, long before any WebSocket connect. A reload then resumes instead of
// joining a room that is already full.
const roomFromUrl = clearRoomParam();
if (roomFromUrl) {
  // `?room` is consumed into the tab state before any socket exists, so a
  // reload resumes this room instead of re-joining a full one (§6.2/§6.4).
  ensureSignalClientId();
  storeSignalSession({ roomId: roomFromUrl, role: 'guest', gameId });
}

const hasInvite = /#hw2?=/.test(location.hash || '');
if (roomFromUrl && SIGNAL_URL) {
  showGate(false);
  if (!isValidRoomId(roomFromUrl)) {
    showDefaultGate();
    showSignalFailure('Der Einladungs-Link ist ungültig oder unvollständig.', { fallback: false });
  } else {
    // No silent join: the guest enters a name first, exactly like a hash invite.
    ui.showRoomInviteGate(roomFromUrl);
  }
} else if (roomFromUrl) {
  // A room link on a page without a configured relay: say so instead of silently
  // falling back to the manual gate.
  showGate(true);
  showError('gate-error', 'Einladungs-Links sind auf dieser Seite nicht aktiviert. Bitte den manuellen Link verwenden.');
} else if (hasInvite) {
  showGate(false);
  // Decoding runs through the async codec, so answer outside the sync flow.
  (async () => {
    const blob = await decodeFragment(location.hash);
    if (!blob) {
      showError('gate-error', 'Der Einladungs-Link ist ungültig oder unvollständig.');
      showGate(true);
      return;
    }
    // On `file://` (or without WebRTC) the warning is shown and no peer
    // connection is attempted; tab sync and JSON exchange still work.
    if (webRtcBlockReason()) return;
    if (blob.role === 'guest') {
      const accepted = await acceptReplyText(location.hash);
      if (!accepted) {
        showDefaultGate();
        showGate(true);
      }
    } else {
      // Ask for the guest's name before the connection is set up. Joining
      // directly would silently use the default "Gast" without showing the gate.
      showInviteGate(blob);
    }
  })();
} else if (!isActive) {
  showGate(true);
} else if (!resumeSkipped()) {
  // A saved game with no live peer: offer a fresh handshake instead of leaving
  // the board silently "Nicht verbunden" behind a hidden gate after a reload.
  resumeGateShown = true;
  showResumeGate();
} else {
  showGate(false);
}
