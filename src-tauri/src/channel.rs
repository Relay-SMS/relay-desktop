//! The encrypted channel to the hub phone: TLS (TOFU-pinned) + WebSocket +
//! Ed25519 challenge/response auth, with heartbeat and reconnect.
//!
//! Wire contract: ARCHITECTURE.md ("Transport and encryption (Slice 1)").
//! The phone is the server (`wss://<host>:47831/sync`); this app is the
//! client. The TLS certificate is transport-only — device authentication
//! is the Ed25519 challenge/response below, a separate key system.
//!
//! Self-contained Relay code: the only thing shared with the hub phone is
//! the wire protocol spec.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::{SinkExt, StreamExt};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error as RustlsError, SignatureScheme};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio::time::{interval, timeout};
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream, connect_async_tls_with_config, tungstenite::Message,
};

use crate::discovery::{self, DiscoveredPhone};
use crate::keys::{self, DeviceIdentity};
use crate::sync::DeviceKind;

/// WebSocket path on the hub.
const SYNC_PATH: &str = "/sync";
/// How often the client sends `ping`.
const PING_INTERVAL: Duration = Duration::from_secs(30);
/// A `pong` not seen within this long after its `ping` means a dead channel.
const PONG_TIMEOUT: Duration = Duration::from_secs(10);
/// The hub closes sockets that have not completed auth within 10s; the
/// client gives up on the same budget.
const AUTH_TIMEOUT: Duration = Duration::from_secs(10);
/// Reconnect backoff steps (seconds), capped at the last value.
const BACKOFF_SECS: &[u64] = &[1, 2, 5, 10, 30];
/// A connect to a dead host must fail fast: without a timeout the TCP
/// SYN retransmits for ~2 minutes, and the loop would sit inside one
/// attempt while the phone is already back on the network at a new
/// address. 10s is far more than a LAN connect needs.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Consecutive failed attempts before the loop re-runs mDNS discovery
/// to find the hub at a new address (its IP can change while it is
/// away, and retrying the remembered address then fails forever).
const REDISCOVERY_AFTER_FAILURES: usize = 3;
/// Failed attempts between re-discovery scans after the first one —
/// the scan itself browses for seconds, so it must not run on every
/// failure.
const REDISCOVERY_EVERY_FAILURES: usize = 3;
/// How long a re-discovery scan browses.
const REDISCOVERY_SCAN_SECS: u64 = 5;
/// How long `connect_to_phone` waits for the first attempt to resolve
/// before returning the current status.
const FIRST_ATTEMPT_WAIT: Duration = Duration::from_secs(20);
/// How often the session loop checks for a missed pong.
const PONG_CHECK_INTERVAL: Duration = Duration::from_secs(1);
/// Outbound queue depth for frontend→hub frames (sync requests, sends,
/// actions). The frontend issues them rarely and one at a time; 64 is
/// far more than any burst needs.
const OUTBOUND_CAPACITY: usize = 64;

/// Message types the sync engine speaks (Slices 2–5). Rust does no sync
/// parsing — these are forwarded verbatim to the frontend as one
/// `sync-message` Tauri event, and the TypeScript engine in
/// `src/lib/sync.ts` owns the state machine.
const SYNC_MESSAGE_TYPES: &[&str] = &[
    "sync_started",
    "sync_complete",
    "sync_error",
    "conversations",
    "messages_batch",
    "message_new",
    "message_updated",
    "conversation_updated",
    "conversation_deleted",
    "hub_status",
    // Slice 3: send acks + action acks (same verbatim forwarding).
    "message_sent",
    "message_failed",
    "action_result",
    // Phase 2: the schedule ack + the cancel ack (failures reuse
    // `message_failed`).
    "message_scheduled",
    "schedule_cancelled",
    // Slice 4: attachment download + upload acks. These five are every
    // server→client type §4 defines — the other three §4 types
    // (`attachment_request`, `attachment_upload_start`,
    // `attachment_upload_chunk`) travel client→server, and the extended
    // send reuses the Slice 3 `message_sent` / `message_failed` acks
    // (`message_failed` gains the `upload_expired` code).
    "attachment_chunk",
    "attachment_error",
    "attachment_upload_ready",
    "attachment_upload_done",
    "attachment_upload_error",
    // Slice 5: the contact snapshot, live deltas, and the
    // contacts-unavailable signal (message sync proceeds regardless).
    "contacts",
    "contact_updated",
    "contact_deleted",
    "contacts_error",
    // New group: the phone's answer to `create_conversation` — the
    // created (or existing) conversation. Without this the frame is
    // silently dropped and the dialog hangs forever (the frontend
    // has the case; Rust never forwarded it).
    "conversation_created",
    // Live audio calling: the phone's call frames — `incoming_call`
    // (a call arrived, with the number), `call_state` (active /
    // ended), `dial_result` (the phone's answer to `dial_request`).
    // Without these the frames are silently dropped and the call UI
    // never moves (the frontend has the cases; Rust never forwarded
    // them).
    "incoming_call",
    "call_state",
    "dial_result",
];

