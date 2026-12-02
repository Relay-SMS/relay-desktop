// Composer paste — reading the clipboard from Rust.
//
// The DOM paste event cannot serve a clipboard image on Linux:
// WebKitGTK hands the page an empty `clipboardData.files` for one
// (the same limitation the drag-drop path documents in
// `src/lib/fileDrop.ts`), so Ctrl+V after a GNOME screenshot did
// nothing. The frontend therefore intercepts the paste in the
// Tauri app and asks here instead: arboard (already in the tree
// for the notification OTP copy, with the Wayland data-control
// backend) reads the image, it is re-encoded as PNG, and the
// bytes cross as base64url — the `read_dropped_file` shape — so
// the frontend stages a plain `File` through the existing
// staged-attachment path. The image wins over any text the
// clipboard also carries (a copied web image's URL), matching the
// DOM handler's rule; with no image, the clipboard text comes
// back instead so a text paste still lands (the frontend
// intercepted the native paste to ask, and inserts this itself).
//
// Linux only: arboard is a Linux-only dependency here, and the
// DOM paste event serves clipboard images on macOS/Windows. The
// command exists on every platform and returns empty there, so
// the frontend's text fallback still runs. Local only — the
// clipboard never leaves the machine, and nothing is logged.

use serde::Serialize;

/// One clipboard read for the composer paste: the image as PNG
/// bytes (base64url, like `read_dropped_file`), or the text when
/// there is no image. Both `None` is an empty/unreadable
/// clipboard (or a non-Linux build).
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardPaste {
    image_png_base64url: Option<String>,
    text: Option<String>,
}

/// The pasted-image cap, matching `read_dropped_file`'s 25 MB: a
/// screenshot re-encoded as PNG is far under it, and the staged
/// photo recompresses at send time regardless.
#[cfg(target_os = "linux")]
const MAX_PASTED_IMAGE_BYTES: usize = 25 * 1024 * 1024;

/// Read the clipboard for a composer paste. Errors only when an
/// image is there but cannot be served (undecodable, or over the
/// cap) — the frontend shows the words and pastes nothing, rather
/// than dropping the accompanying text into the draft. An empty
/// or text-only clipboard is a success with the text (or nothing).
#[tauri::command]
pub async fn read_clipboard_paste() -> Result<ClipboardPaste, String> {
    #[cfg(target_os = "linux")]
    {
        // arboard blocks on the compositor/X11 round-trip; keep it
        // off the async runtime's workers.
        tokio::task::spawn_blocking(read_clipboard_paste_linux)
            .await
            .map_err(|_| "couldn't read the clipboard".to_string())?
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(ClipboardPaste::default())
    }
}

/// The Linux read (see `read_clipboard_paste`). A fresh
/// `Clipboard` per paste: reading needs no long-lived instance
/// (that is for hosting copied contents, see `notifications.rs`),
/// and the OTP copy's instance stays untouched.
#[cfg(target_os = "linux")]
fn read_clipboard_paste_linux() -> Result<ClipboardPaste, String> {
    use base64::Engine as _;

    let mut clipboard = match arboard::Clipboard::new() {
        Ok(clipboard) => clipboard,
        // No clipboard reachable (no compositor, no X11): the
        // frontend falls back to the DOM event's text.
        Err(_) => return Ok(ClipboardPaste::default()),
    };
    match clipboard.get_image() {
        Ok(image) => {
            let png = encode_png(&image)?;
            if png.len() > MAX_PASTED_IMAGE_BYTES {
                return Err("that image is too big to send".to_string());
            }
            Ok(ClipboardPaste {
                image_png_base64url: Some(
                    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(png),
                ),
                text: None,
            })
        }
        Err(arboard::Error::ConversionFailure) => {
            Err("couldn't paste that image — try the attach menu instead".to_string())
        }
        // No image (text-only or empty), or the clipboard is
        // momentarily occupied: the text arm. `get_text` failing
        // too is just an empty paste.
        Err(_) => Ok(ClipboardPaste {
            image_png_base64url: None,
            text: clipboard.get_text().ok(),
        }),
    }
}

/// RGBA pixels → PNG bytes. The `image` crate is already in the
/// tree through arboard's own image support (same version, PNG
/// codec only) — see the Cargo.toml note.
#[cfg(target_os = "linux")]
fn encode_png(image: &arboard::ImageData<'_>) -> Result<Vec<u8>, String> {
    use image::ImageEncoder as _;

    let width = u32::try_from(image.width)
        .map_err(|_| "couldn't paste that image — try the attach menu instead".to_string())?;
    let height = u32::try_from(image.height)
        .map_err(|_| "couldn't paste that image — try the attach menu instead".to_string())?;
    if width == 0 || height == 0 || image.bytes.is_empty() {
        return Err("couldn't paste that image — try the attach menu instead".to_string());
    }
    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(
            image.bytes.as_ref(),
            width,
            height,
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|_| "couldn't paste that image — try the attach menu instead".to_string())?;
    Ok(png)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paste_payload_uses_camel_case_keys() {
        // The frontend reads `imagePngBase64url` / `text` — a
        // snake_case field would silently paste nothing.
        let value = serde_json::to_value(ClipboardPaste {
            image_png_base64url: Some("abc".to_string()),
            text: None,
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "imagePngBase64url": "abc", "text": null })
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn encode_png_writes_a_png_signature() {
        let image = arboard::ImageData {
            width: 1,
            height: 1,
            bytes: std::borrow::Cow::Borrowed(&[255, 0, 0, 255]),
        };
        let png = encode_png(&image).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    }
}
