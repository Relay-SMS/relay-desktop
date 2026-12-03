//! Signal sticker-pack CDN fetch with Signal's root CA pinned.
//!
//! WHY THIS EXISTS: `cdn.signal.org` does NOT use a publicly
//! trusted certificate. It serves a SELF-SIGNED certificate issued
//! by "Signal Messenger" itself, in no public trust store, so
//! standard TLS validation fails for this host even though the
//! pack is there. Signal's own apps work because they PIN this
//! certificate; the phone does the same (`SignalStickerCa.kt`).
//! This module is the desktop twin: a dedicated reqwest client
//! whose ONLY trust root is Signal's root CA
//! (`tls_built_in_root_certs(false)` + `add_root_certificate`), so
//! no public root is trusted for this fetch and this CA is
//! trusted for nothing else. Hostname verification stays on
//! (rustls checks the leaf's SAN against `cdn.signal.org`) —
//! pinning a known CA, NOT bypassing validation; there is no
//! trust-all path anywhere here.
//!
//! The pinned certificate is the ROOT CA (valid 2022-01-26 to
//! 2032-01-24), not the leaf, so Signal rotating its leaf does
//! not break downloads. SHA-256 fingerprint, verified against
//! the phone's copy before embedding and pinned by a unit test:
//! `DD:B0:F9:2B:B9:5C:8D:6F:D2:02:EA:6E:8C:C5:CC:D1:82:B5:44:F8:CD:69:6F:47:D5:80:65:9D:DC:9D:F6:5A`
//!
//! Scope is deliberately narrow: the command takes a pack id
//! (32 hex chars, validated here — never a URL from the
//! frontend) and an optional sticker id, and builds the one
//! `cdn.signal.org` URL itself. Redirects are refused, proxies
//! are not used (direct fetch, like the HTTP plugin's link
//! previews), the request is user-initiated (pasting a pack
//! link), and nothing is sent but the pack/sticker ids in the
//! path — no tracking, no telemetry.

use std::time::Duration;

/// Per-blob download cap, matching the frontend's
/// `MAX_PACK_DOWNLOAD_BYTES` (the frontend also caps the pack
/// total across blobs).
const MAX_BLOB_BYTES: usize = 64 * 1024 * 1024;

/// Signal Messenger's self-signed root CA (PEM, verified — see
/// the module docs above).
const SIGNAL_CA_PEM: &str = "-----BEGIN CERTIFICATE-----
MIIF2zCCA8OgAwIBAgIUAMHz4g60cIDBpPr1gyZ/JDaaPpcwDQYJKoZIhvcNAQEL
BQAwdTELMAkGA1UEBhMCVVMxEzARBgNVBAgTCkNhbGlmb3JuaWExFjAUBgNVBAcT
DU1vdW50YWluIFZpZXcxHjAcBgNVBAoTFVNpZ25hbCBNZXNzZW5nZXIsIExMQzEZ
MBcGA1UEAxMQU2lnbmFsIE1lc3NlbmdlcjAeFw0yMjAxMjYwMDQ1NTFaFw0zMjAx
MjQwMDQ1NTBaMHUxCzAJBgNVBAYTAlVTMRMwEQYDVQQIEwpDYWxpZm9ybmlhMRYw
FAYDVQQHEw1Nb3VudGFpbiBWaWV3MR4wHAYDVQQKExVTaWduYWwgTWVzc2VuZ2Vy
LCBMTEMxGTAXBgNVBAMTEFNpZ25hbCBNZXNzZW5nZXIwggIiMA0GCSqGSIb3DQEB
AQUAA4ICDwAwggIKAoICAQDEecifxMHHlDhxbERVdErOhGsLO08PUdNkATjZ1kT5
1uPf5JPiRbus9F4J/GgBQ4ANSAjIDZuFY0WOvG/i0qvxthpW70ocp8IjkiWTNiA8
1zQNQdCiWbGDU4B1sLi2o4JgJMweSkQFiyDynqWgHpw+KmvytCzRWnvrrptIfE4G
PxNOsAtXFbVH++8JO42IaKRVlbfpe/lUHbjiYmIpQroZPGPY4Oql8KM3o39ObPnT
o1WoM4moyOOZpU3lV1awftvWBx1sbTBL02sQWfHRxgNVF+Pj0fdDMMFdFJobArrL
VfK2Ua+dYN4pV5XIxzVarSRW73CXqQ+2qloPW/ynpa3gRtYeGWV4jl7eD0PmeHpK
OY78idP4H1jfAv0TAVeKpuB5ZFZ2szcySxrQa8d7FIf0kNJe9gIRjbQ+XrvnN+ZZ
vj6d+8uBJq8LfQaFhlVfI0/aIdggScapR7w8oLpvdflUWqcTLeXVNLVrg15cEDwd
lV8PVscT/KT0bfNzKI80qBq8LyRmauAqP0CDjayYGb2UAabnhefgmRY6aBE5mXxd
byAEzzCS3vDxjeTD8v8nbDq+SD6lJi0i7jgwEfNDhe9XK50baK15Udc8Cr/ZlhGM
jNmWqBd0jIpaZm1rzWA0k4VwXtDwpBXSz8oBFshiXs3FD6jHY2IhOR3ppbyd4qRU
pwIDAQABo2MwYTAOBgNVHQ8BAf8EBAMCAQYwDwYDVR0TAQH/BAUwAwEB/zAdBgNV
HQ4EFgQUtfNLxuXWS9DlgGuMUMNnW7yx83EwHwYDVR0jBBgwFoAUtfNLxuXWS9Dl
gGuMUMNnW7yx83EwDQYJKoZIhvcNAQELBQADggIBABUeiryS0qjykBN75aoHO9bV
PrrX+DSJIB9V2YzkFVyh/io65QJMG8naWVGOSpVRwUwhZVKh3JVp/miPgzTGAo7z
hrDIoXc+ih7orAMb19qol/2Ha8OZLa75LojJNRbZoCR5C+gM8C+spMLjFf9k3JVx
dajhtRUcR0zYhwsBS7qZ5Me0d6gRXD0ZiSbadMMxSw6KfKk3ePmPb9gX+MRTS63c
8mLzVYB/3fe/bkpq4RUwzUHvoZf+SUD7NzSQRQQMfvAHlxk11TVNxScYPtxXDyiy
3Cssl9gWrrWqQ/omuHipoH62J7h8KAYbr6oEIq+Czuenc3eCIBGBBfvCpuFOgckA
XXE4MlBasEU0MO66GrTCgMt9bAmSw3TrRP12+ZUFxYNtqWluRU8JWQ4FCCPcz9pg
MRBOgn4lTxDZG+I47OKNuSRjFEP94cdgxd3H/5BK7WHUz1tAGQ4BgepSXgmjzifF
T5FVTDTl3ZnWUVBXiHYtbOBgLiSIkbqGMCLtrBtFIeQ7RRTb3L+IE9R0UB0cJB3A
Xbf1lVkOcmrdu2h8A32aCwtr5S1fBF1unlG7imPmqJfpOMWa8yIF/KWVm29JAPq8
Lrsybb0z5gg8w7ZblEuB9zOW9M3l60DXuJO6l7g+deV6P96rv2unHS8UlvWiVWDy
9qfgAJizyy3kqM4lOwBH
-----END CERTIFICATE-----";