/// The live WebSocket to the hub (TLS stream over TCP).
type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Connection state, serialized exactly as the frontend expects
/// ("disconnected" | "connecting" | "connected" | "failed").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionState {
    Disconnected,
    Connecting,
    Connected,
    Failed,
}

/// The status object returned by the commands and emitted as the
/// `connection-state` event payload on every change.
#[derive(Debug, Clone, Serialize)]
pub struct ConnectionStatus {
    pub state: ConnectionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hub_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hub_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ConnectionStatus {
    fn disconnected() -> Self {
        Self {
            state: ConnectionState::Disconnected,
            hub_name: None,
            hub_id: None,
            error: None,
        }
    }

    fn connecting() -> Self {
        Self {
            state: ConnectionState::Connecting,
            hub_name: None,
            hub_id: None,
            error: None,
        }
    }

    fn connected(hub_id: String, hub_name: String) -> Self {
        Self {
            state: ConnectionState::Connected,
            hub_name: Some(hub_name),
            hub_id: Some(hub_id),
            error: None,
        }
    }

    fn failed(error: String) -> Self {
        Self {
            state: ConnectionState::Failed,
            hub_name: None,
            hub_id: None,
            error: Some(error),
        }
    }
}

/// Install the process-default rustls crypto provider (ring), once.
/// `ClientConfig::builder()` needs one; calling this again later is a
/// harmless no-op. Runs at startup and again before the first connect.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// rustls verifier implementing trust-on-first-use fingerprint pinning.
///
/// The hub uses a self-signed certificate; there is no CA to check
/// against. Instead the SHA-256 fingerprint of the certificate is pinned
/// on first connect and stored next to the device key. A later mismatch
/// is a hard refusal. Hostname checking is deliberately skipped: the
/// fingerprint IS the identity check. There is no unencrypted fallback.
///
/// The pin is per hub, keyed by the expected hub id (from the mDNS TXT
/// record / the stored link): with two hubs on one network a single pin
/// would deadlock pairing — the first hub's handshake pins its cert and
/// the second hub then hard-fails TLS. A mismatch fails only that hub.
#[derive(Debug)]
struct TofuVerifier {
    /// Fingerprint pinned on an earlier connect to this hub, if any.
    pinned: Option<[u8; 32]>,
    /// Where a newly pinned fingerprint is stored.
    data_dir: PathBuf,
    /// The hub this verifier is for (its pin file's key).
    hub_id: String,
    /// Crypto provider used for handshake signature verification.
    provider: Arc<CryptoProvider>,
}

impl TofuVerifier {
    fn new(data_dir: PathBuf, hub_id: String, provider: Arc<CryptoProvider>) -> Self {
        let pinned = keys::load_pinned_fingerprint(&data_dir, &hub_id);
        Self {
            pinned,
            data_dir,
            hub_id,
            provider,
        }
    }
}

impl ServerCertVerifier for TofuVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let fingerprint: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
        match self.pinned {
            None => {
                // First connect to this hub: pin and persist (per-hub —
                // another hub's pin never applies here). A persistence
                // failure must not silently leave us unpinned, so fail
                // the handshake rather than continuing without a pin.
                keys::store_pinned_fingerprint(&self.data_dir, &self.hub_id, &fingerprint)
                    .map_err(RustlsError::General)?;
                Ok(ServerCertVerified::assertion())
            }
            Some(pinned) if pinned == fingerprint => Ok(ServerCertVerified::assertion()),
            Some(_) => Err(RustlsError::General(
                "hub TLS certificate fingerprint does not match the pinned fingerprint".to_string(),
            )),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// TLS client config for one connect attempt: TOFU verifier (pinned to
/// the expected hub), TLS 1.2 minimum (rustls default versions are 1.3
/// + 1.2), no client cert.
fn tls_config(data_dir: &Path, hub_id: &str) -> Result<ClientConfig, String> {
    install_crypto_provider();
    let provider = CryptoProvider::get_default()
        .cloned()
        .ok_or_else(|| "no TLS crypto provider available".to_string())?;
    let verifier = TofuVerifier::new(data_dir.to_path_buf(), hub_id.to_string(), provider);
    Ok(ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth())
}

/// `wss://host:port/sync`, bracketing IPv6 literals.
fn ws_url(host: &str, port: u16) -> String {
    if host.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("wss://[{host}]:{port}{SYNC_PATH}")
    } else {
        format!("wss://{host}:{port}{SYNC_PATH}")
    }
}

fn unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Auth-failure error strings lead with the protocol reason code verbatim
/// so the frontend can match `unknown_device` (and friends) and show
/// friendly guidance without a second round-trip.
fn auth_failed_message(reason: &str) -> String {
    match reason {
        "unknown_device" => "unknown_device: this device isn't paired on the hub phone yet — scan the pairing QR first"
            .to_string(),
        "bad_signature" => {
            "bad_signature: the hub rejected this device's signature — re-pair from the hub phone"
                .to_string()
        }
        "revoked" => {
            "revoked: this device was removed from the hub phone — re-pair to link it again"
                .to_string()
        }
        "protocol" => "protocol: the hub rejected the connection for a protocol error".to_string(),
        other => format!("{other}: the hub refused authentication"),
    }
}

/// Human-readable form of a WebSocket/TLS connect failure, calling out a
/// fingerprint mismatch (the phone's certificate changed) distinctly.
fn describe_ws_error(error: &tokio_tungstenite::tungstenite::Error) -> String {
    use tokio_tungstenite::tungstenite::Error;
    match error {
        Error::Io(e) => {
            let text = e.to_string();
            if text.contains("fingerprint does not match") {
                "hub TLS certificate changed: its fingerprint does not match the pinned one — re-pair from the hub phone to trust the new certificate"
                    .to_string()
            } else {
                format!("cannot reach the hub: {text}")
            }
        }
        Error::Tls(e) => format!("TLS error: {e}"),
        Error::Http(response) => {
            format!("hub rejected the connection (HTTP {})", response.status())
        }
        other => format!("connection failed: {other}"),
    }
}

fn message_type(value: &serde_json::Value) -> Option<&str> {
    value.get("type").and_then(serde_json::Value::as_str)
}

async fn send_json(ws: &mut WsStream, value: &serde_json::Value) -> Result<(), String> {
    let text = serde_json::to_string(value).map_err(|e| format!("cannot encode message: {e}"))?;
    ws.send(Message::text(text))
        .await
        .map_err(|e| format!("cannot send to hub: {e}"))?;
    Ok(())
}

async fn answer_ping(ws: &mut WsStream, ping: &serde_json::Value) -> Result<(), String> {
    let t = ping
        .get("t")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let pong = serde_json::json!({ "type": "pong", "t": t });
    send_json(ws, &pong).await
}

/// Read the next JSON text message. WS-level pings are answered here;
/// anything else that is not a JSON text message ends the read with an
/// error (a close or a dropped socket is a dead channel).
async fn next_json(ws: &mut WsStream) -> Result<serde_json::Value, String> {
    loop {
        match ws.next().await {
            Some(Ok(Message::Text(text))) => {
                return serde_json::from_str(text.as_str())
                    .map_err(|e| format!("protocol: hub sent invalid JSON: {e}"));
            }
            Some(Ok(Message::Binary(_))) => {
                return Err("protocol: hub sent a binary message".to_string());
            }
            Some(Ok(Message::Ping(payload))) => {
                ws.send(Message::Pong(payload))
                    .await
                    .map_err(|e| format!("connection to hub lost: {e}"))?;
            }
            Some(Ok(Message::Close(_))) => {
                return Err("hub closed the connection".to_string());
            }
            Some(Ok(_)) => {}
            Some(Err(e)) => return Err(format!("connection to hub lost: {e}")),
            None => return Err("connection to hub lost".to_string()),
        }
    }
}

/// Run hello -> challenge -> auth -> auth_ok over an open socket.
/// Returns (hub_id, hub_name) on success.
async fn authenticate(
    ws: &mut WsStream,
    identity: &DeviceIdentity,
) -> Result<(String, String), String> {
    let hello = serde_json::json!({
        "type": "hello",
        "protocol": 1,
        "device_id": identity.device_id,
        "kind": DeviceKind::Desktop.as_str(),
        "name": identity.display_name,
    });
    send_json(ws, &hello).await?;

    // Expect `challenge` next (a stray `ping` is answered, not fatal).
    let challenge_b64 = loop {
        let value = next_json(ws).await?;
        match message_type(&value) {
            Some("challenge") => {
                break value
                    .get("challenge")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| "protocol: challenge message has no challenge".to_string())?
                    .to_string();
            }
            Some("ping") => {
                answer_ping(ws, &value).await?;
            }
            Some("error") => {
                return Err(format!(
                    "hub error during auth: {}",
                    value
                        .get("message")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("unknown error")
                ));
            }
            other => {
                return Err(format!(
                    "protocol: expected a challenge, got {}",
                    other.unwrap_or("a message with no type")
                ));
            }
        }
    };

