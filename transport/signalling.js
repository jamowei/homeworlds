// transport/signalling.js
//
// WebSocket signalling client for the Cloudflare relay (plan §6.4/§9.2).
// It owns the socket, the pre-open buffer, the reconnect backoff and the
// generation counter. It deliberately contains no WebRTC and no DOM logic:
// the app decides when to call `renegotiate()`/`acceptRenegotiation()` and
// calls `beginRenegotiation()` first so stale offers can be discarded.
//
// A message may be sent before the socket is open. The buffer is bounded: on
// overflow the client reports an error and clears the buffer instead of
// silently dropping the oldest message (which could be the offer).
//
// Reconnect policy: terminal close codes 4000/4001/4004/4005/4006 stop for
// good. 4002 and 4003 close the socket but are not terminal. Every other
// unexpected close retries with 1/2/4/8/15 s backoff and stops after six
// attempts. `close()` is always final and never retries.

import { decodeSignal, encodeSignal, isTerminalCode } from '../signalling/protocol.js';

export const MAX_BUFFERED_MESSAGES = 32;
export const BACKOFF_MS = Object.freeze([1000, 2000, 4000, 8000, 15000]);
export const MAX_RECONNECT_ATTEMPTS = 6;

const WS_CONNECTING = 0;
const WS_OPEN = 1;

function requireString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function buildUrl(url, roomId, clientId, role) {
  const target = new URL(url);
  target.searchParams.set('room', roomId);
  target.searchParams.set('client', clientId);
  target.searchParams.set('role', role);
  target.hash = '';
  return target.toString();
}

