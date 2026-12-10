// app/ui.js — the page's panels: create/join gate, invite panel, controls
// dialog, full-screen spinner and the small inline error lines.
//
// Pure DOM wiring, no game state on purpose: `app.js` decides *when* a panel is
// shown, this module only knows *how*. Covered by the browser smoke test.

// How long the invite panel takes to fold closed. Kept in step with the
// `.handshake` transition in play.css.
const HANDSHAKE_FOLD_MS = 260;

export function createUi({ root = document } = {}) {
  const $ = (id) => root.getElementById?.(id) ?? root.querySelector?.(`#${id}`);
  let handshakeHideTimer = null;
  // Opening an invite link must not join silently: the guest needs a chance to
  // enter a name first, exactly like the create-game gate does.
  let pendingInvite = null;
  // A short room link carries no blob: the offer arrives over the signalling
  // channel, so only the room id is held until the guest accepts.
  let pendingRoom = null;

  // The "Manuellen Link verwenden" button belongs to a signalling failure. It
  // is only meaningful while something failed, so every gate reset hides it.
  function setGateFallback(show) {
    const btn = $('gate-manual-fallback');
    if (btn) btn.hidden = !show;
  }

  function showGate(show) {
    const gate = $('gate');
    if (gate) gate.hidden = !show;
  }

  // The "Steuerung" dialog: a static how-to-play card, shown from the toolbar
  // and dismissed by its button, a click on the backdrop, or Escape.
  function showControls(show) {
    const el = $('controls');
    if (el) el.hidden = !show;
  }

  function showError(id, message) {
    const el = $(id);
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
    // The diagnostic copy button only makes sense next to a handshake failure.
    if (id === 'handshake-error') {
      const copy = $('copy-diagnostics');
      if (copy) copy.hidden = !message;
    }
  }

  function showInviteGate(blob) {
    pendingInvite = blob;
    pendingRoom = null;
    setGateFallback(false);
    const title = $('gate-title');
    if (title) title.textContent = 'Einladung annehmen';
    const help = $('gate-help');
    if (help) help.textContent = 'Bitte gib deinen Namen ein, damit dein Gegner weiß, wer mitspielt.';
    const actions = $('gate-actions');
    if (actions) actions.hidden = true;
    const resume = $('gate-resume');
    if (resume) resume.hidden = true;
    const accept = $('gate-accept-invite');
    if (accept) accept.hidden = false;
    const skip = $('gate-skip');
    if (skip) skip.hidden = true;
    showError('gate-error', '');
    showGate(true);
    $('player-name')?.focus?.();
  }

  function showDefaultGate() {
    pendingInvite = null;
    pendingRoom = null;
    setGateFallback(false);
    const title = $('gate-title');
    if (title) title.textContent = 'Gemeinsam spielen';
    const help = $('gate-help');
    if (help) help.textContent = 'Dein Name ist Pflicht, damit Spiele nie anonym sind.';
    const actions = $('gate-actions');
    if (actions) actions.hidden = false;
    const resume = $('gate-resume');
    if (resume) resume.hidden = true;
    const accept = $('gate-accept-invite');
    if (accept) accept.hidden = true;
    const skip = $('gate-skip');
    if (skip) skip.hidden = false;
  }

  // A saved game is open in this tab but nothing is connected (typically a
  // reload). The board stays behind the gate; reconnecting needs a fresh
  // invite/reply exchange, so offer that as the primary action and keep the
  // "ohne Gegner weiterarbeiten" escape hatch visible.
  function showResumeGate() {
    pendingInvite = null;
    pendingRoom = null;
    setGateFallback(false);
    const title = $('gate-title');
    if (title) title.textContent = 'Weiterspielen';
    const help = $('gate-help');
    if (help) {
      help.textContent =
        'Deine Partie ist auf diesem Gerät gespeichert, aber es gibt noch keine Verbindung zum Gegner. ' +
        'Lade deine Mitspielerin oder deinen Mitspieler erneut ein – der Spielstand bleibt erhalten.';
    }
    const actions = $('gate-actions');
    if (actions) actions.hidden = true;
    const resume = $('gate-resume');
    if (resume) resume.hidden = false;
    const accept = $('gate-accept-invite');
    if (accept) accept.hidden = true;
    const skip = $('gate-skip');
    if (skip) skip.hidden = false;
    showError('gate-error', '');
    showGate(true);
  }

  // A `#room=` invite (legacy `?room=`): the guest only needs a name, no pasted code. The room
  // itself stays in `app.js`; this only switches the gate into "accept" mode.
  function showRoomInviteGate(roomId) {
    pendingInvite = null;
    pendingRoom = roomId;
    const title = $('gate-title');
    if (title) title.textContent = 'Einladung annehmen';
    const help = $('gate-help');
    if (help) {
      help.textContent =
        'Du bist zu einer Partie eingeladen. Bitte gib deinen Namen ein, damit dein Gegner weiß, wer mitspielt.';
    }
    const actions = $('gate-actions');
    if (actions) actions.hidden = true;
    const resume = $('gate-resume');
    if (resume) resume.hidden = true;
    const accept = $('gate-accept-invite');
    if (accept) accept.hidden = false;
    const skip = $('gate-skip');
    if (skip) skip.hidden = true;
    setGateFallback(false);
    showError('gate-error', '');
    showGate(true);
    $('player-name')?.focus?.();
  }

  function showHandshake(config) {
    const panel = $('handshake');
    if (!panel) return;
    // Re-opening during a fold must expand again rather than stay half-collapsed.
    clearTimeout(handshakeHideTimer);
    panel.classList.remove('is-folded');
    panel.style.removeProperty('--handshake-max');
    panel.hidden = false;
    if ('open' in panel) panel.open = true;
    const title = $('handshake-title');
    if (title) title.textContent = config.title;
    const help = $('handshake-help');
    if (help) help.textContent = config.help || '';
    const link = $('handshake-link');
    if (link) link.value = config.link || '';
    const replyBox = $('reply-box');
    if (replyBox) replyBox.hidden = !config.reply;
    // Signalling mode: a short room link (valid for two hours) instead of the
    // invite/reply copy-paste, plus the manual way out (plan §10.3).
    const note = $('signal-note');
    if (note) note.hidden = !config.signal;
    const manualActions = $('signal-actions');
    if (manualActions) manualActions.hidden = !config.signal;
    showError('handshake-error', '');
  }

  // Clear the invite link, the pasted reply and any handshake error immediately.
  // The panel may still be folding out; leaving a stale invite in the DOM made
  // it reappear after "Spiel verlassen".
  function clearHandshakeInputs() {
    const reply = $('reply-input');
    if (reply) reply.value = '';
    const link = $('handshake-link');
    if (link) link.value = '';
    showError('handshake-error', '');
  }

  function resetHandshake(panel) {
    if (panel) {
      panel.hidden = true;
      panel.classList.remove('is-folded');
      panel.style.removeProperty('--handshake-max');
    }
    clearHandshakeInputs();
  }

  // Fold the invite panel closed, then take it out of the layout. The inputs are
  // cleared right away (not after the animation) so no stale invite can survive a
  // leave, even if the panel is already mid-fold.
  function hideHandshake() {
    const panel = $('handshake');
    if (panel && !panel.hidden && !panel.classList.contains('is-folded')) {
      // Pin the exact current height first, so the transition runs from the real
      // size instead of snapping from an over-large default max-height.
      panel.style.setProperty('--handshake-max', `${panel.offsetHeight}px`);
      void panel.offsetHeight;
      panel.classList.add('is-folded');
      clearTimeout(handshakeHideTimer);
      handshakeHideTimer = setTimeout(() => resetHandshake(panel), HANDSHAKE_FOLD_MS);
    } else if (panel && panel.hidden) {
      resetHandshake(panel);
      return;
    }
    clearHandshakeInputs();
  }

  // One full-screen spinner for the operations that can take a moment: creating
  // an offer or an answer waits for ICE gathering (up to a few seconds), and the
  // first board paint measures the layout. Without it the screen just freezes.
  function setBusy(busy, text) {
    const overlay = $('busy');
    if (!overlay) return;
    if (text) {
      const label = $('busy-text');
      if (label) label.textContent = text;
    }
    overlay.hidden = !busy;
    if (busy) document.body.setAttribute('aria-busy', 'true');
    else document.body.removeAttribute('aria-busy');
  }

  // Give the browser one frame to paint the spinner before awaiting something
  // slow. The timer is a fallback for background tabs, where requestAnimationFrame
  // is throttled or paused.
  function nextPaint() {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(done);
      setTimeout(done, 50);
    });
  }

  return {
    $,
    get pendingInvite() {
      return pendingInvite;
    },
    set pendingInvite(blob) {
      pendingInvite = blob;
    },
    get pendingRoom() {
      return pendingRoom;
    },
    set pendingRoom(roomId) {
      pendingRoom = roomId;
    },
    showRoomInviteGate,
    setGateFallback,
    showGate,
    showControls,
    showError,
    showInviteGate,
    showDefaultGate,
    showResumeGate,
    showHandshake,
    hideHandshake,
    clearHandshakeInputs,
    setBusy,
    nextPaint,
  };
}