    let challenge = URL_SAFE_NO_PAD
        .decode(challenge_b64.as_bytes())
        .map_err(|_| "protocol: challenge is not valid base64url".to_string())?;
    if challenge.len() != 32 {
        return Err("protocol: challenge is not 32 bytes".to_string());
    }
    // The signature covers the RAW challenge bytes, not the base64 text.
    let signature = URL_SAFE_NO_PAD.encode(identity.sign(&challenge));
    let auth = serde_json::json!({
        "type": "auth",
        "device_id": identity.device_id,
        "signature": signature,
    });
    send_json(ws, &auth).await?;

    loop {
        let value = next_json(ws).await?;
        match message_type(&value) {
            Some("auth_ok") => {
                let hub_id = value
                    .get("hub_id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let hub_name = value
                    .get("hub_name")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("SMS Relay")
                    .to_string();
                return Ok((hub_id, hub_name));
            }
            Some("auth_failed") => {
                let reason = value
                    .get("reason")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("protocol");
                return Err(auth_failed_message(reason));
            }
            Some("ping") => {
                answer_ping(ws, &value).await?;
            }
            Some("error") => {
                return Err(format!(
                    "hub error during auth: {}",
                    value
                        .get("message")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("unknown error")
                ));
            }
            other => {
                return Err(format!(
                    "protocol: expected auth_ok, got {}",
                    other.unwrap_or("a message with no type")
                ));
            }
        }
    }
}

/// One connect + auth attempt. On success returns the live stream and the
/// hub's identity; on failure returns a human-readable error string.
/// `hub_id` is the expected hub (from discovery / the stored link) —
/// the TLS pin is keyed by it, so a mismatch fails only this hub.
async fn attempt_connect(
    host: &str,
    port: u16,
    identity: &DeviceIdentity,
    data_dir: &Path,
    hub_id: &str,
) -> Result<(WsStream, String, String), String> {
    let url = ws_url(host, port);
    let config = tls_config(data_dir, hub_id)?;
    // Bounded: a dead host must fail here in seconds, not after the
    // OS TCP timeout (~2 min) — the retry loop needs the failure
    // promptly so it can reach re-discovery.
    let connect = connect_async_tls_with_config(
        url.as_str(),
        None,
        false,
        Some(Connector::Rustls(Arc::new(config))),
    );
    let (mut ws, _response) = match timeout(CONNECT_TIMEOUT, connect).await {
        Ok(result) => result.map_err(|e| describe_ws_error(&e))?,
        Err(_) => {
            return Err(format!(
                "cannot reach the hub at {host}:{port}: connection timed out after {}s",
                CONNECT_TIMEOUT.as_secs()
            ));
        }
    };

    // Auth phase inside the 10s budget (the hub closes unauthenticated
    // sockets after 10s).
    match timeout(AUTH_TIMEOUT, authenticate(&mut ws, identity)).await {
        Ok(result) => result.map(|(hub_id, hub_name)| (ws, hub_id, hub_name)),
        Err(_) => {
            let _ = ws.close(None).await;
            Err("auth timed out: the hub did not answer within 10s".to_string())
        }
    }
}

/// Why an authenticated session ended.
enum SessionEnd {
    /// Socket dropped or pong missed: reconnect with backoff.
    Dropped(String),
    /// Hub sent `revoked`: stop reconnecting entirely.
    Revoked,
}

/// Run an authenticated session: heartbeat + inbound messages until the
/// socket drops, the pong times out, or the hub revokes us.
///
/// `outbound_rx` carries JSON the frontend asked to send (sync requests,
/// sends, actions); whatever arrives is written to the socket. `app`
/// emits the `sync-message` event for every inbound sync type — Rust
/// forwards the raw JSON verbatim and never parses sync payloads.
async fn run_session(
    ws: &mut WsStream,
    mut outbound_rx: mpsc::Receiver<String>,
    app: AppHandle,
) -> SessionEnd {
    let mut ping_timer = interval(PING_INTERVAL);
    // The first tick fires immediately; skip it so the first ping goes
    // out after a full interval.
    ping_timer.tick().await;
    let mut pong_check = interval(PONG_CHECK_INTERVAL);
    let mut pending_ping: Option<(u64, Instant)> = None;

    loop {
        tokio::select! {
            _ = ping_timer.tick() => {
                let t = unix_millis();
                let ping = serde_json::json!({ "type": "ping", "t": t });
                if send_json(ws, &ping).await.is_err() {
                    return SessionEnd::Dropped("connection to hub lost".to_string());
                }
                pending_ping = Some((t, Instant::now()));
            }
            _ = pong_check.tick() => {
                if let Some((_, sent)) = pending_ping {
                    if sent.elapsed() > PONG_TIMEOUT {
                        return SessionEnd::Dropped(
                            "hub stopped answering pings".to_string(),
                        );
                    }
                }
            }
            // Outbound sync traffic: whatever the frontend enqueued goes
            // straight to the socket. If the send fails the channel is
            // dead, same as any other write failure.
            Some(json) = outbound_rx.recv() => {
                if ws.send(Message::text(json)).await.is_err() {
                    return SessionEnd::Dropped("connection to hub lost".to_string());
                }
            }
            msg = ws.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(value) =
                            serde_json::from_str::<serde_json::Value>(text.as_str())
                        {
                            match message_type(&value) {
                                Some("pong") => {
                                    pending_ping = None;
                                }
                                Some("ping") => {
                                    if answer_ping(ws, &value).await.is_err() {
                                        return SessionEnd::Dropped(
                                            "connection to hub lost".to_string(),
                                        );
                                    }
                                }
                                Some("revoked") => return SessionEnd::Revoked,
                                Some("error") => {
                                    // A hub-side error note; the channel stays up.
                                    eprintln!(
                                        "hub error: {}",
                                        value
                                            .get("message")
                                            .and_then(serde_json::Value::as_str)
                                            .unwrap_or("unknown error")
                                    );
                                    // Forwarded too: the frontend fails an
                                    // in-flight create on it (an older phone
                                    // answers `create_conversation` with
                                    // "unknown message type" — without this
                                    // the dialog hangs in silence).
                                    let _ = app.emit("sync-message", &value);
                                }
                                // Sync traffic (Slice 2): forward the raw
                                // JSON to the frontend engine verbatim.
                                // `sync_error` is a sync type, not the
                                // generic `error` above — the engine
                                // shows it in the sync dialog.
                                Some(t) if SYNC_MESSAGE_TYPES.contains(&t) => {
                                    let _ = app.emit("sync-message", &value);
                                }
                                // Unknown future message type: ignore.
                                _ => {}
                            }
                        }
                        // Invalid JSON mid-session: ignore, channel stays up.
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if ws.send(Message::Pong(payload)).await.is_err() {
                            return SessionEnd::Dropped("connection to hub lost".to_string());
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        return SessionEnd::Dropped("hub closed the connection".to_string());
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        return SessionEnd::Dropped(format!("connection to hub lost: {e}"));
                    }
                }
            }
        }
    }
}

