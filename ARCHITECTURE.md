# Relay Desktop — Architecture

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

- Service type `_relay._tcp.`, instance name is the hub phone's device
  model (e.g. `Pixel 8`; falls back to `Relay`), fixed port **47831**.
- TXT records: `v=1`, `hub=<hub-id>` (the phone's stable hub id, a UUID
  generated on first run and stored on the phone), and `tip=<tunnel-ipv4>`
  while the phone's tunnel is up (the address to dial when the tunnel
  breaks the LAN path — see "VPN / tunnel" below). Absent means no
  tunnel path right now, never an empty string.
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
- Candidate dialing: a connect target is an ORDERED list of dial
  candidates (address + kind, tunnel or LAN), tried one at a time, in
  order — never raced (one device, one session). Each attempt gets an
  8 s connect timeout (plus the 10 s auth budget once the handshake
  completes); two failed candidates resolve inside the 20 s window
  `connect_to_phone` waits for the first attempt. A terminal refusal
  (auth/protocol/TLS-pin — the phone answered, so another address
  would refuse identically) stops the walk at once; otherwise a total
  failure names every attempted address, its kind, and its outcome.
  The winning kind is recorded in the last-known store and in the
  status object's `via` field — internal only (logs/diagnostics),
  never rendered. See "VPN / tunnel" below.

### Wire protocol (JSON over WebSocket, protocol version 1)

Every message is a JSON object with a `type` field. The client speaks
first:

| Direction | Message | Shape |
|---|---|---|
| Client → server | `hello` | `{"type":"hello","protocol":1,"device_id":"...","kind":"desktop","name":"..."}` |
| Server → client | `challenge` | `{"type":"challenge","challenge":"<base64url 32 random bytes>"}` |
| Client → server | `auth` | `{"type":"auth","device_id":"...","signature":"<base64url 64-byte Ed25519 signature over the raw challenge bytes>"}` |
| Server → client | `auth_ok` | `{"type":"auth_ok","hub_id":"...","hub_name":"<device model>"}` |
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
- `scan_for_phones(timeout_secs) -> [{ name, host, port, hub_id, tunnel_ip? }]` —
  one-shot mDNS browse for `timeout_secs` (default 5). A sighting
  also refreshes the last-known store for a hub already in it (see
  "VPN / tunnel") — it never records a hub this computer has not
  connected to.
