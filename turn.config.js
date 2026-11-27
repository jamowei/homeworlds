// Optional TURN relay configuration for the shared board.
//
// Without this, the app uses public STUN servers only. STUN gets two peers
// connected directly for most home networks, but it cannot traverse a
// *symmetric* NAT; a TURN relay can, at the cost of relaying the traffic.
//
// Default: the relay credentials come from the signalling worker
//
//   With a non-empty `SIGNAL_URL` the page fetches its TURN credentials from
//   `https://<worker-host>/turn` (derived from `SIGNAL_URL`). The Metered API
//   key lives in the worker as the secret `TURN_API_KEY` and never reaches the
//   browser. The worker's `ALLOWED_ORIGINS` allowlist is the only thing that
//   keeps other pages, clones and forks off this account: Metered's credentials
//   endpoint takes the key as a query parameter and has no Origin restriction
//   of its own. Leave both fields empty to use that path.
//
// Optional: your own Metered credential, without a worker
//
//   1. Create a credential in the Metered dashboard (dashboard.metered.ca).
//   2. On that credential, click "Get credential" → "Show API Key" and copy the
//      key. Only do this for a board you keep to yourself: this file is served
//      to every visitor, so the key is public and works from anywhere.
//   3. Copy your Metered domain (Developers page), e.g. "yourappname.metered.live".
//   4. Fill both fields in below — they take precedence over the worker route.
//
// The username/password themselves are fetched at runtime and are never stored
// here. Leave both fields empty to stay on the worker route (or STUN only,
// without a `SIGNAL_URL`).

export const TURN_CONFIG = {
  domain: '',
  apiKey: '',
};