/// Target hub for (re)connects. The hub id rides along: the TLS pin is
/// keyed by it, and two hubs sharing one address (a DHCP reassignment)
/// are different targets, never the same.
#[derive(Debug, Clone, PartialEq, Eq)]
struct HubTarget {
    host: String,
    port: u16,
    hub_id: String,
}

struct Inner {
    status: ConnectionStatus,
    /// Known hub: auto-reconnect only runs while this is set.
    hub: Option<HubTarget>,
    /// The hub id from the last successful auth on this target (the
    /// stable id in the mDNS TXT record — the address is not stable).
    /// Re-discovery matches a phone found at a new address against
    /// it. Cleared when the target changes, on disconnect, and on
    /// revocation, so a stale id can never steer a different hub's
    /// reconnect.
    hub_id: Option<String>,
    /// The running connect/session task, if any.
    task: Option<tokio::task::JoinHandle<()>>,
    /// Outbound queue for the live session, if any. Set when a session
    /// starts, cleared when it ends — `None` means "not connected".
    outbound: Option<mpsc::Sender<String>>,
}
    /// Outbound queue for the live session, if any. Set when a session
    /// starts, cleared when it ends — `None` means "not connected".
    outbound: Option<mpsc::Sender<String>>,
}

/// Owns the channel to the hub phone: connection state, the background
/// connect/session task, and the `connection-state` event.
///
/// Kept in Tauri managed state as `Arc<ChannelManager>` (see `lib.rs`
/// `setup`); the background task holds a clone so it can publish status
/// changes.
pub struct ChannelManager {
    app: AppHandle,
    inner: Mutex<Inner>,
    /// Broadcasts every status change; `connect` waits on it for the
    /// first attempt to resolve.
    status_tx: watch::Sender<ConnectionStatus>,
}