/// Build the CDN URL for one pack blob: the manifest when
/// `sticker_id` is `None`, one sticker otherwise. The pack id
/// is validated as exactly 32 hex chars (the shape
/// `classifyPackLink` already enforced frontend-side) so no
/// frontend string can steer this fetch off the one host/path.
fn sticker_cdn_url(pack_id: &str, sticker_id: Option<u32>) -> Result<String, String> {
    if pack_id.len() != 32 || !pack_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid sticker pack id".to_string());
    }
    let pack_id = pack_id.to_ascii_lowercase();
    Ok(match sticker_id {
        None => format!("https://cdn.signal.org/stickers/{pack_id}/manifest.proto"),
        Some(id) => format!("https://cdn.signal.org/stickers/{pack_id}/full/{id}"),
    })
}

/// The pinned client: Signal's root CA as the ONLY trust root,
/// hostname verification on, no redirects, no proxy, 30 s cap
/// (the timeout the frontend fetch used before).
fn pinned_client() -> Result<reqwest::Client, String> {
    let ca = reqwest::Certificate::from_pem(SIGNAL_CA_PEM.as_bytes())
        .map_err(|e| format!("pinned Signal CA did not parse: {e}"))?;
    reqwest::Client::builder()
        .tls_built_in_root_certs(false)
        .add_root_certificate(ca)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(30))
        .user_agent("Relay/1.0 (Desktop)")
        .build()
        .map_err(|e| format!("could not build the sticker download client: {e}"))
}

/// Fetch one encrypted pack blob (manifest or sticker) from
/// Signal's CDN over the pinned client; returns base64url, the
/// shape `read_picked_photo` already hands the frontend. The
/// frontend decrypts — the pack key never reaches Rust.
#[tauri::command]
pub async fn fetch_signal_sticker_blob(
    pack_id: String,
    sticker_id: Option<u32>,
) -> Result<String, String> {
    use base64::Engine as _;
    let url = sticker_cdn_url(&pack_id, sticker_id)?;
    let mut response = pinned_client()?
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("sticker download failed: {e}"))?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!(
            "sticker download failed: HTTP {}",
            response.status().as_u16()
        ));
    }
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("sticker download failed: {e}"))?
    {
        if bytes.len() + chunk.len() > MAX_BLOB_BYTES {
            return Err("sticker download is too big".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_only_cdn_urls() {
        let id = "0123456789abcdef0123456789ABCDEF";
        assert_eq!(
            sticker_cdn_url(id, None).unwrap(),
            "https://cdn.signal.org/stickers/0123456789abcdef0123456789abcdef/manifest.proto"
        );
        assert_eq!(
            sticker_cdn_url(id, Some(7)).unwrap(),
            "https://cdn.signal.org/stickers/0123456789abcdef0123456789abcdef/full/7"
        );
        for bad in ["", "xyz", "../etc", "0123456789abcdef0123456789abcdeg"] {
            assert!(sticker_cdn_url(bad, None).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn pinned_ca_matches_the_verified_fingerprint() {
        use base64::Engine as _;
        use sha2::Digest as _;
        // The PEM must parse as a reqwest root certificate...
        reqwest::Certificate::from_pem(SIGNAL_CA_PEM.as_bytes()).unwrap();
        // ...and be exactly the verified Signal root CA: SHA-256
        // over the DER bytes equals the fingerprint in the
        // module docs (the same pin the phone carries).
        let der_b64: String = SIGNAL_CA_PEM
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect();
        let der = base64::engine::general_purpose::STANDARD
            .decode(der_b64)
            .unwrap();
        let fingerprint: Vec<String> = sha2::Sha256::digest(&der)
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect();
        assert_eq!(
            fingerprint.join(":"),
            "DD:B0:F9:2B:B9:5C:8D:6F:D2:02:EA:6E:8C:C5:CC:D1:82:B5:44:F8:CD:69:6F:47:D5:80:65:9D:DC:9D:F6:5A"
        );
    }
}