export function createSignallingClient({
  url,
  roomId,
  clientId,
  role,
  onMessage = () => {},
  onStatus = () => {},
  onError = () => {},
  WebSocket: WebSocketImpl = globalThis.WebSocket,
  setTimeout: setTimeoutImpl = globalThis.setTimeout,
  clearTimeout: clearTimeoutImpl = globalThis.clearTimeout,
} = {}) {
  requireString(url, 'url');
  requireString(roomId, 'roomId');
  requireString(clientId, 'clientId');
  if (role !== 'host' && role !== 'guest') {
    throw new TypeError('role must be "host" or "guest"');
  }

  let socket = null;
  let status = 'closed';
  let generation = 0;
  let buffer = [];
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let closedByUser = false;
  let lastError = null;

  function setStatus(next) {
    status = next;
    onStatus(next);
  }

  function reportError(error) {
    lastError = error;
    onError(error);
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeoutImpl(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function isOpen() {
    return status === 'open' && socket !== null && socket.readyState === WS_OPEN;
  }

  function flushBuffer() {
    if (!isOpen() || buffer.length === 0) return;
    const pending = buffer;
    buffer = [];
    for (const message of pending) {
      try {
        socket.send(encodeSignal(message));
      } catch (error) {
        reportError({
          code: 'send-failed',
          message: 'could not send a buffered signalling message',
          terminal: false,
          cause: error,
        });
      }
    }
  }

  function handleMessage(data) {
    if (typeof data !== 'string') {
      reportError({
        code: 'invalid-message',
        message: 'signalling message must be text',
        terminal: false,
      });
      return;
    }
    const message = decodeSignal(data);
    if (!message) {
      reportError({
        code: 'invalid-message',
        message: 'signalling message is not valid JSON',
        terminal: false,
      });
      return;
    }
    if (message.type === 'error') {
      const error = {
        code: message.code === undefined || message.code === null ? null : String(message.code),
        message: String(message.message ?? ''),
        terminal: isTerminalCode(message.code),
      };
      lastError = error;
      onError(error);
    }
    onMessage(message);
  }

  function scheduleReconnect() {
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      const error = {
        code: null,
        message: 'signalling reconnect limit reached',
        terminal: true,
      };
      lastError = error;
      setStatus('failed');
      onError(error);
      return;
    }
    const delay = BACKOFF_MS[Math.min(reconnectAttempts, BACKOFF_MS.length - 1)];
    reconnectAttempts += 1;
    setStatus('reconnecting');
    reconnectTimer = setTimeoutImpl(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function handleClose(event) {
    const code = event?.code;
    const reason = typeof event?.reason === 'string' ? event.reason : '';
    socket = null;
    buffer = [];

    if (code === 1000) {
      clearReconnectTimer();
      setStatus('closed');
      return;
    }

    if (isTerminalCode(code)) {
      clearReconnectTimer();
      const previous = lastError && (lastError.code === null || String(lastError.code) === String(code))
        ? lastError
        : null;
      const error = {
        code: String(code),
        message: reason || previous?.message || 'signalling connection closed',
        terminal: true,
      };
      lastError = error;
      setStatus('failed');
      if (!previous) onError(error);
      return;
    }

    const previous = lastError && (lastError.code === null || String(lastError.code) === String(code))
      ? lastError
      : null;
    if (!previous) {
      const error = {
        code: code === undefined || code === null ? null : String(code),
        message: reason || 'signalling connection closed',
        terminal: false,
      };
      lastError = error;
      onError(error);
    } else {
      lastError = {
        code: code === undefined || code === null ? null : String(code),
        message: reason || previous.message,
        terminal: false,
      };
    }
    scheduleReconnect();
  }

  function connect() {
    if (closedByUser) {
      closedByUser = false;
      reconnectAttempts = 0;
    }
    if (socket && (socket.readyState === WS_CONNECTING || socket.readyState === WS_OPEN)) {
      return;
    }
    if (status === 'closed' || status === 'failed') {
      reconnectAttempts = 0;
      lastError = null;
    }
    if (typeof WebSocketImpl !== 'function') {
      const error = { code: 'unsupported', message: 'WebSocket is not available', terminal: true };
      lastError = error;
      setStatus('failed');
      onError(error);
      return;
    }

    clearReconnectTimer();
    setStatus('connecting');

    let ws;
    try {
      ws = new WebSocketImpl(buildUrl(url, roomId, clientId, role));
    } catch (error) {
      const failure = {
        code: 'connect-failed',
        message: 'could not open the signalling WebSocket',
        terminal: true,
        cause: error,
      };
      lastError = failure;
      setStatus('failed');
      onError(failure);
      return;
    }
    socket = ws;

    ws.onopen = () => {
      if (socket !== ws) return;
      reconnectAttempts = 0;
      generation += 1;
      setStatus('open');
      flushBuffer();
    };
    ws.onmessage = (event) => {
      if (socket !== ws) return;
      handleMessage(event?.data);
    };
    ws.onerror = (event) => {
      if (socket !== ws) return;
      reportError({
        code: null,
        message: 'signalling WebSocket error',
        terminal: false,
        cause: event,
      });
    };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      handleClose(event);
    };
  }

  function send(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      reportError({
        code: 'invalid-message',
        message: 'signalling message must be an object',
        terminal: false,
      });
      return false;
    }
    if (status === 'closed' || status === 'failed') return false;
    if (status === 'reconnecting') {
      // Offers, answers and candidates belong to a PC generation. Sending them
      // after a socket drop would leak them into the next generation. There is
      // no socket at all during the gap, so every send is dropped.
      return false;
    }
    if (isOpen()) {
      try {
        socket.send(encodeSignal(message));
        return true;
      } catch (error) {
        reportError({
          code: 'send-failed',
          message: 'could not send a signalling message',
          terminal: false,
          cause: error,
        });
        return false;
      }
    }
    if (status === 'connecting') {
      if (buffer.length >= MAX_BUFFERED_MESSAGES) {
        buffer = [];
        reportError({
          code: 'buffer-overflow',
          message: `signalling buffer exceeded ${MAX_BUFFERED_MESSAGES} messages`,
          terminal: false,
        });
        return false;
      }
      buffer.push(message);
      return true;
    }
    return false;
  }

  function sendCandidates(candidates, ufrag) {
    const list = Array.isArray(candidates)
      ? candidates
      : candidates === undefined || candidates === null
        ? []
        : [candidates];
    return send({ type: 'candidate', candidates: list, ufrag });
  }

  function close() {
    closedByUser = true;
    clearReconnectTimer();
    buffer = [];
    const ws = socket;
    socket = null;
    if (ws && (ws.readyState === WS_CONNECTING || ws.readyState === WS_OPEN)) {
      try {
        ws.close(1000, 'client closed');
      } catch {
        // The socket is already gone; closing is best effort.
      }
    }
    if (status !== 'closed') setStatus('closed');
  }

  function beginRenegotiation() {
    generation += 1;
    return generation;
  }

  return {
    connect,
    send,
    sendCandidates,
    close,
    isOpen,
    generation: () => generation,
    beginRenegotiation,
    lastSignalError: () => (lastError ? { ...lastError } : null),
    getDiagnostics: () => ({
      status,
      generation,
      reconnectAttempts,
      lastSignalError: lastError ? { ...lastError } : null,
    }),
  };
}
