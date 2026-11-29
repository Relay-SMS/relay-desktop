/**
 * Composer paste (round 53): split clipboard files into the two
 * kinds the attach pipeline stages — images (the "photo" kind,
 * which goes through the compression ladder at send time) and
 * everything else (the "file" kind, refused above the MMS cap).
 *
 * A pasted screenshot has no file name, and the staged chip
 * renders the file's name — so unnamed files get one here
 * (`pasted-image.png`, numbered past the first). Named files keep
 * their names. The split itself is pure (covered by
 * `tests/composerPaste.test.ts`); the ThreadView paste handler
 * owns the clipboard read, the preventDefault, and the staging.
 *
 * Pure module — the `File` constructor is the only platform API,
 * and node 24 has it.
 */

export interface SplitPastedFiles {
  /** Image files, staged as photos. */
  images: File[];
  /** Non-image files, staged as files. */
  others: File[];
}

function named(file: File, fallback: string): File {
  return file.name !== ""
    ? file
    : new File([file], fallback, { type: file.type });
}

/**
 * Split pasted files into images and the rest, naming the
 * unnamed. An empty input splits into two empty lists (the
 * handler then lets the paste through natively — a text-only
 * clipboard pastes into the input as usual).
 */
export function splitPastedFiles(files: readonly File[]): SplitPastedFiles {
  const images: File[] = [];
  const others: File[] = [];
  for (const file of files) {
    if (file.type.startsWith("image/")) {
      images.push(
        named(
          file,
          `pasted-image${images.length === 0 ? "" : `-${images.length + 1}`}.png`,
        ),
      );
    } else {
      others.push(
        named(
          file,
          `pasted-file${others.length === 0 ? "" : `-${others.length + 1}`}`,
        ),
      );
    }
  }
  return { images, others };
}

/**
 * Round 57 — drag-and-drop into the composer: whether a drag
 * carries files (`DataTransfer.types` includes `"Files"`). The
 * ThreadView drag-over handler claims only file drags — a text
 * drag keeps its native behavior (dropping text into the input
 * still pastes it) — and the drop handler stages the files through
 * the same `splitPastedFiles` split the paste handler uses, so a
 * dropped file and a pasted file take the identical staged-
 * attachment path.
 *
 * Round 62, item 15 — this DOM gate is now the FALLBACK path
 * only (web preview, and any platform whose webview hands over
 * real `File`s). In the Tauri app it never matches: Tauri's
 * drag-drop handler is enabled by default, so Tauri claims every
 * drop and emits a `DragDropEvent` with paths instead — ThreadView
 * listens for that event and reads the paths back through
 * `read_dropped_file` (see `src/lib/fileDrop.ts`). The gate stays
 * as it is (it must NOT also claim `text/uri-list`: on Linux the
 * page gets only the URIs and no bytes, so claiming them would
 * swallow a drop the handler cannot serve).
 */
export function dragCarriesFiles(types: readonly string[]): boolean {
  return types.includes("Files");
}
