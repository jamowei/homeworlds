// transport/ice-queue.js
//
// Trickle-ICE bookkeeping. Every candidate belongs to one SDP generation: the
// remote description's `a=ice-ufrag` line names it. Two things follow from
// that, and this module enforces both:
//
//  - Candidates may arrive before the remote description is set, so they are
//    buffered per `ufrag` and released in arrival order once that generation's
//    remote description is known.
//  - A batch from an older generation is dropped. After a renegotiation the old
//    candidates must not leak into the new SDP (plan §6.4/§9.3).
//
// The `ufrag` generation — not the signalling client's `generation()` counter —
// filters candidate batches, because `generation()` also counts reconnects and
// would throw away fresh batches.
//
// Receiver contract: handle an incoming offer (setRemoteDescription) before you
// dispatch its `candidate` messages. Until then the queue still holds the old
// remote ufrag and would drop the new generation's batches as stale. The host
// side is safe because `reset()` sets the ufrag to null and buffers everything.

// Read the ICE ufrag out of an SDP (local or remote description).
export function parseUfrag(sdp) {
  if (typeof sdp !== 'string') return null;
  const match = /^a=ice-ufrag:(\S+)\s*$/m.exec(sdp);
  return match ? match[1] : null;
}

function candidateKey(candidate) {
  if (!candidate || typeof candidate !== 'object') return String(candidate);
  const line = candidate.candidate || '';
  return [line, candidate.sdpMid ?? '', candidate.sdpMLineIndex ?? ''].join('|');
}

export function createIceQueue() {
  let remoteUfrag = null;
  let ended = false;
  let generation = 0;
  const buffered = new Map(); // ufrag -> { candidates: [], seen: Set<string> }
  const endedGenerations = new Set();

  function state(ufrag) {
    let entry = buffered.get(ufrag);
    if (!entry) {
      entry = { candidates: [], seen: new Set() };
      buffered.set(ufrag, entry);
    }
    return entry;
  }

  // Drop everything. Called when a new RTCPeerConnection is built and when the
  // host starts a renegotiation: candidates of the old generation are dead.
  function reset() {
    remoteUfrag = null;
    ended = false;
    buffered.clear();
    endedGenerations.clear();
    generation += 1;
  }

  // Adopt the remote description's ufrag as the current generation and return
  // the buffered candidates that belong to it (in arrival order).
  function setRemoteUfrag(ufrag) {
    if (typeof ufrag !== 'string' || !ufrag) return [];
    if (ufrag !== remoteUfrag) {
      generation += 1;
      remoteUfrag = ufrag;
      ended = endedGenerations.has(ufrag);
      for (const key of [...buffered.keys()]) {
        if (key !== ufrag) buffered.delete(key);
      }
    }
    const entry = buffered.get(ufrag);
    if (!entry) return [];
    return entry.candidates.splice(0);
  }

  // Queue a received candidate batch. Returns the candidates the caller may
  // apply right now; `buffered: true` means they are waiting for the remote
  // description, `accepted: false` means the batch was dropped.
  function add(candidates, ufrag) {
    const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
    if (typeof ufrag !== 'string' || !ufrag) {
      return { accepted: false, reason: 'missing-ufrag', candidates: [] };
    }
    if (remoteUfrag !== null && ufrag !== remoteUfrag) {
      return { accepted: false, reason: 'stale-ufrag', candidates: [] };
    }
    if (ended) {
      return { accepted: false, reason: 'ended', candidates: [] };
    }
    if (list.length === 0) {
      // `[]` is the end-of-candidates marker for this generation.
      ended = true;
      endedGenerations.add(ufrag);
      return { accepted: true, ended: true, buffered: false, candidates: [] };
    }
    const entry = state(ufrag);
    const fresh = [];
    for (const candidate of list) {
      const key = candidateKey(candidate);
      if (entry.seen.has(key)) continue;
      entry.seen.add(key);
      fresh.push(candidate);
    }
    if (remoteUfrag === null) {
      entry.candidates.push(...fresh);
      return { accepted: true, buffered: true, candidates: [] };
    }
    return { accepted: true, buffered: false, candidates: fresh };
  }

  return {
    add,
    reset,
    setRemoteUfrag,
    generation: () => generation,
    remoteUfrag: () => remoteUfrag,
    isEnded: () => ended,
    pendingCount: () => {
      let count = 0;
      for (const entry of buffered.values()) count += entry.candidates.length;
      return count;
    },
  };
}
