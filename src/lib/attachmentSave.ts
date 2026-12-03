/**
 * Save-as for a cached attachment (Fix 10, shared): the native save
 * dialog (original file name, starting in Downloads), then the Rust
 * `save_cached_file` command copies the cache file to the chosen
 * path. Cancel = the dialog returns null and nothing happens. A file
 * that isn't cached yet downloads first — the dialog opens when the
 * bytes land (the pending-save watcher below). One hook instance
 * serves the detail pane's tiles/rows AND the lightbox's Download
 * button, so two saves can never open two dialogs at once.
 *
 * Image grouping adds `requestSaveMany`: one folder pick, then
 * every image in the group copies into it (missing bytes download
 * first, waited on by the same watcher). Both entry points resolve
 * with what actually saved so the caller can toast honestly
 * ("Image saved" / "All 5 images saved").
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { downloadDir, join } from "@tauri-apps/api/path";
import { open, save } from "@tauri-apps/plugin-dialog";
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

/** The save-as file name for one attachment. */
export function saveFileNameFor(attachment: SyncAttachment): string {
  if (attachment.fileName) return attachment.fileName;
  const ext =
    attachment.mimeType === "image/png"
      ? ".png"
      : attachment.mimeType === "image/webp"
        ? ".webp"
        : attachment.mimeType.startsWith("image/")
          ? ".jpg"
          : "";
  return `relay-${attachment.id}${ext}`;
}

/**
 * De-duplicate save names inside one folder: the second
 * "IMG_1.jpg" becomes "IMG_1-2.jpg", the third "IMG_1-3.jpg".
 */
export function dedupeSaveNames(names: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    if (count === 1) return name;
    const dot = name.lastIndexOf(".");
    if (dot <= 0) return `${name}-${count}`;
    return `${name.slice(0, dot)}-${count}${name.slice(dot)}`;
  });
}

export interface AttachmentSave {
  /**
   * Save a copy: the dialog now when cached, else
   * download-then-dialog. Resolves true only when a copy landed
   * (cancel / failure resolve false).
   */
  requestSave: (attachment: SyncAttachment) => Promise<boolean>;
  /**
   * Save every attachment into one chosen folder (the grouped
   * images' save-all). Resolves how many copies landed; 0 on
   * cancel.
   */
  requestSaveMany: (attachments: SyncAttachment[]) => Promise<number>;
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
  // Promise resolvers for saves waiting on downloads, keyed like
  // the pending state. The watcher effect settles them.
  const pendingSingleRef = useRef<Map<string, (saved: boolean) => void>>(
    new Map(),
  );
  const pendingManyRef = useRef<{
    keys: Set<string>;
    resolve: (attachments: SyncAttachment[]) => void;
    timer: number;
  } | null>(null);

  // The copy itself, for a file that IS cached. Note attachments
  // save DECRYPTED — the user explicitly exported it, so the copy
  // is plaintext (the same rule as the phone). The Rust command
  // decrypts in place; the cached envelope stays encrypted.
  const copyTo = useCallback(
    async (attachment: SyncAttachment, dest: string): Promise<boolean> => {
      if (attachment.localPath === null) return false;
      try {
        await invoke("save_cached_file", {
          source: attachment.localPath,
          dest,
          decrypt: attachment.isNote,
        });
        return true;
      } catch (e: unknown) {
        // TEMP-DIAG: the copy failed (message only, no paths).
        diag("error", `save copy failed: ${e instanceof Error ? e.message : "unknown"}`);
        setSaveFailedId(saveKeyFor(attachment));
        return false;
      }
    },
    [],
  );

