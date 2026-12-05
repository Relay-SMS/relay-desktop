import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { mimeForAvatarBytes, readCachedFile } from "../lib/attachments";
import { diag } from "../lib/diag";
import { initialsFor } from "../lib/notificationAvatar";
import { PersonSolidIcon, NoteIcon } from "./icons";

// Re-exported: `initialsFor` lives in `lib/notificationAvatar.ts`
// now (the notification renderer shares it); this keeps the old
// import path working.
export { initialsFor };

interface AvatarProps {
  title: string;
  size?: number;
  /**
   * Display URL for the contact photo (an `asset://` URL from
   * `convertFileSrc`), when one is cached. Null — or a load error —
   * falls back to initials.
   */
  photoSrc?: string | null;
  /**
   * Relative cache path the photo came from (the Blob-URL fallback):
   * when the asset URL doesn't serve, the bytes are read back through
   * this path instead. Same two-path display as synced media.
   */
  photoPath?: string | null;
  /**
   * Photo version (`photo_updated_at`): changes when the contact's photo
   * changes. A re-download lands at the SAME path — and the same display
   * URL — so a version change is the only signal that the bytes behind
   * `photoSrc` are new. Without it, the <img> keeps showing the old
   * cached photo after a contact changes their picture.
   */
  photoVersion?: number | null;
  /**
   * Glyph to show instead of initials when there is no photo — the
   * group thread header, like the phone's group icon (RelayAvatar
   * renders the group glyph for a group with no custom photo).
   * Ignored while a photo is showing.
   */
  glyph?: ReactNode;
  /**
   * Unknown number (not in contacts): with no photo and no explicit
   * glyph, the avatar shows the solid person glyph on the neutral
   * grey instead of digit initials — like the phone (RelayAvatar
   * renders Kristin's person.svg on `unknownGrey` for an unknown
   * contact). A photo or an explicit glyph still wins.
   */
  unknown?: boolean;
  /**
   * Note (round 36): the note glyph on the fixed pale green, like the
   * phone's note avatar — no photo, no initials, no unknown glyph.
   * Wins over `unknown` (a note is never a number).
   */
  note?: boolean;
}

export function Avatar({
  title,
  size = 48,
  photoSrc = null,
  photoPath = null,
  photoVersion = null,
  glyph = null,
  unknown = false,
  note = false,
}: AvatarProps) {
  const [src, setSrc] = useState<string | null>(photoSrc);
  const [failed, setFailed] = useState(false);
  const blobUrlRef = useRef<string | null>(null);
  const fallbackTriedRef = useRef(false);
  const loadedRef = useRef(false);
  const prevVersionRef = useRef<number | null>(null);
  const seenVersionRef = useRef(false);

  // A new photo (or a cleared one) resets the fallback state.
  useEffect(() => {
    fallbackTriedRef.current = false;
    loadedRef.current = false;
    setFailed(false);
    setSrc(photoSrc);
  }, [photoSrc]);

  // Revoke the Blob-URL fallback when it is replaced or unmounted.
  useEffect(() => {
    const current = blobUrlRef.current;
    return () => {
      if (current) URL.revokeObjectURL(current);
    };
  }, [src]);

  // Read the cached file's CURRENT bytes and render a Blob URL. Used
  // both when the asset URL doesn't serve (the fallback below) and
  // when the photo version changes (the re-download lands at the same
  // path, so a fresh Blob URL is the only way to guarantee the new
  // photo displays — the asset URL string is unchanged).
  const loadBlob = useCallback(async (): Promise<boolean> => {
    if (photoPath === null) return false;
    try {
      const bytes = await readCachedFile(photoPath);
      const blob = new Blob([bytes as BlobPart], {
        type: mimeForAvatarBytes(bytes),
      });
      const url = URL.createObjectURL(blob);
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = url;
      setSrc(url);
      return true;
    } catch {
      return false;
    }
  }, [photoPath]);

  // A photo change re-downloads to the SAME path (and display URL), so
  // the photoSrc effect above can't see it — the <img> would keep
  // showing the old cached photo. When the version changes after this
  // avatar has shown a photo before, rebuild from freshly-read bytes
  // instead. First mount uses the normal asset path.
  useEffect(() => {
    const prev = prevVersionRef.current;
    const seen = seenVersionRef.current;
    prevVersionRef.current = photoVersion;
    if (photoVersion !== null) seenVersionRef.current = true;
    // Data-URL sources (pushed Relay avatars) have no file path:
    // their src already changes with the bytes, and loadBlob
    // would fail and mark a good avatar as failed.
    if (photoPath === null) return;
    if (!seen || photoVersion === null || prev === photoVersion) return;
    fallbackTriedRef.current = true;
    void loadBlob().then((ok) => {
      if (!ok) setFailed(true);
    });
  }, [photoVersion, loadBlob]);

  // An asset URL can HANG (neither load nor error — the Photos
  // tiles proved it in this webview): the avatar would sit blank
  // forever with no error to fall back on. After 5s with no load
  // event, take the Blob-URL fallback anyway (the same path as
  // onError). The effect re-runs on the new src, so a hung Blob
  // URL gets 5s more and then degrades to initials — a photo that
  // never loads shows initials, never a blank circle.
  // TEMP-DIAG: the line carries no title (a name) — it only says
  // a stall happened.
  useEffect(() => {
    if (src === null || failed) return;
    const timer = window.setTimeout(() => {
      if (loadedRef.current) return;
      if (!fallbackTriedRef.current && photoPath !== null) {
        diag("info", "avatar stall — blob fallback");
        fallbackTriedRef.current = true;
        void loadBlob().then((ok) => {
          if (!ok) setFailed(true);
        });
      } else {
        setFailed(true);
      }
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [src, failed, photoPath, loadBlob]);

  // The asset URL didn't serve (whether the asset protocol serves
  // app-data files is a device check): read the bytes back and render
  // a Blob URL instead. When that fails too, the initials show — a
  // failed avatar degrades silently, with no retry UI.
  const handleError = async () => {
    if (fallbackTriedRef.current || photoPath === null) {
      setFailed(true);
      return;
    }
    fallbackTriedRef.current = true;
    if (!(await loadBlob())) setFailed(true);
  };

  // The unknown-number glyph shows only when nothing else does: a
  // photo (or a photo that failed over to the Blob fallback) and an
  // explicit glyph both win over it, like the phone's priority.
  // A note never takes it — the note glyph wins instead.
  const showPerson =
    !note && unknown && glyph == null && (src === null || failed);

  return (
    <div
      className={
        note
          ? "avatar avatar-note"
          : showPerson
            ? "avatar avatar-unknown"
            : "avatar"
      }
      style={{ width: size, height: size, fontSize: Math.round(size * 0.36) }}
      aria-hidden="true"
    >
      {note ? (
        <NoteIcon size={Math.round(size * 0.55)} />
      ) : src !== null && !failed ? (
        <img
          src={src}
          alt=""
          draggable={false}
          onLoad={() => {
            loadedRef.current = true;
          }}
          onError={() => void handleError()}
        />
      ) : (
        (glyph ?? (showPerson ? (
          <PersonSolidIcon size={Math.round(size * 0.55)} />
        ) : (
          initialsFor(title)
        )))
      )}
    </div>
  );
}
