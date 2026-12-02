/**
 * File-type → icon mapping for the thread file rows (round 73, item 9):
 * the same mapping as mobile — audio gets the mic, PDF its own
 * document, Word/text the lined document, vCards the person-in-a-
 * circle, and PowerPoint / unknown / everything else the blank
 * document. The extension is the honest signal (the synced name is
 * the original file name); the MIME type is the fallback for
 * extension-less or misnamed files.
 */
export type FileIconKind = "audio" | "pdf" | "text" | "contact" | "document";

/** Audio extensions the phone may sync without an audio MIME type. */
const AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".m4a",
  ".wav",
  ".ogg",
  ".opus",
  ".aac",
  ".flac",
  ".amr",
]);

export function fileIconKind(
  fileName: string | null | undefined,
  mimeType: string,
): FileIconKind {
  const lowerName = (fileName ?? "").toLowerCase();
  const ext = lowerName.includes(".")
    ? lowerName.slice(lowerName.lastIndexOf("."))
    : "";
  switch (ext) {
    case ".pdf":
      return "pdf";
    case ".doc":
    case ".docx":
    case ".txt":
      return "text";
    case ".vcf":
      return "contact";
    default:
      if (AUDIO_EXTENSIONS.has(ext)) return "audio";
      break;
  }
  // MIME fallback (extension-less files, or a generic MIME type).
  const mime = mimeType.toLowerCase();
  if (mime === "application/pdf") return "pdf";
  if (
    mime === "text/plain" ||
    mime === "application/msword" ||
    mime ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "text";
  }
  if (
    mime === "text/vcard" ||
    mime === "text/x-vcard" ||
    mime === "application/vcard"
  ) {
    return "contact";
  }
  if (mime.startsWith("audio/")) return "audio";
  return "document";
}
