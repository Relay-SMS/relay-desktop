//! Last-known hubs: the addresses a hub phone was last reached at,
//! kept in `known_hubs.json` in the app data dir (next to the TOFU
//! fingerprint files — same directory pattern as `keys.rs`).
//!
//! Why it exists: mDNS cannot cross the phone's tunnel, so when the
//! phone is remote no scan can find it. The stored tunnel address is
//! what the "Known phones" UI and the auto-connect watch dial then.
//! The tunnel address is static per tunnel config, so a stored value
//! is never deleted — fresh information overwrites stale, and an
//! absent value (no tunnel right now) never clears the stored one.
//!
//! Updated on: an mDNS sighting of an already-known hub (TXT `tip` +
//! resolved LAN host — a sighting never records a new hub), a wire
//! report (`sync_started` / `hub_status` tunnel fields, via the
//! `note_hub_tunnel_ip` command), and every successful connect (which
//! address won). The file is tiny (one hub in practice); writes
//! rewrite the whole file.
//!
//! The store holds IP addresses and a hub id — not secrets, same
//! sensitivity as the message cache. No new encryption at rest. A
//! malformed file reads as an empty map, never a crash.
//!
//! Self-contained Relay code: the only thing shared with the hub phone
//! is the wire protocol spec (ARCHITECTURE.md).

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// The store file, in the app data dir.
const KNOWN_HUBS_FILE: &str = "known_hubs.json";

/// Which address a connect attempt dials. Serializes lowercase
/// ("tunnel" | "lan") — the same spelling the frontend's
/// `ConnectionStatus.via` and the store's `last_working` use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AddressKind {
    Tunnel,
    Lan,
}

impl AddressKind {
    /// Short label for logs and the all-candidates-failed error text.
    pub fn label(self) -> &'static str {
        match self {
            AddressKind::Tunnel => "tunnel",
            AddressKind::Lan => "LAN",
        }
    }
}

/// One hub the desktop has seen before, keyed by hub id in the store.
/// Every field except the id has a default, so a partial or older
/// entry still parses (a missing `last_seen` reads as 0 — "never").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnownHub {
    pub hub_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tunnel_ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_working: Option<AddressKind>,
    #[serde(default)]
    pub last_seen: u64,
}

impl KnownHub {
    /// A fresh entry: no addresses yet, seen now.
    pub fn new(hub_id: String, name: String) -> Self {
        Self {
            hub_id,
            name,
            tunnel_ip: None,
            lan_host: None,
            last_working: None,
            last_seen: now_unix_secs(),
        }
    }
}

/// Epoch seconds now (0 when the clock is unavailable — never a
/// crash, and a 0 `last_seen` just sorts last).
pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Load every known hub, keyed by hub id. A missing file is a fresh
/// install; a malformed file reads as empty — the store is a cache,
/// never worth failing a connect over.
pub fn load_known_hubs(data_dir: &Path) -> HashMap<String, KnownHub> {
    let text = match fs::read_to_string(data_dir.join(KNOWN_HUBS_FILE)) {
        Ok(text) => text,
        Err(_) => return HashMap::new(),
    };
    serde_json::from_str(&text).unwrap_or_default()
}

/// Write the whole store back (it is tiny — one hub in practice).
fn store_known_hubs(data_dir: &Path, hubs: &HashMap<String, KnownHub>) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("cannot create app data dir: {e}"))?;
    let text =
        serde_json::to_string_pretty(hubs).map_err(|e| format!("cannot encode known hubs: {e}"))?;
    fs::write(data_dir.join(KNOWN_HUBS_FILE), text)
        .map_err(|e| format!("cannot write known hubs: {e}"))?;
    Ok(())
}

/// Upsert one hub by id (fresh information overwrites stale).
/// Callers that merge (a sighting that must preserve the stored
/// tunnel address when the TXT record carries none) load first, edit
/// the entry, and upsert the merged value.
pub fn note_hub(data_dir: &Path, hub: KnownHub) -> Result<(), String> {
    let mut hubs = load_known_hubs(data_dir);
    hubs.insert(hub.hub_id.clone(), hub);
    store_known_hubs(data_dir, &hubs)
}