impl ChannelManager {
    pub fn new(app: AppHandle) -> Self {
        let initial = ConnectionStatus::disconnected();
        let (status_tx, _rx) = watch::channel(initial.clone());
        Self {
            app,
            inner: Mutex::new(Inner {
                status: initial,
                hub: None,
                hub_id: None,
                task: None,
                outbound: None,
            }),
            status_tx,
        }
    }

    /// Current status (what `get_connection_status` returns).
    pub fn status(&self) -> ConnectionStatus {
        self.lock_inner().status.clone()
    }

    /// Connect to a hub: TLS + auth, then keep the session alive with
    /// reconnects until `disconnect` or revocation.
    ///
    /// `hub_id` is the expected hub (from discovery / the stored link)
    /// — the TLS pin is keyed by it, so a mismatch fails only this
    /// hub and the caller can try another. An empty id (an old phone
    /// whose mDNS record carries none) falls back to the legacy
    /// single pin file.
    ///
    /// Returns the status the first attempt resolves to (connected, or
    /// failed with the reason). The background task keeps retrying after
    /// that; later outcomes arrive via the `connection-state` event.
    pub async fn connect(
        self: &Arc<Self>,
        host: String,
        port: u16,
        hub_id: String,
    ) -> ConnectionStatus {
        // Already on this hub? Report the live status.
        {
            let inner = self.lock_inner();
            if inner.hub.as_ref()
                == Some(&HubTarget {
                    host: host.clone(),
                    port,
                    hub_id: hub_id.clone(),
                })
                && matches!(
                    inner.status.state,
                    ConnectionState::Connected | ConnectionState::Connecting
                )
            {
                return inner.status.clone();
            }
        }

        // Switching hubs (or reconnecting after a failure): stop the old
        // task first.
        self.stop_task();

        let data_dir = match self.app_data_dir() {
            Ok(dir) => dir,
            Err(error) => {
                let status = ConnectionStatus::failed(error);
                self.set_status(status.clone());
                return status;
            }
        };
        let identity = match keys::load_or_create_identity(&data_dir) {
            Ok(identity) => identity,
            Err(error) => {
                let status = ConnectionStatus::failed(error);
                self.set_status(status.clone());
                return status;
            }
        };

        let target = HubTarget { host, port, hub_id };
        {
            let mut inner = self.lock_inner();
            // A new target is a new hub until auth says otherwise —
            // the old hub's id must never steer re-discovery for this
            // target. Reconnecting to the SAME target keeps the id:
            // the phone may have moved since the last session, and
            // re-discovery is exactly how the loop finds it again.
            if inner.hub.as_ref() != Some(&target) {
                inner.hub_id = None;
            }
            inner.hub = Some(target.clone());
        }
        self.set_status(ConnectionStatus::connecting());

        let mut status_rx = self.status_tx.subscribe();
        let manager = Arc::clone(self);
        let task = tokio::spawn(async move {
            manager.run_loop(target, identity, data_dir).await;
        });
        self.lock_inner().task = Some(task);

        // Wait for the first attempt to resolve (connected / failed) so
        // the command returns the real outcome instead of "connecting".
        let _ = timeout(
            FIRST_ATTEMPT_WAIT,
            status_rx.wait_for(|s| s.state != ConnectionState::Connecting),
        )
        .await;
        self.status()
    }

