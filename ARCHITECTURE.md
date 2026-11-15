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
- `start_sync(mode, since_message_id) -> ()` — enqueue a `sync_request`
  on the live session (`mode` is `"full"` | `"new_only"`,
  `since_message_id` the stored global cursor, `"0"` on a first sync).
  Errors with `"not connected"` when no session is live. The JS side
  sends the camelCase key `sinceMessageId`.
- `request_messages(conversation_id, before_id, limit) -> ()` — enqueue
  a `messages_request` (one page of one conversation, newest first).
  Errors with `"not connected"` when no session is live. The JS side
  sends camelCase `conversationId` / `beforeId`.
- `send_message(conversation_id, body, client_message_id,
  reply_to_message_id?) -> ()` (Slice 3) — enqueue a `send_message`
  (a text send in an existing conversation). `client_message_id` is the
  desktop's UUID v4 key for the send; a retry reuses it. The reply id
  is omitted entirely for a plain send. Errors with `"not connected"`
  when no session is live. The JS side sends camelCase `conversationId`
  / `clientMessageId` / `replyToMessageId`.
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
LAN path stays the default offline path. No cloud dependency exists in this
scaffold — nothing here talks to any server.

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
| Server → client | `sync_started` | `{"type":"sync_started","mode":"full","total_conversations":87,"total_messages":12340,"cursor_message_id":"98765","hub_is_default_sms":true}` |
| Server → client | `conversations` | `{"type":"conversations","conversations":[CONVERSATION],"has_more":false}` (batches of 100, most recent first) |
| Server → client | `messages_batch` | `{"type":"messages_batch","conversation_id":"123","messages":[MESSAGE],"has_more":true,"next_before_id":"456"}` (newest first) |
| Server → client | `sync_complete` | `{"type":"sync_complete","cursor_message_id":"98765"}` |
| Server → client | `message_new` | `{"type":"message_new","message":MESSAGE}` |
| Server → client | `message_updated` | `{"type":"message_updated","message_id":"789","conversation_id":"123","status":"delivered","reaction":"❤️"}` (partial: only changed fields) |
| Server → client | `conversation_updated` | `{"type":"conversation_updated","conversation":CONVERSATION}` (full row; `unread: 0` is the read-state signal — the phone only ever marks whole conversations read) |
| Server → client | `conversation_deleted` | `{"type":"conversation_deleted","conversation_id":"123"}` |
| Server → client | `sync_error` | `{"type":"sync_error","code":"hub_no_sms_access","message":"..."}` (codes: `hub_no_sms_access`, `hub_mirror_empty`, `internal`) |
| Server → client | `hub_status` | `{"type":"hub_status","is_default_sms":false}` (the phone's default-SMS role changed) |

Flow: one `sync_request` starts a server-driven stream (snapshot, then
every conversation's messages newest-first for `full`; conversations
only for `new_only`), ending in `sync_complete`. Live push
(`message_new` / `message_updated` / `conversation_updated` /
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

**ATTACHMENT** (metadata only in Slice 2 — no bytes): `id`,
`mime_type`, `file_name`, `size_bytes`, `width`, `height`,
`duration_ms`. The thread shows an honest placeholder ("Photo · 412 KB",
"Voice message · 0:12") until a follow-up slice downloads the bytes
(`local_path` stays NULL until then).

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
show raw addresses until contact sync lands.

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
| Server → client | `action_result` | `{"type":"action_result","action":"set_pin","conversation_id":"123","ok":true}` (the ack for every action type; `action` echoes the request type, `message_id` present for `set_reaction` / `set_pinned_message`) |

**MESSAGE gains `client_message_id`** (optional): present only on
messages this desktop sent — the phone stamps the key on the row at
send time. It is matched in memory, never stored in `relay.db`.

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
`setPinnedMessage` invoke the matching command after the UI applies
the optimistic change. `action_result` with `ok: false` reverts it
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

Media sending from the desktop (photos, GIFs, stickers, files, voice)
needs the attachment-upload path, the inverse of the attachment-bytes
follow-up — the picker still opens for browsing, but inserting one
into a send shows "Photos and GIFs from the desktop come in a later
update" instead of staging it, and forwarding a media message is
blocked (or text-only, when the message has body text). Deleting,
blocking, mark-unread, scheduling, and sending to a new conversation
are also out — see the Slice 3 design doc for the full list.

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

- Sending media from the desktop (photos, GIFs, stickers, files, voice
  — needs the attachment-upload path; text sends are Slice 3)
- Attachment bytes (photos, voice messages, files — metadata only in Slice 2)
- Contacts / contact-name resolution (group senders show raw addresses)
- Calling (dial via the hub; audio bridge later)
- License enforcement (stub only, see above)
- Mobile onboarding screens (separate mobile work)
