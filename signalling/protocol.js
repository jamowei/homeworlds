// signalling/protocol.js
//
// Pure protocol layer for the Cloudflare signalling channel (plan §5, §9.1).
// No DOM, no storage, no network: every function here is deterministic except
// `createRoomId()`, which draws 16 bytes from `crypto.getRandomValues`.
//
// The room id is the secret of a room. It is 16 random bytes, base64url with
// no padding, which always yields exactly 22 characters. The validator accepts
// 22–64 characters so a future format can carry a longer id, but it also
// decodes the value and requires at least 16 bytes back — a short string that
// merely matches the regex is not a room id.
//
// Message validation returns a verdict instead of throwing, because the caller
// has to know *how* a message failed: an unknown `type` is dropped silently
// (plan §5, one classification only), a malformed message is `4002`, and a
// wrong role or a board message on the signalling channel is `4005`.

const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{22,64}$/u;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/u;

export const ROLES = ['host', 'guest'];
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const MIN_ROOM_ID_BYTES = 16;
export const ROOM_ID_LENGTH = 22;

// Types a client may send to the worker. Everything else is either unknown
// (dropped) or a server/board type (protocol error).
const CLIENT_TYPES = new Set(['offer', 'answer', 'candidate', 'bye']);
const SERVER_TYPES = new Set([
  'welcome',
  'peer-joined',
  'peer-left',
  'room-full',
  'room-expired',
  'error',
]);
// Board traffic never travels over signalling (plan §5/§11).
const BOARD_TYPES = new Set(['move', 'flip', 'sync', 'hello']);

export const ERROR_CODES = Object.freeze({
  INVALID_PARAMETER: '4000',
  ROOM_FULL: '4001',
  INVALID_MESSAGE: '4002',
  RATE_LIMITED: '4003',
  ROOM_EXPIRED: '4004',
  PROTOCOL: '4005',
  REPLACED: '4006',
});

// Terminal codes end a session for good (plan §5, §11). `4002`/`4003` close
// the socket but allow a reconnect.
const TERMINAL_CODES = new Set(['4000', '4001', '4004', '4005', '4006']);

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function bytesToBase64Url(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64[b0 >> 2];
    out += B64[((b0 & 0x03) << 4) | (b1 === undefined ? 0 : b1 >> 4)];
    if (b1 === undefined) break;
    out += B64[((b1 & 0x0f) << 2) | (b2 === undefined ? 0 : b2 >> 6)];
    if (b2 === undefined) break;
    out += B64[b2 & 0x3f];
  }
  return out;
}

// Length in bytes of a base64url string, ignoring `=` padding. Used only for
// the "at least 16 bytes" check, so an exact byte-length decoder is not needed.
function base64UrlByteLength(text) {
  const s = text.replace(/=+$/u, '');
  if (s.length % 4 === 1) return -1;
  // floor(n * 6 / 8) bytes: 22 chars -> 16, 20 chars -> 15, 21 -> 15.
  return Math.floor((s.length * 6) / 8);
}

export function isValidRole(value) {
  return typeof value === 'string' && ROLES.includes(value);
}

export function isValidRoomId(value) {
  if (typeof value !== 'string' || !ROOM_ID_PATTERN.test(value)) return false;
  return base64UrlByteLength(value) >= MIN_ROOM_ID_BYTES;
}

export function isValidClientId(value) {
  return typeof value === 'string' && CLIENT_ID_PATTERN.test(value);
}

export function isTerminalCode(code) {
  return TERMINAL_CODES.has(String(code));
}

// 16 random bytes -> base64url without padding. 16 bytes always encodes to
// 22 characters (ceil(16/3)*4 = 24, minus two `=` padding characters).
export function createRoomId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function isWithinSizeLimit(text) {
  if (typeof text !== 'string') return false;
  if (text.length > MAX_MESSAGE_BYTES) return false; // cheap ASCII fast path
  return new TextEncoder().encode(text).length <= MAX_MESSAGE_BYTES;
}

export function encodeSignal(message) {
  return JSON.stringify(message);
}

// Parses a signalling envelope. Returns null for anything that is not JSON or
// not a plain object (arrays, primitives) — the caller turns that into `4002`.
export function decodeSignal(text) {
  if (typeof text !== 'string') return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

// A full WebRTC blob: `{v:1, role, gameId, sdp}`. `createAnswer()` and
// `acceptAnswer()` stay untouched, so this is exactly the manual-link shape.
function isValidBlob(blob) {
  return (
    isPlainObject(blob) &&
    blob.v === 1 &&
    isValidRole(blob.role) &&
    isNonEmptyString(blob.gameId) &&
    isNonEmptyString(blob.sdp)
  );
}

function invalid(reason) {
  return { ok: false, code: ERROR_CODES.INVALID_MESSAGE, reason };
}

function protocolError(reason) {
  return { ok: false, code: ERROR_CODES.PROTOCOL, reason };
}

function validateCandidate(message) {
  if (!Array.isArray(message.candidates)) return invalid('candidates must be an array');
  for (const candidate of message.candidates) {
    if (candidate === null) return invalid('candidate must not be null');
    if (typeof candidate !== 'object' && typeof candidate !== 'string') {
      return invalid('candidate must be an object or string');
    }
  }
  // The `ufrag` is mandatory: the receiver filters batches by SDP generation
  // and the ufrag cannot be recovered from the a-lines alone (plan §5/§9.3).
  if (!isNonEmptyString(message.ufrag)) return invalid('ufrag is required');
  return {
    ok: true,
    type: 'candidate',
    payload: { candidates: message.candidates, ufrag: message.ufrag },
  };
}

// Validates a message sent *by a client* over signalling.
//
// Returns:
//   { ok: true, type, payload }              — relayer can forward it
//   { ok: false, code: null, reason }        — unknown type: drop, no close
//   { ok: false, code: '4002', reason }      — malformed / too large
//   { ok: false, code: '4005', reason }      — wrong role or protocol error
export function validateSignalMessage(message, { role } = {}) {
  if (!isPlainObject(message)) return invalid('message must be a JSON object');
  if (!isValidRole(role)) return protocolError('invalid sender role');

  const type = message.type;
  if (typeof type !== 'string') return invalid('type is required');

  // Exactly one classification: an unknown type is dropped without a close.
  if (!CLIENT_TYPES.has(type)) {
    if (SERVER_TYPES.has(type) || BOARD_TYPES.has(type)) {
      return protocolError(`type ${type} is not accepted from a client`);
    }
    return { ok: false, code: null, reason: `unknown type ${type}` };
  }

  if (type === 'offer') {
    if (role !== 'host') return protocolError('only the host offers');
    if (!isValidBlob(message.blob)) return invalid('offer needs a full blob');
    return { ok: true, type, payload: { blob: message.blob } };
  }

  if (type === 'answer') {
    if (role !== 'guest') return protocolError('only the guest answers');
    if (!isValidBlob(message.blob)) return invalid('answer needs a full blob');
    return { ok: true, type, payload: { blob: message.blob } };
  }

  if (type === 'candidate') return validateCandidate(message);

  // bye carries no payload; extra fields are ignored, the type is enough.
  return { ok: true, type: 'bye', payload: {} };
}

export function signalError(code, message) {
  return { type: 'error', code: String(code), message: String(message) };
}