    /// Close the channel and stop reconnecting.
    pub fn disconnect(&self) {
        self.stop_task();
        {
            let mut inner = self.lock_inner();
            inner.hub = None;
            inner.hub_id = None;
        }
        self.set_status(ConnectionStatus::disconnected());
    }

    /// Forget a hub: close the channel and stop reconnecting (like
    /// `disconnect`), and delete that hub's pinned TLS fingerprint, so
    /// a later pairing re-trusts it from scratch. Only that hub's pin
    /// goes — other hubs' pins survive. The frontend wipes the cached
    /// messages itself after this returns.
    pub fn forget(&self, hub_id: &str) -> Result<(), String> {
        self.disconnect();
        let data_dir = self.app_data_dir()?;
        keys::delete_pinned_fingerprint(&data_dir, hub_id)
    }

    /// Enqueue one JSON message (a sync request) for the live session.
    /// Errors with "not connected" when no session is live — the
    /// frontend turns that into a retry once reconnected. The sender is
    /// cloned out of the lock before awaiting, so no lock is held across
    /// the send.
    pub async fn send_sync_message(&self, json: String) -> Result<(), String> {
        let sender = self.lock_inner().outbound.clone();
        match sender {
            Some(sender) => sender
                .send(json)
                .await
                .map_err(|_| "not connected".to_string()),
            None => Err("not connected".to_string()),
        }
    }

