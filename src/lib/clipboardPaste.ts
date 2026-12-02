/**
 * Composer paste via Rust — the clipboard read the DOM paste
 * event cannot serve on Linux/Wayland.
 *
 * Round 53's paste handler reads `clipboardData.files`, but
 * WebKitGTK hands the page an empty file list for a clipboard
 * image (the same limitation `fileDrop.ts` documents for OS
 * drags), so Ctrl+V after a GNOME screenshot did nothing. In the
 * Tauri app the ThreadView handler therefore intercepts the
 * paste and asks the `read_clipboard_paste` Rust command instead
 * (arboard, already in the tree for the notification OTP copy):
 * an image comes back as PNG bytes (base64url, the
 * `read_dropped_file` shape) and stages through the identical
 * staged-attachment path as a picked/dropped file; with no
 * image, the clipboard text comes back and the handler inserts
 * it itself, so text paste keeps working. The image wins over
 * accompanying text (a copied web image's URL), matching the DOM
 * handler's rule.
 *
 * The invoke is answered by the test stub in
 * `tests/clipboardPaste.test.ts`; the Rust command is CI-only
 * (no cargo check on this VM).
 */
import { invoke } from "@tauri-apps/api/core";
import { base64urlDecode } from "./attachments";

/** One clipboard read: a staged-ready image file, or the text. */
export interface ClipboardPaste {
  /** The clipboard image as a PNG file, when there is one. */
  image: File | null;
  /** The clipboard text, when there is no image. */
  text: string | null;
}

/** The Rust command's payload (`src-tauri/src/clipboard.rs`). */
interface ClipboardPastePayload {
  imagePngBase64url: string | null;
  text: string | null;
}

/**
 * Read the clipboard through Rust. Rejects only when an image is
 * there but cannot be served (undecodable, over the cap) — the
 * error carries the words to show. An empty or text-only
 * clipboard resolves with the text (or both null).
 */
export async function readClipboardPaste(): Promise<ClipboardPaste> {
  const payload = await invoke<ClipboardPastePayload>("read_clipboard_paste");
  if (payload.imagePngBase64url !== null) {
    const bytes = base64urlDecode(payload.imagePngBase64url);
    return {
      // A clipboard image has no name — the same fallback
      // `splitPastedFiles` gives an unnamed DOM paste.
      image: new File([bytes as BlobPart], "pasted-image.png", {
        type: "image/png",
      }),
      text: null,
    };
  }
  return { image: null, text: payload.text };
}