- `connect_to_phone(host, port, tunnel_ip?, hub_id) -> { state, hub_name?, hub_id?, error?, via? }`
  — TLS connect (TOFU pin, keyed by the expected hub id so two hubs on
  one network don't deadlock pairing), then hello/challenge/auth. The
  candidate list is built from fresh discovery truth: tunnel first iff
  a tunnel address is present, else LAN only; an empty `host` means
  "no LAN address known" (a remote dial — the tunnel candidate stands
  alone). The JS side sends the camelCase keys `hubId` / `tunnelIp`.
  `via` ("lan" | "tunnel") records which address won — internal only,
  never rendered.
- `list_known_hubs() -> [{ hub_id, name, tunnel_ip?, lan_host?, last_working?, last_seen }]` —
  the hubs this computer has seen before, most recently seen first.
  The frontend's "Known phones" list filters this to hubs actually
  connected to (or the linked phone) — a hub merely seen on the LAN
  is in the store but is not a known phone. `last_seen` is epoch
  seconds.
- `forget_known_hub(hub_id) -> bool` — remove a hub from the
  last-known store and delete its pinned TLS fingerprint, so it
  leaves the "Known phones" list and leaves nothing behind on this
  computer. Local only — it never touches the phone, and it never
  disconnects (the frontend disables the remove button for the
  connected hub). Returns whether an entry was actually removed. A
  phone reinstall mints a new hub id, so the stale entry can never
  connect again — this is how those rows go away. The JS side sends
  camelCase `hubId`.
- `note_hub_tunnel_ip(hub_id, tunnel_ip?) -> ()` — record a tunnel
  address the phone reported over the wire (`sync_started` /
  `hub_status`); a null `tunnel_ip` is a no-op, never a clear. The JS
  side sends camelCase `hubId` / `tunnelIp`.
- `disconnect() -> ()` — closes the channel.
- `forget_phone(hub_id) -> ()` — disconnects and deletes that hub's
  pinned TLS fingerprint, so pairing again starts from scratch. Only
  that hub's pin is deleted. The JS side sends camelCase `hubId`.
- `list_audio_devices() -> { inputs: [...], outputs: [...] }` —
  enumerates audio input/output devices via cpal (through rodio's
  re-export) for the call device picker; each device is
  `{ id, name, isDefault }` with the id being the device name (cpal
  ids have no stable string form). Fail-soft: empty lists on any
  enumeration error.
- `test_speaker(speaker_id?) -> ()` (Settings → Advanced, "Test
  call audio") — plays a 1 s 880 Hz beep on the selected speaker
  (`null` = the system default), on the audio thread's own stream
  for that device (`OutputStreamBuilder::from_device`). Resolves
  once the beep starts playing; errors when the device is gone or
  can't be opened. The JS side sends camelCase `speakerId`.
- `start_mic_test(mic_id?) -> ()` / `stop_mic_test() -> ()`
  (Settings → Advanced, "Test call audio") — starts/stops a cpal
  input stream on the selected mic (`null` = the system default);
  a running test restarts on the newly picked device. Levels arrive
  as the `mic-test-level` event (20 Hz, `{ level: 0.0–1.0 }` RMS);
  a device failure mid-test ends it with `mic-test-ended`
  (`{ reason }`). The JS side sends camelCase `micId`. The captured
  samples never leave the Rust side — only the RMS level is
  computed, nothing is recorded. macOS needs
  `NSMicrophoneUsageDescription` (see `src-tauri/Info.plist`, merged
  into the bundle by Tauri) or the process ends on first mic open.
- `get_connection_status() -> { state, hub_name?, hub_id?, error?, via? }` —
  state is `disconnected` | `connecting` | `connected` | `failed`.
  `via` is internal only (see `connect_to_phone`).
- Event `connection-state`, emitted on every state change (payload = the
  status object), so the frontend stays live without polling.
- `start_sync(mode, since_message_id) -> ()` — enqueue a `sync_request`
  on the live session (`mode` is `"full"` | `"new_only"`,
  `since_message_id` the stored global cursor, `"0"` on a first sync).
  Errors with `"not connected"` when no session is live. The JS side
  sends the camelCase key `sinceMessageId`.
- `request_messages(conversation_id, before_id, limit) -> ()` — enqueue
  a `messages_request` (one page of one conversation, newest first).
  Errors with `"not connected"` when no session is live. The JS side
  sends camelCase `conversationId` / `beforeId`.
- `request_contacts() -> ()` (Slice 5) — enqueue a `contacts_request`
  (a full contact snapshot on demand; a normal sync carries the
  snapshot inside `sync_request`). Errors with `"not connected"` when
  no session is live.
- `request_avatar(address) -> ()` (Slice 5) — enqueue an
  `avatar_request` (one contact photo, by normalized number; the phone
  answers with `attachment_chunk` frames, id `avatar:<number>`, or one
  `attachment_error`). Errors with `"not connected"` when no session is
  live.
- `set_contact_photo(address, photo_base64url) -> ()` (round 3, item
  9) — enqueue a `set_contact_photo` (a photo the user picked for a
  contact, as a 512 px JPEG in one frame — small enough that the Slice
  4 chunking is not needed; the phone answers with `action_result`,
  `action: "set_contact_photo"`, the address echoed). Errors with
  `"not connected"` when no session is live. The JS side sends
  camelCase `photoBase64url`.
- `read_picked_photo(path) -> String` (round 3, item 9) — read a file
  the user picked in the open dialog and return its bytes as
  base64url, for the frontend's canvas crop. A dedicated command (not
  the fs plugin) so the source can be anywhere the user picks — the
  fs plugin is scoped to $APPDATA. The path comes from the OS picker,
  so reading it is user-authorized by construction; a 25 MB cap keeps
  an absurd pick from ballooning the webview.
- `send_message(conversation_id, body, client_message_id,
  reply_to_message_id?) -> ()` (Slice 3) — enqueue a `send_message`
  (a text send in an existing conversation). `client_message_id` is the
  desktop's UUID v4 key for the send; a retry reuses it. The reply id
  is omitted entirely for a plain send. Errors with `"not connected"`
  when no session is live. The JS side sends camelCase `conversationId`
  / `clientMessageId` / `replyToMessageId`. Slice 4 adds an optional
  `attachments` parameter (a JSON value passed through verbatim — each
  entry is an upload reference or a sticker); a text send omits it
  entirely and is byte-identical to Slice 3.
- `schedule_message(conversation_id, body, client_message_id,
  send_at) -> ()` (Phase 2) — enqueue a `schedule_message` (a text
  message for the phone to send at `send_at`, epoch millis).
  `client_message_id` is the desktop's UUID v4 key for the schedule;
  a retry reuses it. The phone acks with `message_scheduled`, refuses
  via `message_failed`, and the fired message arrives as `message_new`
  carrying the key. Errors with `"not connected"` when no session is
  live. The JS side sends camelCase `conversationId` /
  `clientMessageId` / `sendAt`.
- `cancel_scheduled(client_message_id) -> ()` (Phase 2 follow-up) —
  enqueue a `cancel_scheduled` (cancel the schedule keyed by the
  desktop's UUID v4 client key). The phone acks with
  `schedule_cancelled` (idempotent — an unknown or already-fired key
  still acks); only a genuine internal failure answers
  `message_failed`. Errors with `"not connected"` when no session is
  live. The JS side sends camelCase `clientMessageId`.
- `request_attachment(attachment_id, message_id) -> ()` (Slice 4) —
  enqueue an `attachment_request` (one attachment's bytes; the phone
  answers with `attachment_chunk` frames or one `attachment_error`).
  Errors with `"not connected"` when no session is live. The JS side
  sends camelCase `attachmentId` / `messageId`.
- `upload_attachment_start(client_message_id, index, mime_type,
  file_name?, size_bytes, sha256) -> ()` (Slice 4) — enqueue an
  `attachment_upload_start` (one file of one media send; the phone
  answers `attachment_upload_ready` or `attachment_upload_error`).
  Errors with `"not connected"` when no session is live. The JS side
  sends camelCase `clientMessageId` / `mimeType` / `fileName` /
  `sizeBytes`.
- `upload_attachment_chunk(client_message_id, index, offset,
  data_base64url, final) -> ()` (Slice 4) — enqueue one 64 KiB chunk
  of an attachment upload (base64url; the phone answers
  `attachment_upload_done` after the final chunk). Errors with `"not
  connected"` when no session is live. The JS side sends camelCase
  `clientMessageId` / `dataBase64url` / `isFinal` (the Rust parameter
  is `is_final` — `final` is a reserved Rust keyword — but the wire
  field is still `"final"`).
- `mark_read(conversation_id) -> ()` (Slice 3) — enqueue a `mark_read`.
  Errors with `"not connected"` when no session is live.
- `mark_all_read() -> ()` (Slice 3) — enqueue a `mark_all_read`.
  Errors with `"not connected"` when no session is live.
- `conversation_action(action, conversation_id, value) -> ()` (Slice 3)
  — enqueue one of `set_pin` | `set_archived` | `set_muted` (the action
  IS the wire type); anything else is refused here. Errors with `"not
  connected"` when no session is live.
- `set_reaction(conversation_id, message_id, emoji?) -> ()` (Slice 3)
  — enqueue a `set_reaction`; `emoji: null` removes the reaction (null
  is sent explicitly). Errors with `"not connected"` when no session is
  live.
- `set_pinned_message(conversation_id, message_id?) -> ()` (Slice 3) —
  enqueue a `set_pinned_message`; `message_id: null` unpins (null is
  sent explicitly). Errors with `"not connected"` when no session is
  live.
- `edit_message(message_id, body) -> ()` / `delete_message(message_id,
  scope) -> ()` (E2E edit/delete) — enqueue the matching action;
  `scope` is `"me"` | `"everyone"`, anything else is refused here.
  Errors with `"not connected"` when no session is live.
- Event `sync-message`, emitted for every inbound sync frame (payload =
  the raw wire JSON, verbatim). Rust does no sync parsing — the
  TypeScript engine in `src/lib/sync.ts` owns the state machine.
- `list_linked_devices()` stays a stub until a later slice syncs the
  hub's list.

### Slice 1 scope boundary

Slice 1 carried no message content, contacts, or notifications. Slice 2
(see below) added message sync in the same envelope; the protocol
version stays 1 until a breaking change needs it.

Later, a cloud relay lets linked devices work away from home. The relay
carries the same paired-key traffic and cannot read message content; the
LAN path stays the default offline path. No cloud dependency exists —
nothing here talks to any server.

## VPN / tunnel

The phone is the server (listening on 47831) and the desktop connects
to it — so a full tunnel on the phone breaks the LAN dial: the phone's
reply packets route into the tunnel with the tunnel address as their
source, and the desktop's TCP stack drops a SYN-ACK from an address it
did not dial. Dialing the phone's tunnel address instead fixes the
reply path (the source matches the dialed address), at home and when
the phone is out. The tunnel is the user's own — nothing new is
introduced between the devices, and no relay server, STUN/TURN, or
hole-punching is involved. IPv4 only.

How the desktop learns the tunnel address (three channels):

- **mDNS TXT `tip`** — the phone advertises its tunnel IPv4 while the
  tunnel is up (see Discovery above). Fresh TXT is the current truth:
  tunnel first iff `tip` is present, else LAN only.
- **Over the wire** — `sync_started.hub_tunnel_ip` (every sync start)
  and `hub_status.tunnel_ip` (pushed on change mid-session). The TS
  engine reports the field to Rust via `note_hub_tunnel_ip`,
  fire-and-forget. Absent on the wire means "no tunnel right now" —
  the stored value is never cleared on absent.
- **Last-known store** — `known_hubs.json` in the app data dir
  (`src-tauri/src/known_hubs.rs`), keyed by hub id: name, tunnel IP,
  LAN host, last-working kind, last seen. Updated on mDNS sightings
  of already-known hubs (a sighting never records a new hub), wire
  reports, and every successful connect (which address won).
  mDNS cannot cross the tunnel, so the store is what the remote case
  dials. A malformed file reads as empty, never a crash.

Connection strategy (`src-tauri/src/channel.rs`):

- A connect target is an ordered candidate list, walked sequentially
  (never raced — one device, one session). Fresh discovery info orders
  it (tunnel first iff advertised); the reconnect loop re-uses the
  target it has, and after 2 consecutive all-failed rounds it re-runs
  mDNS discovery (5 s) and refreshes the candidates + store from any
  sighting of the same hub id.
- Each attempt gets an 8 s connect timeout (plus the 10 s auth budget
  once the handshake completes) — sized so a two-candidate fallback
  resolves inside the 20 s window `connect_to_phone` waits for the
  first attempt.
- On total failure the error names every attempted address, its kind,
  and its outcome; when a tunnel candidate failed it also names the
  router check (`ping <tunnel-ip>` from this computer) and the
  per-app exclusion workaround — failure-only, never standing UI.
- The winning kind is recorded as `last_working` in the store and as
  `via` on the status object — internal only (logs/diagnostics). The
  UI never shows which path is live: the status just says Connected,
  and no tunnel/VPN chrome appears anywhere user-facing.

Remote case (phone out, desktop home):

- Settings → Linked devices shows a "Known phones" list (from
  `list_known_hubs`) with a Connect button per hub, dialing the stored
  tunnel address, and a trash button per hub that forgets it
  (`forget_known_hub`, after a confirmation — a reinstall mints a
  new hub id, so stale entries can never connect again). When a scan
  finds nothing and a known hub exists, the section says the phone
  was not found on the network and the saved address is used instead.
- A manual address entry (host + port, port defaulting to 47831) is
  the escape hatch for a changed tunnel address or a first-time remote
  connect with no stored hub. On success the address is stored as the
  hub's tunnel address, keyed by the hub id from `auth_ok`.
- Auto-connect covers the remote case too: the background watch dials
  the last-known tunnel address once per activation, after two failed
  LAN scans (`src/lib/autoConnect.ts`). The backend's retry task owns
  the connection from there.

Router requirement: the home router must forward packets between the
LAN subnet and the tunnel subnet, in both directions — the same
forwarding the phone's own tunnel access already depends on in the
opposite direction. The check, from the desktop: `ping <tunnel-ip>`.
If it answers, the path works; if it does not, the router is not
forwarding (not a Relay bug) and the error text says so.

## Sync (Slice 2 — real conversations + messages)

The desktop syncs the phone's conversations and message history over the
Slice 1 channel, into the local SQLite cache, and renders the app from
that cache. The phone is the source of truth; the desktop never writes
back in Slice 2 (sending, marking read on the phone, and pin/archive/mute
from the desktop are Slice 3).

### Wire protocol additions (protocol stays v1)

All ids on the wire are decimal strings of the phone's ids (this dodges
any JS number-precision concern; the engine compares them with BigInt).

| Direction | Message | Shape |
|---|---|---|
| Client → server | `sync_request` | `{"type":"sync_request","mode":"full"\|"new_only","since_message_id":"12345"}` |
| Client → server | `messages_request` | `{"type":"messages_request","conversation_id":"123","before_id":"789","limit":200}` |
| Server → client | `sync_started` | `{"type":"sync_started","mode":"full","total_conversations":87,"total_messages":12340,"cursor_message_id":"98765","hub_is_default_sms":true,"hub_tunnel_ip":"10.6.0.2"}` (`hub_tunnel_ip` is optional — present only while the phone's tunnel is up; see "VPN / tunnel") |
| Server → client | `conversations` | `{"type":"conversations","conversations":[CONVERSATION],"has_more":false}` (batches of 100, most recent first) |
| Server → client | `messages_batch` | `{"type":"messages_batch","conversation_id":"123","messages":[MESSAGE],"has_more":true,"next_before_id":"456"}` (newest first) |
| Server → client | `sync_complete` | `{"type":"sync_complete","cursor_message_id":"98765"}` |
| Server → client | `message_new` | `{"type":"message_new","message":MESSAGE}` |
| Server → client | `message_updated` | `{"type":"message_updated","message_id":"789","conversation_id":"123","status":"delivered","reaction":"❤️"}` (partial: only changed fields; an E2E edit carries `body` + `edited_at` + `edit_revision` + `e2e_message_id`) |
| Server → client | `message_deleted` | `{"type":"message_deleted","message_id":"789","conversation_id":"123"}` (the row is gone — deleted for me on another device, or for everyone; the desktop drops the cached row + attachment files and tombstones the id so a late batch cannot resurrect it) |
| Server → client | `conversation_updated` | `{"type":"conversation_updated","conversation":CONVERSATION}` (full row; `unread: 0` is the read-state signal — the phone only ever marks whole conversations read) |
| Server → client | `conversation_deleted` | `{"type":"conversation_deleted","conversation_id":"123"}` |
| Server → client | `sync_error` | `{"type":"sync_error","code":"hub_no_sms_access","message":"..."}` (codes: `hub_no_sms_access`, `hub_mirror_empty`, `internal`) |
| Server → client | `hub_status` | `{"type":"hub_status","is_default_sms":false,"tunnel_ip":"10.6.0.2"}` (the phone's default-SMS role changed, or its tunnel address changed — either field may arrive without the other; `tunnel_ip` is optional, present only while the tunnel is up) |

Flow: one `sync_request` starts a server-driven stream (snapshot, then
every conversation's messages newest-first for `full`; conversations
only for `new_only`), ending in `sync_complete`. Live push
(`message_new` / `message_updated` / `message_deleted` / `conversation_updated` /
`conversation_deleted`) runs from auth onwards, concurrently with the
stream — upserts by id make duplicates harmless. Resume and repair are
client-driven via `messages_request` with a `before_id` cursor.

**Default-SMS warning:** every `sync_started` carries
`hub_is_default_sms`, and the phone pushes `hub_status` to all
connected devices the moment the role changes (the service listens
for the system's default-SMS-change broadcast and answers it with
an immediate re-check; a 30 s re-check stays as a safety net).
When the hub app is not the phone's default SMS app, new messages
only reach its mirror on app open or the periodic import — so the
engine keeps the flag in `SyncUiState.isDefaultSms` (`null` =
unknown, never a false banner) and App renders a persistent,
non-dismissible banner above the conversation search whenever
connected and the flag is `false`. It clears on its own when the
phone reports it is the default again.

**CONVERSATION**: `id`, `thread_id` (nullable), `addresses[]`,
`display_name`, `custom_name`, `title` (the phone's computed title —
authoritative for display), `last_message_at`, `last_message_preview`,
`unread`, `pinned`, `archived`, `muted`, `blocked`, `message_count`,
`pinned_message_id`, `pinned_message_at`. Not synced: drafts, bubble
color, avatar, vault conversations (never leave the phone).

**MESSAGE**: `id`, `conversation_id`, `address` (the sender),
`body`, `type` (`sms` | `mms`), `direction` (`incoming` | `outgoing`),
`date`, `date_sent`, `read`, `starred`, `status` (`pending` | `sent` |
`delivered` | `failed` | `received` | `scheduled` — mapped to the
desktop's `sending` / `sent` / `delivered` / `failed`, with `received`
and `scheduled` showing as `sent`), `error_code`, `reply_to_message_id`,
`reaction`, `attachments[]`.

**ATTACHMENT**: `id`, `mime_type`, `file_name`, `size_bytes`, `width`,
`height`, `duration_ms`. The thread shows an honest placeholder
("Photo · 412 KB", "Voice message · 0:12") until Slice 4's lazy
download caches the bytes (`local_path` set) and the placeholder
upgrades to the real media.

### Sync modes

On first connect the desktop asks how much syncs (`SyncModePrompt`):
**Full sync** pulls the entire history; **Just sync** pulls the
conversation list but no historical messages — threads start empty and
fill as new messages arrive (the cursor is set to "now" at sync start).
The choice is stored per hub in `sync_state.mode` and asked once per
hub; Settings → Linked devices → "Re-sync messages" wipes the cache and
re-prompts.

### The engine (`src/lib/sync.ts`)

The sync state machine lives in TypeScript; Rust stays a pipe (it
forwards raw frames as the `sync-message` event and enqueues outbound
requests through an mpsc channel in `channel.rs`).

States: `idle` → `prompting` (first connect, no sync state) →
`syncing` → `live` (+ `error` with the `sync_error` payload). On
connect with stored state, the engine auto-starts a delta sync
(`sync_request` with the stored cursor); on reconnect it resumes from
the stored per-conversation frontiers.

- `sync_started` sets the SyncDialog total (message count in full mode;
  conversation count in `new_only`, which streams no messages).
- `conversations` upserts each batch; on `has_more: false` the engine
  prunes local conversations absent from the snapshot.
- `messages_batch` upserts messages + attachments, advances the
  imported count and the per-conversation frontier (`min_synced_id`,
  `history_complete` when `has_more` is false).
- `sync_complete` persists the cursor, marks the initial sync done,
  dismisses the dialog, refreshes the UI from the cache, then gap-fills
  any incomplete conversation via `messages_request`.
- Live frames apply to the cache first, then update React state from
  the same payload (no re-read round trip).

**Cursor rule:** the global cursor (`sync_state.global_last_message_id`,
max message id durably stored) advances only after a batch is written,
and it is always the max id actually stored — never the server's cursor
from `sync_complete` (a live message could still be in flight past it).
The exception is `new_only`, where the `sync_started` cursor is the
"now" baseline because there are no batches.

**Phone state wins.** The phone's `pinned` / `archived` / `muted` /
`blocked` arrive in the conversation payload and are stored in
`relay.db`; the UI reads them from there. The desktop's localStorage
lists are used only until the first sync completes. Desktop toggles of
pin / archive / mute write through to the phone (Slice 3, optimistic
with revert on refusal); block stays local-only.

**Known gaps (Slice 2):** message deletions are not synced (the phone
has no deletion feed); the repair path is wipe + re-walk via
`messages_request`, or "Re-sync messages" for all conversations.
Reactions on old messages (outside the phone's recent window) are not
live-pushed; they arrive via the same repair path. Group sender names
resolve through contact sync (Slice 5, below).

## Slice 3 — send from the desktop + write-back

The desktop is a real messaging client: it sends text messages through
the hub phone, marks conversations read, and applies pin / archive /
mute / reactions / pinned messages onto the phone. The phone stays the
source of truth — every desktop change is optimistic until the phone
acks it, and the live push corrects it either way.

### Wire protocol additions (protocol stays v1)

| Direction | Message | Shape |
|---|---|---|
| Client → server | `send_message` | `{"type":"send_message","client_message_id":"3f2a…c41d","conversation_id":"123","body":"See you at 6","reply_to_message_id":"555"}` (`reply_to_message_id` omitted when not a reply) |
| Client → server | `mark_read` | `{"type":"mark_read","conversation_id":"123"}` |
| Client → server | `mark_all_read` | `{"type":"mark_all_read"}` |
| Client → server | `set_pin` / `set_archived` / `set_muted` | `{"type":"set_pin","conversation_id":"123","value":true}` |
| Client → server | `set_reaction` | `{"type":"set_reaction","conversation_id":"123","message_id":"789","emoji":"❤️"}` (`emoji: null` removes it) |
| Client → server | `set_pinned_message` | `{"type":"set_pinned_message","conversation_id":"123","message_id":"789"}` (`message_id: null` unpins) |
| Server → client | `message_sent` | `{"type":"message_sent","client_message_id":"3f2a…c41d","message_id":"789","conversation_id":"123","status":"pending"}` (the send ack; `status` is the phone-side status at ack time, normally `pending`) |
| Server → client | `message_failed` | `{"type":"message_failed","client_message_id":"3f2a…c41d","conversation_id":"123","code":"hub_not_default_sms","message":"…"}` (codes: `hub_not_default_sms`, `unknown_conversation`, `blocked_recipient`, `message_too_long`, `send_failed`, `internal`) |
| Client → server | `edit_message` | `{"type":"edit_message","message_id":"789","body":"See you at 7"}` (own encrypted text only — the hub validates; no edit window) |
| Client → server | `delete_message` | `{"type":"delete_message","message_id":"789","scope":"me"}` (`scope:"me"` removes it on all of the user's devices; `"everyone"` only for own encrypted text with an `e2e_message_id`) |
| Server → client | `action_result` | `{"type":"action_result","action":"set_pin","conversation_id":"123","ok":true}` (the ack for every action type; `action` echoes the request type, `message_id` present for `set_reaction` / `set_pinned_message` / `edit_message` / `delete_message`) |

**MESSAGE gains `client_message_id`** (optional): present only on
messages this desktop sent — the phone stamps the key on the row at
send time. It is matched in memory, never stored in `relay.db`.

**MESSAGE gains the E2E edit fields** (optional): `e2e_message_id`
(the edit/delete-for-everyone handle), `edited_at` (sets the Edited
marker) and `edit_revision` (a stale lower revision never overwrites
a newer body). Stored in `relay.db` (schema v17).

### The pending outbox (in-memory only)

`src/lib/sync.ts` keeps `pendingSends: Map<clientKey, optimistic
Message>` — no SQLite table, no v3 schema change. The optimistic row
(id `local-<key>`, status `sending`, body as typed — the phone appends
the signature, never the desktop) lives in React state only. A desktop
restart loses the pending row, and the next sync shows what actually
sent.

- `send(conversationId, body, replyToMessageId?)` generates the UUID v4
  key, hands the optimistic row to React via `onOptimisticMessage`,
  records the pending entry, and invokes `send_message`. An invoke
  failure marks the row failed at once.
- `reconcileSend(key, realMessage)` is the one reconcile, called from
  the `message_sent` handler (the ack carries only ids, so the
  reconcile swaps id/status on the optimistic row and the full row
  follows via live push) and from `onMessageNew` when the incoming
  message carries a matching `client_message_id`. Whichever arrives
  first wins; the second is a no-op for the row (the key is gone) and
  an idempotent cache upsert. The `sync_complete` refresh is the third
  reconciler: it replaces React state from the cache, dropping any
  optimistic row the ack never reconciled.
- `retrySend(messageId)` re-invokes `send_message` with the SAME key —
  the phone's dedup re-dispatches the existing row instead of creating
  a new one, so a retry can never double-send. It works for an
  optimistic row (still pending) and for a reconciled row that later
  failed at the radio (the key + original unsigned body are kept in
  `reconciledSends`, by real message id). A failed message this session
  didn't send has no key to retry with, so it isn't tappable.

### Write-back actions

`markRead` / `markAllRead` / `setFlag` / `setReaction` /
`setPinnedMessage` / `editMessage` / `deleteMessage` invoke the
matching command after the UI applies the optimistic change. Edit
and delete keep a backup until the hub confirms (`action_result` ok
or the live `message_updated` / `message_deleted` echo); a refusal
restores the row (and, for delete, its attachment rows — the files
are only removed on confirmation). `action_result` with `ok: false` reverts it
via `onActionReverted` (and a brief error dialog, except for
mark-read, where the reappearing unread badge is the signal); the live
`conversation_updated` / `message_updated` confirms a success. A
reaction whose SMS didn't go out (`send_failed`) is NOT reverted —
the local reaction stays set on the phone, matching the phone's own
behavior, so the desktop's optimistic reaction already matches. An
invoke failure (no session) reverts flag / reaction / pin changes at
once — the phone never saw them, so no ack is coming — but not
mark-read: the user IS reading the thread, and the app re-marks the
open thread on reconnect.

Mark-read triggers: opening a thread with unread > 0, a `message_new`
for the open thread, and reconnect with a thread open. Coalesced to
one in flight per conversation (the phone's markRead is idempotent
anyway). Mark-unread, block, delete, and scheduling stay local-only
in Slice 3 — those menu items keep their current behavior and the
phone is unaffected.

### Offline: refuse, don't queue

While disconnected, the composer is disabled with a short hint
("Reconnecting…" / "Not connected") — there is no offline outbox in
Slice 3. An SMS is a charged, real-world action, and a message typed
at noon silently going out at 6pm violates what "send" means. A queue
is a product decision for later, not an engineering default. The
composer is likewise disabled while the hub phone isn't the default
SMS app (the list banner carries the explanation); a send refused
for `hub_not_default_sms` shows the reason inline under the bubble,
in the banner's words. A disconnect mid-send fails the pending rows
at once so they can be retried (same key — the phone's dedup makes
it safe even if the message went out before the drop).

### What stays out (later slices)

Media sending from the desktop landed in Slice 4 (below), and
scheduling through the phone landed in Phase 2 (below). Deleting,
blocking, mark-unread, and sending to a new conversation are still
out — see the Slice 3 design doc for the full list.

### Local cache (schema v2)

`relay.db` (SQLite, via the Tauri SQL plugin) holds the synced copy:
conversations, messages, and linked devices. Schema lives in
`src-tauri/src/db.rs` as versioned migrations. The frontend reaches it
through `src/lib/db.ts` — all SQL goes through that module's functions
(`listConversations`, `listMessages`, `upsertConversations`,
`upsertMessages`, `upsertAttachments`, `deleteConversation`,
`getSyncState` / `saveSyncState`, `pruneConversations`,
`markConversationRead`, plus frontier, flag, and wipe helpers). The
cache is a copy, never the source of truth.

Schema v2 (Slice 2) adds to the v1 scaffold: conversation columns
`thread_id`, `addresses` (JSON array), `display_name`, `custom_name`,
`pinned`, `archived`, `muted`, `blocked`, `message_count`,
`pinned_message_id`, `pinned_message_at`, `history_complete`,
`min_synced_id` (the per-conversation walk frontier); message columns
`address`, `type`, `date_sent`, `read`, `starred`, `error_code`,
`reply_to_message_id`, `reaction`, `attachments_count`; a new
`attachments` table (metadata only, `local_path` NULL until bytes
arrive); and a `sync_state` table (one row per hub: `mode`,
`global_last_message_id`, `initial_sync_done`, `last_sync_at`).

Schema v3 (Slice 5) adds the `contact_phones` table — see below.

## Slice 4 — attachment bytes + media sends

The desktop shows real photos, plays the voice messages and videos it
can, and sends photos, GIFs, stickers, and files through the phone's
MMS sender. The transfer is chunked base64url over the existing JSON
envelope — no binary frames, no new transport.

### Wire protocol additions (protocol stays v1)

| Direction | Message | Shape |
|---|---|---|
| Client → server | `attachment_request` | `{"type":"attachment_request","attachment_id":"12","message_id":"789"}` (`message_id` is the membership guard — the phone verifies the attachment belongs to that message and the message to a non-vault conversation) |
| Server → client | `attachment_chunk` | `{"type":"attachment_chunk","attachment_id":"12","offset":0,"data_base64url":"…","final":false}` — one per 64 KiB of raw bytes; the final chunk also carries `sha256` (hex) + `size_bytes` (actual bytes read) |
| Server → client | `attachment_error` | `{"type":"attachment_error","attachment_id":"12","code":"attachment_unreadable","message":"…"}` (codes: `unknown_attachment`, `attachment_unreadable`, `attachment_too_large` (over the 25 MB download cap), `internal`) |
| Client → server | `attachment_upload_start` | `{"type":"attachment_upload_start","client_message_id":"3f2a…c41d","index":0,"mime_type":"image/jpeg","file_name":"photo.jpg","size_bytes":198402,"sha256":"ab12…"}` (`index` is the attachment's position in the send, 0-based, stickers included) |
| Client → server | `attachment_upload_chunk` | `{"type":"attachment_upload_chunk","client_message_id":"3f2a…c41d","index":0,"offset":0,"data_base64url":"…","final":false}` (streamed, no per-chunk ack) |
| Server → client | `attachment_upload_ready` / `attachment_upload_done` | `{"type":"attachment_upload_ready","client_message_id":"3f2a…c41d","index":0}` (`ready` = validated, staging created — no chunks before it; `done` = all chunks arrived, size + SHA-256 verified) |
| Server → client | `attachment_upload_error` | `{"type":"attachment_upload_error","client_message_id":"3f2a…c41d","index":0,"code":"upload_too_large","message":"…"}` (codes: `upload_too_large` (one file over 280 KB), `upload_bad_checksum`, `internal`) |
| Client → server | `send_message` (extended) | The Slice 3 shape gains one optional field: `"attachments":[{"upload_index":0,"mime_type":"image/jpeg","file_name":"photo.jpg","width":1600,"height":1200},{"sticker_emoji":"😂"}]` — each entry is exactly one of an upload reference or a sticker. A text send omits it entirely and is byte-identical to Slice 3. |
| Server → client | `message_failed` (extended) | Gains one code: `upload_expired` (the staged upload is gone — the desktop re-uploads from the kept bytes, then re-sends with the same key). |

Rust forwards the five new server→client types verbatim as
`sync-message` events (`channel.rs` `SYNC_MESSAGE_TYPES`); it parses
nothing new. A Slice 4 desktop talking to a Slice 3 phone gets
`error` for `attachment_request` — the engine treats that as
"attachments unavailable" and keeps the placeholders.

### Downloading: lazy only, no prefetch

The initial sync does not prefetch attachments. A download triggers
when a thread renders a placeholder whose bytes are missing and the
phone is connected (`SyncAttachmentView` requests on render; the
engine dedupes). At most 3 downloads run at once, the rest queue
FIFO (`src/lib/attachments.ts` `AttachmentDownloader`).

- **Integrity:** chunks accumulate in memory with `offset` checks; on
  the final chunk the desktop verifies size, then SHA-256 via
  `crypto.subtle` (when the webview offers it — otherwise size-only
  verification, a device check). A mismatch discards the bytes, with
  one automatic retry, then tap-to-retry.
- **Atomic cache write:** verified bytes go to `<id>.part` and are
  renamed to the final name — a crash mid-write leaves a `.part` file
  the render path ignores.
- **Interruption: restart, don't resume.** A dropped socket moves
  in-flight downloads to the interrupted set; the reconnect re-queues
  them. A 30 s stall (no chunk for one heartbeat interval) retries
  once in the manager, then fails. A failed download never
  auto-retries — scrolling must not restart a download the phone
  already refused.
- **No re-fetch:** before requesting, the engine checks the cache
  (`local_path` set AND the file exists with the expected size). A
  stale path is cleared and the download starts.

Rendering (`SyncAttachmentView`, §2.6): placeholder → downloading
(a subtle spinner + percent in the placeholder area) → `<img>` for
images (GIFs animate natively), `<video controls>` for video,
`<audio controls>` for playable audio, a file row with "Open" for
everything else → failed ("Couldn't download — tap to retry").
Clicking a photo opens the system viewer (no in-app lightbox in
Slice 4). Display URL: `convertFileSrc` first, Blob-URL fallback on
error (the asset protocol's app-data scope is a device check).

**Voice messages: the AMR exception.** Voice clips are AMR-NB in a
3GP container (`audio/3gpp`), and no desktop browser plays AMR
natively — there is no decoder on either side to reuse. Voice
messages download like any other file and render as a duration row
with "Open" (system player). Audio in a playable container
(mp3/ogg/wav/m4a) plays inline. In-app voice playback is a follow-up
slice with its own decoder decision.

### The cache (files on disk, not SQLite blobs)

`<appData>/attachments/<hub_id>/<attachment_id>.<ext>` — the id is
the phone's Room id (decimal), the extension comes from the MIME type
so the system viewer picks the right app. `attachments.local_path`
stores the relative path (`attachments/<hub_id>/<id>.jpg`), resolved
against `appDataDir()` at render time. Files, not blobs: the
plugin-sql bridge passes values as JSON, so a blob would travel as a
base64 string per photo and the database would grow by the sum of all
photos. No eviction, no size cap in Slice 4 — disk is cheap and MMS
attachments are small. The wipe paths: "Re-sync messages" deletes the
hub's attachments dir along with its rows, and a local message delete
deletes its files.

The cache is written through the official `tauri-plugin-fs` (Rust
crate + npm package, local file IO only — no network, no telemetry),
scoped in `capabilities/default.json` to
`$APPDATA/attachments/**` (read, write, mkdir, exists, remove,
rename, stat). No dialog plugin: file picking uses the web
`<input type="file">` elements in `ThreadView`.

### Sending: the phone's rules, mirrored exactly

Preparation happens on the desktop, before upload
(`src/lib/mediaPrep.ts` — a port of the phone's prep rules):

- **Budget** (`partParImage`, pure arithmetic, unit-tested in node):
  the 280 KB cap minus text bytes minus non-compressible attachments
  (video, audio, files — served first, never compressed), divided by
  the number of images; a share below 48 KB is a refusal. The
  budget runs at send time (the share depends on the final text +
  the full staged set); staging refuses only the always-unfittable
  case (a non-compressible file over the cap on its own).
- **Photos:** the phone's ladder — max dimension 1600 → 1024 → 800 px,
  JPEG quality 75 → 60 → 45 → 30 via canvas, first fit wins. A photo
  already under its share goes as-is. An undecodable file (e.g. HEIC)
  is refused with "This photo couldn't be prepared".
- **GIFs:** never JPEG-compressed — the desktop downloads the bytes
  itself (via `tauri-plugin-http`, the direct client-side call) and
  walks MEDIUM → SMALL → EXTRA-SMALL (`klipy.ts` exposes the XS
  tier as `xsUrl`), first rendition fitting the budget wins.
- **Stickers:** no bytes at all — the send carries `sticker_emoji`
  and the phone renders it. The picker offers exactly the phone's
  sticker set.
- **Files / video:** as-is, must fit the remaining budget. No
  transcoding either way.
- **Refusals use the phone's exact words:** "MMS limit reached
  (280 KB). Remove an attachment or shorten the text." The desktop
  mirrors the phone's behavior and limits exactly — no desktop-only
  policies.

The upload flow (`AttachmentUploader`, sequential — the total payload
is ≤ 280 KB): `attachment_upload_start` → await `ready` → stream the
64 KiB chunks → await `done`, per attachment, then the extended
`send_message` with the same `client_message_id` key. The Slice 3
dedup extends to media sends: a retry reuses the key, the phone's
dedup runs first, and an `upload_expired` answer triggers one
automatic re-upload from the pending entry's kept bytes, then a
re-send with the same key. A disconnect mid-upload fails the pending
send at once (rows become retryable) — offline refuses, never queues,
same as text. A reply + media sends the reply id (the phone's router
ignores it for MMS, like its own media sends — the quote drops on
reconcile).

**Own-sent media never re-downloads:** after the send reconciles,
the engine links each staged file to the new attachment id on the
reconciled message (match by order + size), moves it into the cache
under the new id, and sets `local_path` — the reconciled row renders
the local file immediately.

### What stays out (later slices)

Prefetch / background attachment sync; server-side thumbnails; an
in-app lightbox; in-app voice playback for AMR clips; video
transcoding; voice recording from the desktop; cache eviction /
storage management UI; upload/download resume; forwarding media
(a forward sends the text only). Contact avatars (Slice 5) reuse
this transfer with namespaced ids (`avatar:<normalized-number>`).

## Scheduled messages (Phase 2)

Scheduling from the desktop goes through the hub phone: the desktop
sends the schedule, the phone stores it and sends the message at the
chosen time. Text only — scheduled media needs its own design (the
phone's scheduler + media upload), so the dialog schedules text only.

### Wire protocol additions (protocol stays v1)

| Direction | Message | Shape |
|---|---|---|
| Client → server | `schedule_message` | `{"type":"schedule_message","client_message_id":"3f2a…c41d","conversation_id":"123","body":"See you at 6","send_at":1795123456789}` (`send_at` is epoch millis) |
| Server → client | `message_scheduled` | `{"type":"message_scheduled","client_message_id":"3f2a…c41d","message_id":"789","conversation_id":"123","send_at":1795123456789}` (the schedule ack; `message_id` is the phone's scheduled-message row id) |
| Client → server | `cancel_scheduled` | `{"type":"cancel_scheduled","client_message_id":"3f2a…c41d"}` (keyed by the schedule's client key, not the phone's row id) |
| Server → client | `schedule_cancelled` | `{"type":"schedule_cancelled","client_message_id":"3f2a…c41d"}` (the cancel ack — idempotent: the phone acks even for an unknown or already-fired key; only a genuine internal failure answers `message_failed`) |
| Server → client | `message_failed` | (the existing Slice 3 failure frame, matched by `client_message_id`) — the phone refused the schedule, or failed it at fire time; or a genuine internal failure answering a cancel |
| Server → client | `message_new` | (the existing live push) — the fired message, carrying the schedule's `client_message_id` |

### The pending schedule (in-memory + local record)

`src/lib/sync.ts` keeps two maps, both keyed by the desktop's UUID v4
client key: `pendingSchedules` (awaiting the `message_scheduled` ack)
and `confirmedSchedules` (acked, awaiting the fired message). The
`relay.scheduled` localStorage entry is the record the Scheduled view
renders — it is created only once the frame is on the wire, keyed by
the same client key, and cleared when the fired message arrives or the
schedule fails.

- `scheduleMessage(conversationId, body, sendAt)` generates the key,
  records the pending entry, and invokes `schedule_message`. An invoke
  failure drops the entry and returns `{ok: false}` — the caller shows
  the error and creates no record.
- `message_scheduled` moves the entry to confirmed; the app records
  the phone's row id for display/debug.
- `message_failed` for a tracked key removes the entry and shows an
  error dialog. The entry is not kept for retry: the phone never
  stored this schedule, so a fresh schedule (a new key) cannot
  double-fire.
- `message_new` carrying a tracked key clears the record — and the
  message itself continues down the normal live path, so it lands in
  the thread like any other message.

### Cancelling (Phase 2 follow-up)

Cancelling goes through the phone too: `cancelSchedule(key)` invokes
`cancel_scheduled` with the schedule's client key, and the local
record clears only when the `schedule_cancelled` ack arrives (the ack
is idempotent, so cancelling a pending — unacked — schedule, or a
record that survived a restart while the in-memory maps didn't, is
safe). A failed cancel — the invoke itself, or a `message_failed`
answering the cancel — shows an error dialog and KEEPS the local
record: the phone still holds the schedule. The engine tells a failed
cancel from a failed schedule with a `pendingCancels` set (keys with a
cancel in flight), checked before the failed-schedule branch. Offline,
a cancel is refused outright (no queueing): the entry stays and the
dialog says the message is still scheduled. The hub-not-default rule
does not apply — cancelling sends nothing. Legacy local-only entries
without a client key still delete locally, as before.

### Offline: refuse, don't queue (same rule as sends)

While disconnected the schedule entry points are disabled (the
composer's schedule button via the send-disabled reason, the detail
pane's Schedule row the same way), and a schedule attempted anyway —
the connection dropped between the dialog opening and confirming —
errors clearly instead of queueing. A disconnect does NOT fail a
schedule awaiting its ack (unlike a send): the phone may already hold
it, so failing it would be a lie — and a fresh schedule would
double-fire. Instead the reconnect re-sends the pending schedule with
the SAME key, and the phone's dedup makes that safe. If the linked
phone itself changes, the tracked schedules fail at once (they belong
to the old phone).

### What stays out

Scheduled media is out (see above).

## Slice 5 — contact sync (names + avatars)

The desktop knows the phone's contacts: display names + phone numbers,
synced over the existing encrypted LAN channel, with contact photos
(avatars) through Slice 4's chunked transfer. Group sender names, the
detail pane's member list, and the thread header's group subtitle show
names instead of raw addresses; 1:1 rows, the thread header, and the
detail pane show contact photos. `isContact` becomes real, closing the
loop on the Slice 3 cold-pitch fix (a stranger-only rule finally knows
what a stranger is).

### Wire protocol additions (protocol stays v1)

| Direction | Message | Shape |
|---|---|---|
| Client → server | `contacts_request` | `{"type":"contacts_request"}` (full snapshot on demand — repair / retry; a normal sync carries the snapshot inside `sync_request`) |
| Client → server | `avatar_request` | `{"type":"avatar_request","address":"+15551234567"}` (one contact photo, by normalized number) |
| Client → server | `set_contact_photo` | `{"type":"set_contact_photo","address":"+15551234567","photo_base64url":"/9j/4AAQ…"}` (round 3, item 9 — a photo picked here for a contact, as a 512 px JPEG in one frame; the phone writes it to the contact's PHOTO row) |
| Server → client | `action_result` (`set_contact_photo`) | `{"type":"action_result","action":"set_contact_photo","address":"+15551234567","ok":false,"code":"unknown_contact","message":"…"}` (round 3, item 9 — the ack for a photo set; `address` is echoed so the reply attributes to exactly one in-flight pick; codes: `unknown_contact`, `hub_no_contacts_write`, `photo_too_large`, `invalid_request`, `internal`) |
| Server → client | `contacts` | `{"type":"contacts","contacts":[CONTACT],"has_more":false}` (batches of 100, display-name order; streamed after `sync_started`, before conversations) |
| Server → client | `contact_updated` | `{"type":"contact_updated","contact":CONTACT,"removed_phones":["+15550001111"]}` (one contact changed or added — live delta; `removed_phones` only when the contact lost numbers) |
| Server → client | `contact_deleted` | `{"type":"contact_deleted","phones":["+15551234567"]}` (one contact deleted — live delta; the phones are its last-known numbers) |
| Server → client | `contacts_error` | `{"type":"contacts_error","code":"hub_no_contacts_access","message":"…"}` (codes: `hub_no_contacts_access`, `internal`) — separate from `sync_error` by design: message sync proceeds regardless |
| Server → client | `sync_started` (extended) | Gains one optional field: `total_contacts` (the snapshot size, for progress honesty) |

**CONTACT**: `display_name`, `phones[]` (normalized, first = primary),
`has_photo`, `photo_updated_at` (null when `has_photo` is false). No
contact id (Android contact ids are reassigned on merge/restore — the
wire identity is the set of normalized numbers), no emails, no groups.

A Slice 5 desktop talking to a Slice 4 phone sends `contacts_request`
and gets `error` — the engine treats that as "contacts unavailable"
and keeps raw addresses + placeholders (mixed-version behavior,
documented, not an error state). No capability negotiation is needed.

### Matching: one shared normalization, one fallback

`src/lib/contacts.ts` ports the phone's `normalizePhone` exactly
(keep a leading `+` only at index 0, digits, `*#`; strip the rest;
alphanumeric senders fall back to the trimmed raw form) and adds the
NANP suffix fallback at lookup time: after an exact normalized match
misses, a NANP-shaped number (exactly 10 digits, or 11 starting with
`1`) retries with its 10-digit suffix — so a contact saved without +1
still resolves when texts arrive with +1, and vice versa. Within NANP
the 10 digits are the whole number, so the fallback cannot confuse
two different people; international numbers match exactly only. Short
codes and alphanumeric senders never match a contact and show raw.
The matching is pure functions, covered by a node:test suite
(`tests/contacts.test.ts` — run with plain node, no test framework).

### The directory + schema v3

Schema v3 adds one table, keyed by number (a multi-number contact
fans out to one row per number — the number IS the join key):

```sql
CREATE TABLE IF NOT EXISTS contact_phones (
    number TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    has_photo INTEGER NOT NULL DEFAULT 0,
    photo_updated_at INTEGER,
    avatar_local_path TEXT
);
CREATE INDEX IF NOT EXISTS contact_phones_name_idx ON contact_phones(display_name);
```

No `hub_id` column — the snapshot prune and the resync wipe cover hub
change, like the conversations/messages tables. The engine also keeps
an in-memory `ContactDirectory` (a `Map`, loaded from SQLite at init)
so cached names render on an offline launch and render-time lookups
never hit the SQL bridge per row; SQLite is the durable cache, the Map
is the live view. A `contactsVersion` counter in React state re-renders
the name/avatar surfaces when the directory changes.

Schema v4 (round 3, item 9 — the contact-avatar picker) adds the
local-override columns to `contact_phones`: `local_avatar INTEGER NOT
NULL DEFAULT 0` and `local_avatar_baseline INTEGER`. A photo the user
picks here is a local override: it applies at once (the file lands at
`avatars/<hub>/<hash>.local.jpg` — a different name from the synced
photo, so an in-flight phone download can't overwrite the pick), and
it survives re-syncs AND restarts while the phone's `photo_updated_at`
still equals the baseline recorded at pick time. The moment the
phone's version moves — the phone wrote the photo, the user changed it
on the phone, or it was removed — the phone wins: the local file is
deleted and the phone's photo downloads next. A phone refusal keeps
the local choice and only shows the reason under the name in the
detail pane. There is no remove/reset option in this round.

- Snapshot: the phone streams the whole list in batches of 100, right
  after `sync_started` and before the conversation snapshot, in both
  sync modes (the mode choice is about message history). The desktop
  upserts each batch and, on `has_more: false`, prunes local numbers
  absent from the snapshot.
- Live delta: the phone watches the contacts provider and pushes
  `contact_updated` / `contact_deleted` the moment a contact changes
  (a rename shows on the desktop within seconds, no reconnect needed).
- `contacts_error` sets `SyncUiState.contactsAvailable = false`;
  Settings → Linked devices shows the reason with a Retry (which sends
  `contacts_request`). It never touches the SyncDialog state.

### Where names resolve (and where they don't)

The phone's conversation title stays authoritative for the list and
the thread header — the desktop does NOT recompute 1:1 titles from
contacts (the phone's `PhoneLookup` matching is more lenient than the
desktop's join). Names resolve only where the phone sends raw
addresses: group sender names above bubbles, the detail pane's member
list, the thread header's group subtitle, and reply quotes (via the
quoted message's `senderName`).

- `senderName` resolves at MAP time in the engine (`mapWireMessage`,
  with the directory passed to the mapper) — the resolved name is what
  gets stored in `relay.db`. A rename does not rewrite already-stored
  sender names until those messages re-sync.
- The participants lists resolve at RENDER time from the directory —
  they are computed from `conversation.addresses` on each render
  anyway, so a rename shows immediately there.

**`isContact`, finally real.** The engine sets it on every
conversation at wire-map time, and re-derives it over the cached
conversations whenever the directory changes (snapshot, delta, or
engine init load). It is DERIVED, never stored — `relay.db` gains no
`is_contact` column. The rule: true when EVERY address in the
conversation resolves to a known contact.

### Avatars through the Slice 4 transfer

A separate `avatar_request` type (avatars have no message, so Slice
4's `attachment_request` membership guard doesn't apply), but the
response frames are shared: `attachment_chunk` / `attachment_error`
with the namespaced id `avatar:<normalized-number>`. The desktop's
Slice 4 download manager handles avatars with the same queue (max 3
concurrent, FIFO), the same offset-checked accumulation, and the same
size + SHA-256 verification — the only branches are the id routing,
the cache check (existence + non-zero size, since no metadata size is
known in advance), and the cache path.

- **Cache:** `avatars/<hub_id>/<sha256hex(normalized)>.<ext>` under
  the app data dir — the Slice 4 layout with an `avatars/` sibling of
  `attachments/`. The extension comes from sniffing the downloaded
  bytes' magic (JPEG `FF D8` / PNG `89 50`) — the phone sends no MIME.
  Write-to-`.part` + rename after verification, same as attachments.
  The fs capability scope covers `$APPDATA/avatars/**` alongside
  `$APPDATA/attachments/**`.
- **Lazy, on render:** a list row / header / detail member renders for
  a contact with `has_photo` and no current local file → the engine
  requests `avatar:<number>`. No prefetch. A failed avatar degrades
  to initials, silently — no per-avatar retry UI. It retries on the
  next session, the next contact refresh, or a contact update for
  that number. A refused avatar (no photo on the phone) never
  re-requests until the contact's `has_photo` flips true.
- **Staleness:** `photo_updated_at` is the version. A
  `contact_updated` with a newer version (any contact edit bumps the
  timestamp, so this is coarse — a name edit also re-downloads the
  photo) deletes the cached file and clears the path; the next render
  re-requests. `has_photo` flipping false, a `contact_deleted`, or a
  snapshot prune deletes the cached file — no orphaned photos for
  deleted contacts. "Re-sync messages" deletes the hub's `avatars/`
  dir along with the contact rows.
- **Display:** `convertFileSrc` first, Blob-URL fallback — the same
  two-path display as Slice 4. `Avatar.tsx` gains an optional
  `photoSrc` prop (`<img>` filling the circle, `object-fit: cover`);
  on load error it falls back to initials. Group rows keep title
  initials — member photos land in the detail pane's member list
  (32 px avatars beside the resolved names), where there is room to
  show them properly. The `showAvatars` setting gates photos and
  initials alike.

### Privacy

Contacts cross only the existing encrypted LAN channel (TLS 1.2+
with the TOFU-pinned certificate, plus the Ed25519 device auth) — no
new endpoint, no cloud, no Google service. The wire carries names,
numbers, and photo presence/version — nothing else. At rest on the
desktop, `relay.db` is a plain SQLite file and the avatar files are
plain files in the app data dir — **no encryption at rest**, exactly
like the message cache Slice 2 already stores (a deliberate non-goal,
not an oversight: the protection is the OS user account). Revoking
the desktop stops all future sync immediately but does not wipe its
cache. Debug logging never prints contact names or numbers — counts
only. No new telemetry.

### What stays out (later slices)

Editing or creating contacts from the desktop (the "Create contact"
stub says adding contacts from the desktop arrives in a later
update); group creation; calling; contact groups/labels; emails,
notes, birthdays, postal addresses; the phone's own profile;
per-conversation custom avatars (phone-local appearance, like bubble
color); a contacts-list UI (the directory exists to resolve names and
photos in the messaging UI, not as a destination of its own).

## Licensing (stub — not enforced yet)

The desktop app will eventually refuse to run without a valid active
license. Enforcement is NOT built yet: `check_license()` in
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

- Calling (dial via the hub; audio bridge later)
- License enforcement (stub only, see above)
- Mobile onboarding screens (separate mobile work)
