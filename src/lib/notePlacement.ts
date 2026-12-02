/**
 * Note category / Vault placement — desktop apply/display half.
 *
 * WIRE CONTRACT (SYNC_PROTOCOL.md, notes): every `SyncedNote`
 * payload (`notes` snapshot, `note_new`, `note_updated`,
 * `note_created`) carries:
 *
 *   - `in_vault`: boolean — the note lives in the Vault and is
 *     hidden from the main/archived lists and category tabs
 *     (desktop has no Vault view; the phone/tablet show it there).
 *   - `category`: the built-in category wire key (`personal`,
 *     `otp`, `promotional`, `transactions`, `other`) or null.
 *   - `custom_category_id`: the hub custom-category id as a
 *     decimal string, or null. At most one of the two is set;
 *     both null = the default Personal filing.
 *
 * Note-entry deletions made while this device was away reconcile
 * through the `note_message_ids` frame (the hub streams each
 * note's full entry-id set on every connect; see sync.ts), not
 * through the note payload.
 *
 * Persistence: relay.db has no placement columns (adding them is
 * a Rust migration), so placements persist in a localStorage
 * sidecar keyed by note id — the same fail-soft pattern as
 * `presenceLastSeen.ts`. The engine records a placement whenever
 * a note payload carries the fields, merges the sidecar over
 * cache-loaded notes, prunes it to the snapshot, and clears it
 * on a cache wipe. A payload WITHOUT the fields (older hub)
 * leaves the stored placement untouched.
 */
import { CATEGORY_ORDER } from "./categories";
import type { Note } from "./types";

/** One note's placement, as stored in the sidecar. */
export interface NotePlacement {
  categoryKeys: string[];
  inVault: boolean;
}

/** The localStorage key for the whole placement map. */
export const NOTE_PLACEMENT_KEY = "relay.notePlacement.v1";

function validCategoryKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  if (key.startsWith("builtin:")) {
    return (CATEGORY_ORDER as string[]).includes(key.slice("builtin:".length));
  }
  return key.startsWith("custom:") && key.length > "custom:".length;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item !== "" && !out.includes(item)) {
      out.push(item);
    }
  }
  return out;
}

/**
 * Parse the placement fields off one wire note payload. Returns
 * null when NONE of the fields is present (older hub — keep
 * whatever placement is stored). Malformed values degrade to
 * empty/false, never a throw; an unknown built-in key is dropped
 * (the note falls back to Personal rather than vanishing).
 */
export function parseNotePlacement(value: Record<string, unknown>): {
  categoryKeys: string[];
  inVault: boolean;
} | null {
  const hasPlacement =
    "in_vault" in value || "category" in value || "custom_category_id" in value;
  if (!hasPlacement) return null;
  const categoryKeys: string[] = [];
  const customId = value["custom_category_id"];
  const category = value["category"];
  if (typeof customId === "string" && customId !== "") {
    categoryKeys.push(`custom:${customId}`);
  } else if (
    typeof category === "string" &&
    (CATEGORY_ORDER as string[]).includes(category)
  ) {
    categoryKeys.push(`builtin:${category}`);
  }
  return {
    categoryKeys,
    inVault: value["in_vault"] === true,
  };
}

/** A note's effective category keys: its assignment, else Personal. */
export function noteCategoryKeys(note: Note): string[] {
  return note.categoryKeys !== undefined && note.categoryKeys.length > 0
    ? [...note.categoryKeys]
    : ["builtin:personal"];
}

/** Load the persisted placement map. Fail-soft: bad data = empty. */
export function loadNotePlacements(): Map<string, NotePlacement> {
  const out = new Map<string, NotePlacement>();
  let raw: string | null = null;
  try {
    if (typeof window === "undefined") return out;
    raw = window.localStorage.getItem(NOTE_PLACEMENT_KEY);
  } catch {
    return out;
  }
  if (raw === null) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return out;
  }
  for (const [id, value] of Object.entries(parsed)) {
    if (id === "" || value === null || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    out.set(id, {
      categoryKeys: stringList(entry["categoryKeys"]).filter(validCategoryKey),
      inVault: entry["inVault"] === true,
    });
  }
  return out;
}

/** Persist the whole placement map. Fail-soft. */
export function saveNotePlacements(
  placements: Map<string, NotePlacement>,
): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(
      NOTE_PLACEMENT_KEY,
      JSON.stringify(Object.fromEntries(placements)),
    );
  } catch {
    // Storage unavailable — placements just don't persist.
  }
}

/** Clear the persisted placements (cache wipe / new hub). */
export function clearNotePlacements(): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.removeItem(NOTE_PLACEMENT_KEY);
  } catch {
    // Storage unavailable — nothing to clear.
  }
}

/**
 * Record placements carried by wire notes into the sidecar.
 * Only notes whose payload carried the fields (categoryKeys /
 * inVault defined by the mapper) write; a field-less note keeps
 * its stored placement. Returns true when anything changed.
 */
export function recordNotePlacements(notes: readonly Note[]): boolean {
  const placements = loadNotePlacements();
  let changed = false;
  for (const note of notes) {
    if (note.categoryKeys === undefined && note.inVault === undefined) {
      continue;
    }
    const next: NotePlacement = {
      categoryKeys: note.categoryKeys ?? [],
      inVault: note.inVault === true,
    };
    const prev = placements.get(note.id);
    if (
      prev === undefined ||
      prev.inVault !== next.inVault ||
      prev.categoryKeys.join("\n") !== next.categoryKeys.join("\n")
    ) {
      placements.set(note.id, next);
      changed = true;
    }
  }
  if (changed) saveNotePlacements(placements);
  return changed;
}

/** Drop sidecar entries for notes no longer in `keepIds`. */
export function pruneNotePlacements(keepIds: ReadonlySet<string>): void {
  const placements = loadNotePlacements();
  let changed = false;
  for (const id of [...placements.keys()]) {
    if (!keepIds.has(id)) {
      placements.delete(id);
      changed = true;
    }
  }
  if (changed) saveNotePlacements(placements);
}

/** Drop one note's sidecar entry (the note was deleted). */
export function forgetNotePlacement(noteId: string): void {
  const placements = loadNotePlacements();
  if (placements.delete(noteId)) saveNotePlacements(placements);
}

/**
 * Merge stored placements over cache-loaded notes (the cache has
 * no placement columns). A note that already carries placement
 * fields from the wire keeps them — the wire is fresher than
 * the sidecar it just wrote.
 */
export function applyNotePlacements(
  notes: readonly Note[],
  placements: Map<string, NotePlacement> = loadNotePlacements(),
): Note[] {
  return notes.map((note) => {
    if (note.categoryKeys !== undefined || note.inVault !== undefined) {
      return note;
    }
    const placement = placements.get(note.id);
    if (placement === undefined) return note;
    return {
      ...note,
      categoryKeys: [...placement.categoryKeys],
      inVault: placement.inVault,
    };
  });
}
