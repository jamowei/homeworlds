// Signalling relay configuration for the shared board.
//
// The deployed worker address is committed here, because the board is shipped
// as plain files (GitHub Pages serves this directory as-is, there is no build
// step that could inject it). With a non-empty `SIGNAL_URL`, "Neues Spiel
// erstellen" produces a short `#room=` link and both peers connect through the
// worker instead of copying an invitation by hand. The TURN relay is derived
// from the same address (`https://<host>/turn`, see `worker/index.js`).
//
// A page served over HTTPS may only open secure sockets, so the deployed
// address uses `wss://`. For local development run the worker from `worker/`
// and point this at `ws://localhost:8787/signal` instead — the exact commands
// are in `README.md` and `worker/README.md`.
//
// `export const SIGNAL_URL = '';` is the manual mode: invite and reply are
// copied by hand, exactly as without the worker. That is the fallback path, not
// a broken configuration — no error line, no fallback UI.
//
// A fork needs its own worker: a different origin is not in the deployed
// `ALLOWED_ORIGINS`, so the upgrade is answered with `403` and the board falls
// back to the manual link. See `README.md`.
//
// The room id is the secret of a room; it is never logged (diagnostics show a
// hash only). See `docs/signalling.md`.
//
// The page's Content-Security-Policy (`connect-src` in each HTML head) names
// this worker. Point `SIGNAL_URL` at a different host and that host must be
// added to the CSP in `index.html`, `play.html` and `guide.html`.

export const SIGNAL_URL = 'wss://homeworlds-signal.jamowei.workers.dev/signal';
