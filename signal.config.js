// Optional signalling relay configuration for the shared board.
//
// An empty `SIGNAL_URL` means the manual mode: invite and reply are copied by
// hand, exactly as before. Nothing else in the app changes.
//
// To enable the short room links, run the worker from `worker/` locally and
// point this at it:
//   export const SIGNAL_URL = 'ws://localhost:8787/signal';
// After a deploy use the `wss://` address of the deployed worker instead — a
// page served over HTTPS may only open secure sockets.
//
// The room id is the secret of a room; it is never logged (diagnostics show a
// hash only). See `docs/cloudflare-signalling-plan.md` §8.1.

export const SIGNAL_URL = '';
