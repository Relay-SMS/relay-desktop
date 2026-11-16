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
import { diag } from "./diag";
import type { Message, SyncAttachment } from "./types";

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
  onRequestAttachment: (attachmentId: string, messageId: string) => void;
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
      setSaveFailedId(attachment.id);
      return;
    }
    if (dest === null) return;
    try {
      await invoke("save_cached_file", { source: attachment.localPath, dest });
    } catch (e: unknown) {
      // TEMP-DIAG: the copy failed (message only, no paths).
      diag("error", `save copy failed: ${e instanceof Error ? e.message : "unknown"}`);
      setSaveFailedId(attachment.id);
    }
  }, []);

  const requestSave = useCallback(
    (attachment: SyncAttachment) => {
      if (attachment.localPath !== null) {
        void runSaveCopy(attachment);
        return;
      }
      setPendingSaveId(attachment.id);
      if (failedAttachments.has(attachment.id)) {
        onRetryAttachment(attachment.id);
      } else {
        onRequestAttachment(attachment.id, attachment.messageId);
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
        (a) => a.id === pendingSaveId,
      );
      if (!att) continue;
      if (failedAttachments.has(att.id)) {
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
