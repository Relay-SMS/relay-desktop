# Relay Desktop — Architecture (scaffold)

Relay Desktop is the computer companion for Relay. The phone with the SIM
card is the hub: it sends and receives the actual SMS/MMS through the
carrier. This app is a remote interface to the hub — it shows conversations,
sends messages through the hub, and keeps a synced local copy.

## Multi-device model

Linking is not desktop-only. Another phone or a tablet can link to the hub
phone the same way this app does, and multiple linked devices stay synced.
Everything in the sync layer is device-agnostic by design:

- A linked device is a `LinkedDevice` (`src-tauri/src/sync.rs`) with a
  `DeviceKind` — Desktop, Phone, or Tablet — a stable device id, a display
  name, and a public key. No sync code assumes a particular kind.
- The hub phone is the source of truth for messages, contacts, and delivery
  status. Linked devices request deltas, keep a local cache, and send
  send-requests to the hub, which confirms sent / delivered / failed.
- The hub manages the linked-device list (link via QR code, list, remove).
  Revocation happens on the hub; a revoked device stops syncing.

## Transport and encryption (seam — not implemented yet)

Phase 1 runs over the local network only: the hub advertises itself on the
LAN, the linked device discovers it, and the two pair by exchanging public
keys (QR code flow). **No linked device ever talks to the hub unencrypted.**
The encrypted channel is keyed from the paired keys — the design target is
TLS with a pinned per-pairing certificate (or an equivalent
Noise-style channel); the exact construction is decided when pairing is
implemented. The seam is the `public_key` on `LinkedDevice` and the sync
module: pairing stores the key, and every later sync call goes through the
channel built from it.

Later, a cloud relay lets linked devices work away from home. The relay
carries the same paired-key traffic and cannot read message content; the
LAN path stays the default offline path. No cloud dependency exists in this
scaffold — nothing here talks to any server.

## Local cache

`relay.db` (SQLite, via the Tauri SQL plugin) holds the synced copy:
conversations, messages, and linked devices. Schema lives in
`src-tauri/src/db.rs` as versioned migrations. The frontend reaches it
through `src/lib/db.ts`. The cache is a copy, never the source of truth.

## Licensing (stub — not enforced yet)

The desktop app will eventually refuse to run without a valid active
license. Enforcement is NOT built in this scaffold: `check_license()` in
`src-tauri/src/license.rs` always passes, and `run()` in `lib.rs` already
calls it at startup and aborts launch on anything but `Valid`. When the
licensing service (website + license checks) is ready, real verification
plugs into that one function.

## Layout

Four columns: a collapsible left sidebar (categories as list rows,
actions, sort, settings), the conversation list (search + date-grouped
list with a Pinned section, like the mobile app), the message thread
with composer, and a contact/detail pane (collapsible via the
thread-header overflow button). Panels slide open and closed (300ms),
never snap. The UI follows the mobile app's Material-based design
language — same brand blue (`#1E4FD8`), rounded bubbles and pills,
grouped settings.

## What is not here yet

- Pairing, discovery, and real sync (LAN first)
- Calling (dial via the hub; audio bridge later)
- License enforcement (stub only, see above)
- Mobile onboarding screens (separate mobile work)
