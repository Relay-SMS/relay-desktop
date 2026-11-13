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

## Transport and encryption (Slice 1 — LAN pairing and channel)

Phase 1 runs over the local network only. The hub phone is the LAN server;
linked devices are clients. **No linked device ever talks to the hub
unencrypted.** The full wire contract is below; the Android repo carries a
matching copy in `SYNC_PROTOCOL.md` — keep the two in sync.

### Discovery (mDNS)

- Service type `_relay._tcp.`, instance name `SMS Relay`, fixed port
  **47831**.
- TXT records: `v=1`, `hub=<hub-id>` (the phone's stable hub id, a UUID
  generated on first run and stored on the phone).
- The desktop browses with `mdns-sd` and shows the instance name, host,
  and port. The QR flow does not carry an address — discovery finds it.

### Pairing (QR)

- The desktop generates a stable Ed25519 keypair on first run (stored in
  the app data dir; the private key file is `0600` on Unix) and a stable
  device id (UUID). Its display name defaults to the computer's hostname.
- The desktop shows a QR encoding:
  `relay://pair?v=1&id=<device-id>&kind=desktop&name=<url-encoded display name>&key=<base64url 32-byte Ed25519 public key>`
- The phone scans it in its Linked devices screen (CameraX + ZXing core),
  the user confirms, and the phone stores the device: id, kind, display
  name, public key, linked time. Pairing is one-way registration — the
  desktop needs no key from the phone.

### Transport + TLS

- WebSocket over TLS: `wss://<host>:47831/sync`.
- The phone generates a self-signed X.509 certificate on first run
  (CN = hub id, 10-year validity). The desktop pins its SHA-256
  fingerprint on first connect (TOFU) and stores it next to the device
  key. A fingerprint mismatch after pinning is a hard refusal. There is
  no unencrypted fallback. TLS 1.2 minimum.
- The TLS certificate is transport-only. Device authentication is the
  Ed25519 challenge/response below — two separate key systems by design.

### Wire protocol (JSON over WebSocket, protocol version 1)

Every message is a JSON object with a `type` field. The client speaks
first:

| Direction | Message | Shape |
|---|---|---|
| Client → server | `hello` | `{"type":"hello","protocol":1,"device_id":"...","kind":"desktop","name":"..."}` |
| Server → client | `challenge` | `{"type":"challenge","challenge":"<base64url 32 random bytes>"}` |
| Client → server | `auth` | `{"type":"auth","device_id":"...","signature":"<base64url 64-byte Ed25519 signature over the raw challenge bytes>"}` |
| Server → client | `auth_ok` | `{"type":"auth_ok","hub_id":"...","hub_name":"SMS Relay"}` |
| Server → client | `auth_failed` | `{"type":"auth_failed","reason":"unknown_device"\|"bad_signature"\|"revoked"\|"protocol"}` |
| Either way | `ping` / `pong` | `{"type":"ping","t":<unix ms>}` / `{"type":"pong","t":<same t>}` |
| Server → client | `revoked` | `{"type":"revoked"}` |
| Either way | `error` | `{"type":"error","message":"..."}` |

Auth flow: connect → `hello` → `challenge` → `auth` → `auth_ok` (or
`auth_failed`). A socket that has not completed auth within 10 seconds is
closed by the server. The challenge is issued to any client; the device
check happens at `auth` verification against the stored public key.

Heartbeat: the client sends `ping` every 30 seconds; the server answers
`pong`. The client treats a missed `pong` (10s) as a dead channel and
reconnects with backoff (1s, 2s, 5s, 10s, 30s cap). The server drops
clients silent for more than 90 seconds.

Revocation: removing a device on the phone closes its live socket
(sending `revoked` first) and deletes its stored key. Later auth attempts
from it get `unknown_device`.

### Key storage

- Desktop: Ed25519 keypair + pinned hub fingerprint in the Tauri app data
  dir. (Moving the private key into the OS keyring is a hardening
  follow-up, not Slice 1.)
- Phone: linked-device records in the app's store (device id, kind,
  display name, public key, linked time, last seen); TLS certificate and
  key in app-private storage / the AndroidKeyStore.

### Tauri command surface (desktop internal contract)

- `get_device_identity() -> { device_id, display_name, kind, pairing_url }`
  — creates/loads the device keypair; `pairing_url` is the `relay://pair`
  URL the frontend renders as a QR.
- `scan_for_phones(timeout_secs) -> [{ name, host, port, hub_id }]` —
  one-shot mDNS browse for `timeout_secs` (default 5).
- `connect_to_phone(host, port) -> { state, hub_name?, hub_id?, error? }`
  — TLS connect (TOFU pin), then hello/challenge/auth.
- `disconnect() -> ()` — closes the channel.
- `get_connection_status() -> { state, hub_name?, hub_id?, error? }` —
  state is `disconnected` | `connecting` | `connected` | `failed`.
- Event `connection-state`, emitted on every state change (payload = the
  status object), so the frontend stays live without polling.
- `list_linked_devices()` stays a stub until a later slice syncs the
  hub's list.

### Slice 1 scope boundary

No message content, contacts, or notifications cross the channel yet.
Later slices add sync message types in the same envelope (new `type`
values); the protocol version stays 1 until a breaking change needs it.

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