    fn app_data_dir(&self) -> Result<PathBuf, String> {
        self.app
            .path()
            .app_data_dir()
            .map_err(|e| format!("cannot find app data dir: {e}"))
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Record a new status, notify waiters, and emit `connection-state`.
    /// Called on EVERY state change.
    fn set_status(&self, status: ConnectionStatus) {
        self.lock_inner().status = status.clone();
        let _ = self.status_tx.send(status.clone());
        let _ = self.app.emit("connection-state", status);
    }

    /// Abort the background task, if any, without touching status/hub.
    fn stop_task(&self) {
        if let Some(task) = self.lock_inner().task.take() {
            task.abort();
        }
    }

    /// Background task: connect, run the session, reconnect with backoff.
    /// Runs until the hub is forgotten (disconnect), the device is
    /// revoked, or the task is aborted.
    ///
    /// The hub's address can change while it is away (a new IP from
    /// the router), so retrying the remembered address alone would
    /// fail forever: once failures pile up, the loop re-runs mDNS
    /// discovery and switches to the same hub — matched by its stable
    /// id — at its new address (see `rediscover`).
    async fn run_loop(
        self: Arc<Self>,
        mut target: HubTarget,
        identity: DeviceIdentity,
        data_dir: PathBuf,
    ) {
        let mut backoff_idx = 0usize;
        let mut consecutive_failures = 0usize;
        let mut next_rediscovery_at = REDISCOVERY_AFTER_FAILURES;
        loop {
            // Stop if the hub was forgotten while we were working.
            if self.lock_inner().hub.as_ref() != Some(&target) {
                return;
            }
            if self.status().state != ConnectionState::Connecting {
                self.set_status(ConnectionStatus::connecting());
            }

            match attempt_connect(
                &target.host,
                target.port,
                &identity,
                &data_dir,
                &target.hub_id,
            )
            .await
            {
                Ok((mut ws, hub_id, hub_name)) => {
                    backoff_idx = 0;
                    consecutive_failures = 0;
                    next_rediscovery_at = REDISCOVERY_AFTER_FAILURES;
                    // Remember the hub id: re-discovery matches a
                    // phone found at a new address against it (the id
                    // is stable — the address is not).
                    self.lock_inner().hub_id = Some(hub_id.clone());
                    // Open the outbound queue BEFORE announcing
                    // "connected": a sync request issued on the
                    // connection event must find a live session.
                    let (outbound_tx, outbound_rx) = mpsc::channel(OUTBOUND_CAPACITY);
                    self.lock_inner().outbound = Some(outbound_tx);
                    self.set_status(ConnectionStatus::connected(hub_id, hub_name));
                    let end = run_session(&mut ws, outbound_rx, self.app.clone()).await;
                    // Session over: no more outbound traffic until the
                    // next connect.
                    self.lock_inner().outbound = None;
                    match end {
                        SessionEnd::Revoked => {
                            // Revoked: drop to disconnected and STOP
                            // reconnecting. The hub deleted our key; only
                            // a fresh pairing can link us again.
                            {
                                let mut inner = self.lock_inner();
                                inner.hub = None;
                                inner.hub_id = None;
                                inner.task = None;
                            }
                            let mut status = ConnectionStatus::disconnected();
                            status.error = Some(auth_failed_message("revoked"));
                            self.set_status(status);
                            return;
                        }
                        SessionEnd::Dropped(error) => {
                            self.set_status(ConnectionStatus::failed(error));
                            consecutive_failures =
                                consecutive_failures.saturating_add(1);
                        }
                    }
                }
                Err(error) => {
                    self.set_status(ConnectionStatus::failed(error));
                    consecutive_failures = consecutive_failures.saturating_add(1);
                }
            }

            // Reconnect with backoff (1s, 2s, 5s, 10s, 30s cap) — but
            // only while a hub is still known.
            if self.lock_inner().hub.as_ref() != Some(&target) {
                return;
            }

            // The hub may have moved: once failures pile up, re-run
            // discovery and switch to the same hub at its new address.
            // A switch connects at once (no backoff sleep on a fresh
            // target); a scan that finds nothing just falls through
            // to the backoff below, and the next scan waits for more
            // failures — the loop never spins.
            if consecutive_failures >= next_rediscovery_at {
                next_rediscovery_at =
                    consecutive_failures.saturating_add(REDISCOVERY_EVERY_FAILURES);
                if let Some(found) = self.rediscover(&target).await {
                    target = found;
                    self.lock_inner().hub = Some(target.clone());
                    backoff_idx = 0;
                    consecutive_failures = 0;
                    next_rediscovery_at = REDISCOVERY_AFTER_FAILURES;
                    continue;
                }
            }

            let delay = BACKOFF_SECS[backoff_idx.min(BACKOFF_SECS.len() - 1)];
            backoff_idx = backoff_idx.saturating_add(1);
            tokio::time::sleep(Duration::from_secs(delay)).await;
        }
    }

    /// Re-run mDNS discovery looking for the known hub at a new
    /// address. Returns the new target when the SAME hub id answers
    /// from a different host/port; `None` when the hub is not found,
    /// has not moved, has never authenticated in this run, or the scan
    /// itself fails — the retry loop then just continues on the
    /// remembered address until the next scan. A failed scan is
    /// logged, never fatal.
    async fn rediscover(&self, target: &HubTarget) -> Option<HubTarget> {
        let hub_id = self.lock_inner().hub_id.clone()?;
        let phones =
            match discovery::scan_for_phones(Duration::from_secs(REDISCOVERY_SCAN_SECS)).await {
                Ok(phones) => phones,
                Err(error) => {
                    eprintln!("re-discovery scan failed: {error}");
                    return None;
                }
            };
        let found = phones
            .into_iter()
            .find(|phone| is_same_hub_at_new_address(phone, &hub_id, target))?;
        eprintln!(
            "hub moved: {}:{} -> {}:{}",
            target.host, target.port, found.host, found.port
        );
        // Visible on the frontend too: the diagnostics log records
        // every `failed` status, so the move shows there before the
        // next attempt replaces it with `connecting`.
        self.set_status(ConnectionStatus::failed(format!(
            "found your phone at a new address ({}:{}) — reconnecting",
            found.host, found.port
        )));
        Some(HubTarget {
            host: found.host,
            port: found.port,
            // The found phone matched this hub id — the target keeps it,
            // so the next attempt pins against the same hub.
            hub_id,
        })
    }
}

/// The re-discovery match: the same hub id at a different address.
/// Matching on the id (stable, carried in the mDNS TXT record) rather
/// than the instance name or IP is what makes the switch safe when
/// another hub is on the same network. An empty id never matches.
fn is_same_hub_at_new_address(
    phone: &DiscoveredPhone,
    hub_id: &str,
    target: &HubTarget,
) -> bool {
    !hub_id.is_empty()
        && phone.hub_id == hub_id
        && (phone.host != target.host || phone.port != target.port)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_errors_lead_with_reason_code() {
        assert!(auth_failed_message("unknown_device").starts_with("unknown_device:"));
        assert!(auth_failed_message("bad_signature").starts_with("bad_signature:"));
        assert!(auth_failed_message("revoked").starts_with("revoked:"));
        assert!(auth_failed_message("protocol").starts_with("protocol:"));
    }

    #[test]
    fn ws_url_brackets_ipv6() {
        assert_eq!(ws_url("192.168.1.5", 47831), "wss://192.168.1.5:47831/sync");
        assert_eq!(ws_url("phone.local", 47831), "wss://phone.local:47831/sync");
        assert_eq!(ws_url("::1", 47831), "wss://[::1]:47831/sync");
    }

    #[test]
    fn sync_types_cover_the_server_to_client_wire_types() {
        // Every server→client sync type in ARCHITECTURE.md must be
        // forwarded to the frontend; a missing one would be silently
        // ignored by the session loop.
        for t in [
            "sync_started",
            "sync_complete",
            "sync_error",
            "conversations",
            "messages_batch",
            "message_new",
            "message_updated",
            "conversation_updated",
            "conversation_deleted",
            "hub_status",
            // Slice 3: send acks + action acks.
            "message_sent",
            "message_failed",
            "action_result",
            // Phase 2: the schedule ack + the cancel ack.
            "message_scheduled",
            "schedule_cancelled",
            // Slice 4: attachment download + upload acks.
            "attachment_chunk",
            "attachment_error",
            "attachment_upload_ready",
            "attachment_upload_done",
            "attachment_upload_error",
            // Slice 5: contact snapshot + live deltas + error signal.
            "contacts",
            "contact_updated",
            "contact_deleted",
            "contacts_error",
            // Live audio calling: the phone's call frames.
            "incoming_call",
            "call_state",
            "dial_result",
        ] {
            assert!(SYNC_MESSAGE_TYPES.contains(&t), "{t} is not forwarded");
        }
        // The generic `error` type is NOT a sync type — it keeps its own
        // arm (logged, channel stays up).
        assert!(!SYNC_MESSAGE_TYPES.contains(&"error"));
    }

    #[test]
    fn rediscovery_matches_same_hub_at_new_address_only() {
        let target = HubTarget {
            host: "192.168.1.5".to_string(),
            port: 47831,
            hub_id: "hub-1".to_string(),
        };
        let moved = DiscoveredPhone {
            name: "Relay".to_string(),
            host: "192.168.1.9".to_string(),
            port: 47831,
            hub_id: "hub-1".to_string(),
        };
        assert!(is_same_hub_at_new_address(&moved, "hub-1", &target));
        // Same hub, same address: no move, no switch.
        let same = DiscoveredPhone {
            host: "192.168.1.5".to_string(),
            ..moved.clone()
        };
        assert!(!is_same_hub_at_new_address(&same, "hub-1", &target));
        // A different hub at a new address: never switch to it.
        let other = DiscoveredPhone {
            hub_id: "hub-2".to_string(),
            ..moved.clone()
        };
        assert!(!is_same_hub_at_new_address(&other, "hub-1", &target));
        // An unknown hub id never matches.
        assert!(!is_same_hub_at_new_address(&moved, "", &target));
    }

    #[test]
    fn status_serializes_like_frontend_expects() {
        let status = ConnectionStatus::connected("hub-1".into(), "SMS Relay".into());
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["state"], "connected");
        assert_eq!(json["hub_id"], "hub-1");
        assert_eq!(json["hub_name"], "SMS Relay");
        assert!(json.get("error").is_none());

        let status = ConnectionStatus::failed("unknown_device: nope".into());
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["state"], "failed");
        assert_eq!(json["error"], "unknown_device: nope");
        assert!(json.get("hub_id").is_none());
    }
}