/// Merge an mDNS sighting into the store: the name, the resolved LAN
/// host, and — only when the TXT record carries one — the tunnel
/// address. An absent `tip` means the tunnel is down right now, not
/// that the stored address is wrong (the tunnel address is static
/// per config, and the tunnel may return), so it never clears the
/// stored value. `last_working` is untouched: a sighting says the
/// phone is there, not which address wins.
///
/// Only an already-known hub is updated: a sighting of an unknown hub
/// is a no-op (returns `None`) — a phone merely seen on the LAN is
/// not a known phone. Only a successful connect (`note_connected`) or
/// a wire report on a live session (`note_tunnel_ip`) records a hub
/// for the first time. Returns the merged entry, or `None` for an
/// unknown hub (so the caller can tell the difference in its logs).
pub fn note_sighting(
    data_dir: &Path,
    hub_id: &str,
    name: &str,
    lan_host: &str,
    tunnel_ip: Option<&str>,
) -> Result<Option<KnownHub>, String> {
    let mut hubs = load_known_hubs(data_dir);
    let Some(entry) = hubs.get_mut(hub_id) else {
        return Ok(None);
    };
    entry.name = name.to_string();
    entry.lan_host = Some(lan_host.to_string());
    if let Some(tip) = tunnel_ip {
        entry.tunnel_ip = Some(tip.to_string());
    }
    entry.last_seen = now_unix_secs();
    let merged = entry.clone();
    store_known_hubs(data_dir, &hubs)?;
    Ok(Some(merged))
}

/// Merge a wire report (the `sync_started` / `hub_status` tunnel
/// fields) into the store: the tunnel address, and only it. A null
/// report is a no-op — it means "no tunnel right now", never "forget
/// the stored address". Returns the merged entry, or `None` for a
/// no-op (so the caller can tell the difference in its logs).
pub fn note_tunnel_ip(
    data_dir: &Path,
    hub_id: &str,
    tunnel_ip: Option<&str>,
) -> Result<Option<KnownHub>, String> {
    let Some(tip) = tunnel_ip else {
        return Ok(None);
    };
    let mut hubs = load_known_hubs(data_dir);
    let entry = hubs
        .entry(hub_id.to_string())
        .or_insert_with(|| KnownHub::new(hub_id.to_string(), "Relay".to_string()));
    entry.tunnel_ip = Some(tip.to_string());
    entry.last_seen = now_unix_secs();
    let merged = entry.clone();
    store_known_hubs(data_dir, &hubs)?;
    Ok(Some(merged))
}

/// Record a successful connect: which address won, and the address
/// itself. The hub id and name come from `auth_ok` (authoritative —
/// a manual-address connect learns the hub only here).
pub fn note_connected(
    data_dir: &Path,
    hub_id: &str,
    hub_name: &str,
    kind: AddressKind,
    address: &str,
) -> Result<KnownHub, String> {
    let mut hubs = load_known_hubs(data_dir);
    let entry = hubs
        .entry(hub_id.to_string())
        .or_insert_with(|| KnownHub::new(hub_id.to_string(), hub_name.to_string()));
    entry.name = hub_name.to_string();
    match kind {
        AddressKind::Tunnel => entry.tunnel_ip = Some(address.to_string()),
        AddressKind::Lan => entry.lan_host = Some(address.to_string()),
    }
    entry.last_working = Some(kind);
    entry.last_seen = now_unix_secs();
    let merged = entry.clone();
    store_known_hubs(data_dir, &hubs)?;
    Ok(merged)
}

