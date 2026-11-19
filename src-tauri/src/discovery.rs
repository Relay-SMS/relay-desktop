//! LAN discovery: one-shot mDNS browse for hub phones.
//!
//! The hub advertises `_relay._tcp.` (instance "SMS Relay", port 47831)
//! with TXT `v=1` and `hub=<hub-id>`, plus `tip=<tunnel-ipv4>` while
//! its tunnel is up. This module browses for a bounded
//! time and returns the phones it resolved. The QR flow carries no
//! address — discovery is how the desktop finds the phone.
//!
//! Self-contained Relay code: the only thing shared with the hub phone is
//! the wire protocol spec (ARCHITECTURE.md).

use std::collections::HashMap;
use std::time::{Duration, Instant};

use mdns_sd::{ResolvedService, ServiceDaemon, ServiceEvent};
use serde::Serialize;

/// One hub phone found on the LAN.
#[derive(Debug, Clone, Serialize)]
pub struct DiscoveredPhone {
    /// mDNS instance name ("SMS Relay").
    pub name: String,
    /// IPv4 address when one resolved, else the mDNS hostname.
    pub host: String,
    pub port: u16,
    /// Hub id from the TXT record ("" when the record carries none).
    pub hub_id: String,
    /// The phone's tunnel IPv4 address from the TXT `tip` record, when
    /// its tunnel is up — the address to dial when the LAN path is
    /// broken by the tunnel (see ARCHITECTURE.md "VPN / tunnel").
    /// Absent means no tunnel path right now, never an empty string.
    /// Serialized only when present, so an older frontend never sees
    /// a null it does not expect.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tunnel_ip: Option<String>,
}

/// Service type as mdns-sd wants it (fully qualified).
const SERVICE_TYPE: &str = "_relay._tcp.local.";
/// Suffix stripped from the full name to recover the instance name.
const SERVICE_SUFFIX: &str = "._relay._tcp.local.";

/// Browse for hub phones for up to `timeout`.
///
/// The mDNS browse is blocking, so it runs on a blocking thread and never
/// stalls the async runtime. Returns the distinct phones resolved in the
/// window (an empty list when nothing answered — not an error).
pub async fn scan_for_phones(timeout: Duration) -> Result<Vec<DiscoveredPhone>, String> {
    tokio::task::spawn_blocking(move || scan_blocking(timeout))
        .await
        .map_err(|e| format!("mDNS scan failed: {e}"))?
}

fn scan_blocking(timeout: Duration) -> Result<Vec<DiscoveredPhone>, String> {
    let mdns = ServiceDaemon::new().map_err(|e| format!("mDNS unavailable: {e}"))?;
    let receiver = mdns
        .browse(SERVICE_TYPE)
        .map_err(|e| format!("mDNS browse failed: {e}"))?;

    let deadline = Instant::now() + timeout;
    let mut found: HashMap<String, DiscoveredPhone> = HashMap::new();
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match receiver.recv_timeout(remaining) {
            Ok(ServiceEvent::ServiceResolved(info)) => {
                let phone = phone_from_resolved(&info);
                found.insert(info.get_fullname().to_string(), phone);
            }
            Ok(_) => {}
            // Timeout (scan window over) or daemon gone: stop browsing.
            Err(_) => break,
        }
    }

    let _ = mdns.stop_browse(SERVICE_TYPE);
    let _ = mdns.shutdown();
    Ok(found.into_values().collect())
}

fn phone_from_resolved(info: &ResolvedService) -> DiscoveredPhone {
    let name = info
        .get_fullname()
        .strip_suffix(SERVICE_SUFFIX)
        .unwrap_or_else(|| info.get_fullname())
        .to_string();
    // Prefer a routable IPv4 address (link-local 169.254/16 last); fall
    // back to the mDNS hostname when no address resolved.
    let host = info
        .get_addresses_v4()
        .into_iter()
        .min_by_key(|addr| u8::from(addr.octets()[0] == 169 && addr.octets()[1] == 254))
        .map(|addr| addr.to_string())
        .unwrap_or_else(|| info.get_hostname().trim_end_matches('.').to_string());
    DiscoveredPhone {
        name,
        host,
        port: info.get_port(),
        hub_id: info.get_property_val_str("hub").unwrap_or("").to_string(),
        tunnel_ip: info
            .get_property_val_str("tip")
            .map(str::to_string)
            .filter(|tip| !tip.is_empty()),
    }
}