  // The dialog + copy for a file that IS cached: native save dialog
  // (original file name, starting in Downloads), then the copy.
  // Cancel = the dialog returns null and nothing happens.
  const runSaveCopy = useCallback(
    async (attachment: SyncAttachment): Promise<boolean> => {
      if (attachment.localPath === null) return false;
      setSaveFailedId(null);
      const fileName = saveFileNameFor(attachment);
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
        return false;
      }
      if (dest === null) return false;
      return copyTo(attachment, dest);
    },
    [copyTo],
  );

  const requestDownload = useCallback(
    (attachment: SyncAttachment) => {
      const key = saveKeyFor(attachment);
      if (failedAttachments.has(key)) {
        onRetryAttachment(attachment.id);
      } else {
        onRequestAttachment(attachment.id, attachment.messageId, attachment.isNote);
      }
    },
    [failedAttachments, onRequestAttachment, onRetryAttachment],
  );

  const requestSave = useCallback(
    (attachment: SyncAttachment): Promise<boolean> => {
      if (attachment.localPath !== null) return runSaveCopy(attachment);
      const key = saveKeyFor(attachment);
      setPendingSaveId(key);
      requestDownload(attachment);
      return new Promise<boolean>((resolve) => {
        pendingSingleRef.current.set(key, resolve);
      });
    },
    [requestDownload, runSaveCopy],
  );

  const requestSaveMany = useCallback(
    async (attachments: SyncAttachment[]): Promise<number> => {
      if (attachments.length === 0) return 0;
      let folder: string | string[] | null;
      try {
        folder = await open({
          directory: true,
          multiple: false,
          title: "Save images",
        });
      } catch (e: unknown) {
        diag("error", `save folder dialog failed: ${e instanceof Error ? e.message : "unknown"}`);
        return 0;
      }
      if (typeof folder !== "string") return 0;

      // Wait for any missing bytes (the watcher settles this), or
      // use the attachments as they stand when all are cached.
      let ready = attachments;
      if (attachments.some((a) => a.localPath === null)) {
        for (const attachment of attachments) {
          if (attachment.localPath === null) requestDownload(attachment);
        }
        ready = await new Promise<SyncAttachment[]>((resolve) => {
          const timer = window.setTimeout(() => {
            pendingManyRef.current = null;
            resolve(attachments);
          }, 120_000);
          pendingManyRef.current = {
            keys: new Set(attachments.map(saveKeyFor)),
            resolve,
            timer,
          };
        });
      }

      const cached = ready.filter((a) => a.localPath !== null);
      const names = dedupeSaveNames(cached.map(saveFileNameFor));
      let saved = 0;
      for (let i = 0; i < cached.length; i++) {
        let dest: string;
        try {
          dest = await join(folder, names[i]);
        } catch {
          dest = `${folder}/${names[i]}`;
        }
        if (await copyTo(cached[i], dest)) saved++;
      }
      return saved;
    },
    [copyTo, requestDownload],
  );

  // Saves waiting on downloads: the bytes landed — finish them.
  // (Or the download failed — the tile/row shows its retry state.)
  useEffect(() => {
    const byKey = new Map<string, SyncAttachment>();
    for (const message of messages) {
      for (const att of message.syncAttachments ?? []) {
        byKey.set(saveKeyFor(att), att);
      }
    }

    if (pendingSaveId !== null) {
      const att = byKey.get(pendingSaveId);
      const resolve = pendingSingleRef.current.get(pendingSaveId);
      if (!att) {
        // The attachment vanished (conversation switched) — drop it.
        setPendingSaveId(null);
        pendingSingleRef.current.delete(pendingSaveId);
        resolve?.(false);
      } else if (failedAttachments.has(pendingSaveId)) {
        setPendingSaveId(null);
        pendingSingleRef.current.delete(pendingSaveId);
        resolve?.(false);
      } else if (att.localPath !== null) {
        setPendingSaveId(null);
        pendingSingleRef.current.delete(pendingSaveId);
        void runSaveCopy(att).then((saved) => resolve?.(saved));
      }
    }

    const pendingMany = pendingManyRef.current;
    if (pendingMany !== null) {
      const found = [...pendingMany.keys]
        .map((key) => byKey.get(key))
        .filter((a): a is SyncAttachment => a !== undefined);
      const settled =
        found.length === 0 ||
        found.every(
          (a) =>
            a.localPath !== null || failedAttachments.has(saveKeyFor(a)),
        );
      if (settled) {
        pendingManyRef.current = null;
        window.clearTimeout(pendingMany.timer);
        pendingMany.resolve(found);
      }
    }
  }, [messages, pendingSaveId, failedAttachments, runSaveCopy]);

  return { requestSave, requestSaveMany, pendingSaveId, saveFailedId };
}
