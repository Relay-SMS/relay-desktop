/**
 * Save-as for a cached attachment (Fix 10, shared): the native save
 * dialog (original file name, starting in Downloads), then the Rust
 * `save_cached_file` command copies the cache file to the chosen
 * path. Cancel = the dialog returns null and nothing happens. A file
 * that isn't cached yet downloads first — the dialog opens when the
 * bytes land (the pending-save watcher below). One hook instance
 * serves the detail pane's tiles/rows AND the lightbox's Download
 * button, so two saves can never open two dialogs at once.
 */
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { downloadDir, join } from "@tauri-apps/api/path";
import { save } from "@tauri-apps/plugin-dialog";
import { noteAttachmentId } from "./attachments";
import { diag } from "./diag";
import type { Message, SyncAttachment } from "./types";

/**
 * Round 36: the key the save hook tracks an attachment by. Note
 * attachments are namespaced (`note:<id>`) — the MMS and note id
 * spaces collide, and a raw id would cross-show a save spinner (or
 * a save failure) on the wrong attachment. The request/retry
 * callbacks still take the RAW id (App namespaces internally).
 */
function saveKeyFor(attachment: SyncAttachment): string {
  return attachment.isNote
    ? noteAttachmentId(attachment.id)
    : attachment.id;
}

export interface AttachmentSave {
  /** Save a copy: the dialog now when cached, else download-then-dialog. */
  requestSave: (attachment: SyncAttachment) => void;
  /** The attachment id waiting on its download before the dialog opens. */
  pendingSaveId: string | null;
  /** The attachment id whose save failed (dialog or copy). */
  saveFailedId: string | null;
}

export function useAttachmentSave({
  messages,
  failedAttachments,
  onRequestAttachment,
  onRetryAttachment,
}: {
  /** The open conversation's messages (the watcher finds the attachment here). */
  messages: Message[];
  failedAttachments: Set<string>;
  onRequestAttachment: (
    attachmentId: string,
    messageId: string,
    isNote?: boolean,
  ) => void;
  onRetryAttachment: (attachmentId: string) => void;
}): AttachmentSave {
  const [pendingSaveId, setPendingSaveId] = useState<string | null>(null);
  const [saveFailedId, setSaveFailedId] = useState<string | null>(null);

  // The dialog + copy for a file that IS cached: native save dialog
  // (original file name, starting in Downloads), then the Rust
  // command copies the cache file to the chosen path. Cancel = the
  // dialog returns null and nothing happens.
  const runSaveCopy = useCallback(async (attachment: SyncAttachment) => {
    if (attachment.localPath === null) return;
    setSaveFailedId(null);
    const fileName = attachment.fileName ?? `relay-${attachment.id}`;
    let defaultPath = fileName;
    try {
      defaultPath = await join(await downloadDir(), fileName);
    } catch {
      // No Downloads dir known — the dialog picks its own start.
    }
    let dest: string | null;
    try {
      dest = await save({ defaultPath, title: "Save a copy" });
    } catch (e: unknown) {
      // TEMP-DIAG: the dialog itself failed (message only, no paths).
      diag("error", `save dialog failed: ${e instanceof Error ? e.message : "unknown"}`);
      setSaveFailedId(saveKeyFor(attachment));
      return;
    }
    if (dest === null) return;
    try {
      // Round 36: a note attachment saves DECRYPTED — the user
      // explicitly exported it, so the copy is plaintext (the same
      // rule as the phone). The Rust command decrypts in place;
      // the cached envelope stays encrypted.
      await invoke("save_cached_file", {
        source: attachment.localPath,
        dest,
        decrypt: attachment.isNote,
      });
    } catch (e: unknown) {
      // TEMP-DIAG: the copy failed (message only, no paths).
      diag("error", `save copy failed: ${e instanceof Error ? e.message : "unknown"}`);
      setSaveFailedId(saveKeyFor(attachment));
    }
  }, []);

  const requestSave = useCallback(
    (attachment: SyncAttachment) => {
      if (attachment.localPath !== null) {
        void runSaveCopy(attachment);
        return;
      }
      const key = saveKeyFor(attachment);
      setPendingSaveId(key);
      if (failedAttachments.has(key)) {
        onRetryAttachment(attachment.id);
      } else {
        onRequestAttachment(attachment.id, attachment.messageId, attachment.isNote);
      }
    },
    [failedAttachments, onRequestAttachment, onRetryAttachment, runSaveCopy],
  );

  // A save waiting on a download: the bytes landed — open the dialog.
  // (Or the download failed — the tile/row shows its retry state.)
  useEffect(() => {
    if (pendingSaveId === null) return;
    for (const message of messages) {
      const att = (message.syncAttachments ?? []).find(
        (a) => saveKeyFor(a) === pendingSaveId,
      );
      if (!att) continue;
      if (failedAttachments.has(saveKeyFor(att))) {
        setPendingSaveId(null);
        return;
      }
      if (att.localPath !== null) {
        setPendingSaveId(null);
        void runSaveCopy(att);
      }
      return;
    }
    // The attachment vanished (conversation switched) — drop it.
    setPendingSaveId(null);
  }, [messages, pendingSaveId, failedAttachments, runSaveCopy]);

  return { requestSave, pendingSaveId, saveFailedId };
}