/// Forget a known hub: remove its entry from the store, so it
/// leaves the frontend's "Known phones" list. A phone reinstall
/// mints a new hub id (and certificate), so the old entry can never
/// connect again — it just sits in the list until removed. Returns
/// `true` when an entry was actually removed, `false` for an
/// unknown id (not an error — the list is already without it).
/// The store write is the whole effect here; the caller (the Tauri
/// command) also deletes the hub's pinned TLS fingerprint, so a
/// forgotten phone leaves nothing behind on this computer.
pub fn forget_known_hub(data_dir: &Path, hub_id: &str) -> Result<bool, String> {
    let mut hubs = load_known_hubs(data_dir);
    if hubs.remove(hub_id).is_none() {
        return Ok(false);
    }
    store_known_hubs(data_dir, &hubs)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "relay-known-hubs-{tag}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn round_trip() {
        let dir = test_dir("round-trip");
        let hub = KnownHub {
            hub_id: "hub-1".to_string(),
            name: "Pixel 8".to_string(),
            tunnel_ip: Some("10.6.0.2".to_string()),
            lan_host: Some("192.168.1.212".to_string()),
            last_working: Some(AddressKind::Tunnel),
            last_seen: 1794710000,
        };
        note_hub(&dir, hub.clone()).unwrap();
        let loaded = load_known_hubs(&dir);
        assert_eq!(loaded.get("hub-1"), Some(&hub));
        // The file is a map keyed by hub id, with lowercase kinds.
        let text = fs::read_to_string(dir.join(KNOWN_HUBS_FILE)).unwrap();
        assert!(text.contains("\"hub-1\""));
        assert!(text.contains("\"tunnel\""));
        assert!(text.contains("\"10.6.0.2\""));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn upsert_overwrites_only_that_hub() {
        let dir = test_dir("upsert");
        note_hub(
            &dir,
            KnownHub::new("hub-a".to_string(), "Phone A".to_string()),
        )
        .unwrap();
        let mut hub_b = KnownHub::new("hub-b".to_string(), "Phone B".to_string());
        hub_b.tunnel_ip = Some("10.6.0.3".to_string());
        note_hub(&dir, hub_b).unwrap();
        // Overwriting hub-a leaves hub-b untouched.
        let mut hub_a2 = KnownHub::new("hub-a".to_string(), "Phone A renamed".to_string());
        hub_a2.last_working = Some(AddressKind::Lan);
        note_hub(&dir, hub_a2).unwrap();
        let loaded = load_known_hubs(&dir);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded["hub-a"].name, "Phone A renamed");
        assert_eq!(loaded["hub-a"].last_working, Some(AddressKind::Lan));
        assert_eq!(loaded["hub-b"].tunnel_ip.as_deref(), Some("10.6.0.3"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_file_reads_as_empty() {
        let dir = test_dir("malformed");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(KNOWN_HUBS_FILE), "{not json").unwrap();
        assert!(load_known_hubs(&dir).is_empty());
        // And the store recovers: the next write replaces the garbage.
        note_hub(&dir, KnownHub::new("hub-1".to_string(), "Phone".to_string())).unwrap();
        assert_eq!(load_known_hubs(&dir).len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sighting_without_tip_keeps_the_stored_tunnel_ip() {
        let dir = test_dir("sighting");
        let mut hub = KnownHub::new("hub-1".to_string(), "Phone".to_string());
        hub.tunnel_ip = Some("10.6.0.2".to_string());
        note_hub(&dir, hub).unwrap();
        // A sighting with no TXT `tip` (tunnel down right now) updates
        // the LAN host but must not clear the stored tunnel address —
        // the tunnel may return with the same address.
        let merged = note_sighting(&dir, "hub-1", "Phone", "192.168.1.99", None)
            .unwrap()
            .expect("sighting of a known hub returns the merged entry");
        assert_eq!(merged.tunnel_ip.as_deref(), Some("10.6.0.2"));
        assert_eq!(merged.lan_host.as_deref(), Some("192.168.1.99"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sighting_of_an_unknown_hub_records_nothing() {
        let dir = test_dir("unknown-sighting");
        // A phone merely seen on the LAN — never linked, never
        // connected — must not land in the store: the "Known phones"
        // list is phones this computer has connected to, not phones
        // that happen to be nearby.
        assert_eq!(
            note_sighting(&dir, "hub-9", "Pixel 7", "192.168.1.192", None).unwrap(),
            None
        );
        assert!(load_known_hubs(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn null_tunnel_report_is_a_noop() {
        let dir = test_dir("null-report");
        let mut hub = KnownHub::new("hub-1".to_string(), "Phone".to_string());
        hub.tunnel_ip = Some("10.6.0.2".to_string());
        note_hub(&dir, hub).unwrap();
        assert_eq!(note_tunnel_ip(&dir, "hub-1", None).unwrap(), None);
        assert_eq!(
            load_known_hubs(&dir)["hub-1"].tunnel_ip.as_deref(),
            Some("10.6.0.2")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn connected_win_records_kind_and_address() {
        let dir = test_dir("connected");
        let merged =
            note_connected(&dir, "hub-1", "Pixel 8", AddressKind::Tunnel, "10.6.0.2").unwrap();
        assert_eq!(merged.tunnel_ip.as_deref(), Some("10.6.0.2"));
        assert_eq!(merged.last_working, Some(AddressKind::Tunnel));
        assert_eq!(merged.lan_host, None);
        // A later LAN win flips last_working and fills the LAN host
        // without clearing the tunnel address.
        let merged =
            note_connected(&dir, "hub-1", "Pixel 8", AddressKind::Lan, "192.168.1.212").unwrap();
        assert_eq!(merged.last_working, Some(AddressKind::Lan));
        assert_eq!(merged.tunnel_ip.as_deref(), Some("10.6.0.2"));
        assert_eq!(merged.lan_host.as_deref(), Some("192.168.1.212"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn forget_removes_only_that_hub() {
        let dir = test_dir("forget");
        note_hub(&dir, KnownHub::new("hub-a".to_string(), "Phone A".to_string())).unwrap();
        note_hub(&dir, KnownHub::new("hub-b".to_string(), "Phone B".to_string())).unwrap();
        assert!(forget_known_hub(&dir, "hub-a").unwrap());
        let loaded = load_known_hubs(&dir);
        assert_eq!(loaded.len(), 1);
        assert!(loaded.contains_key("hub-b"));
        assert!(!loaded.contains_key("hub-a"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn forget_of_an_unknown_hub_is_a_quiet_noop() {
        let dir = test_dir("forget-unknown");
        note_hub(&dir, KnownHub::new("hub-a".to_string(), "Phone A".to_string())).unwrap();
        assert!(!forget_known_hub(&dir, "hub-nope").unwrap());
        // The store is untouched — the one known hub survives.
        assert_eq!(load_known_hubs(&dir).len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
