/**
 * Contact matching + the in-memory contact directory (Slice 5).
 *
 * `normalizePhone` is an exact port of the phone's normalization
 * (`core/ext/StringExt.kt` `normalizePhone()` plus the
 * `PhoneAddress.of` fallback): both sides normalizing the same way is
 * what makes the join sound. The NANP suffix fallback (§2.3 of the
 * Slice 5 design) covers the one case normalization alone misses —
 * the same number with and without the +1.
 *
 * `ContactDirectory` is the live view over the `contact_phones` table
 * (`src/lib/db.ts`): the engine loads it from SQLite at init so cached
 * names render on an offline launch, and every render-time lookup
 * reads the Map, never the SQL bridge. SQLite is the durable cache;
 * the Map is the live view.
 *
 * Pure functions + a plain class — no Tauri imports — so the matching
 * is covered by a node:test suite (`tests/contacts.test.ts`).
 */
import type { ContactEntry } from "./types";

/** One directory row: the wire/DB shape, with the number as the key. */
export interface ContactRow extends ContactEntry {
  number: string;
}

/** A cached avatar file made stale by a contact change. */
export interface StaleAvatar {
  /** The stored (normalized) number the file belonged to. */
  number: string;
  /** The relative cache path to delete. */
  path: string;
}

/** Unicode decimal digits — Kotlin's `Char.isDigit()` is category Nd, not ASCII-only. */
const UNICODE_DIGIT = /^\p{Nd}$/u;

/**
 * Normalize a phone number, exactly like the phone:
 * keep a leading `+` (only at index 0 of the trimmed string), digits,
 * and `*#`; strip everything else (spaces, dashes, parentheses, dots).
 * When normalization collapses to empty (alphanumeric senders —
 * "Free", "INFO"), fall back to the trimmed raw form so there is still
 * something to match on. The phone's `PhoneAddress.of` does the same.
 */
export function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  let out = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (UNICODE_DIGIT.test(ch)) out += ch;
    else if (ch === "+" && i === 0) out += ch;
    else if (ch === "*" || ch === "#") out += ch;
  }
  return out === "" ? trimmed : out;
}

const ASCII_DIGITS = /^[0-9]+$/;

/**
 * The 10-digit suffix of a NANP-shaped number — `5551234567` for
 * `+15551234567`, `15551234567`, and `5551234567` alike. Only for
 * NANP-shaped numbers (exactly 10 digits, or 11 digits starting with
 * `1`): within NANP the 10 digits ARE the whole number, so the
 * fallback cannot confuse two different people. International
 * numbers, short codes, and alphanumeric senders return null (exact
 * match only). The input must already be normalized.
 */
export function nanpSuffix(normalized: string): string | null {
  const digits = normalized.startsWith("+")
    ? normalized.slice(1)
    : normalized;
  if (!ASCII_DIGITS.test(digits)) return null;
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith("1")) {
    return digits.slice(1);
  }
  return null;
}

/**
 * True when two addresses are the same number: exact match after
 * normalization, or the same 10-digit NANP suffix (the same fallback
 * `ContactDirectory.lookup` uses — `+15551234567` and `5551234567`
 * are the same person). Used where two sides name a number in
 * different forms (the phone echoes the normalized number in a
 * reply; the conversation carries the raw address).
 */
export function samePhoneNumber(a: string, b: string): boolean {
  const na = normalizePhone(a);
  const nb = normalizePhone(b);
  if (na === nb) return true;
  const sa = nanpSuffix(na);
  const sb = nanpSuffix(nb);
  return sa !== null && sa === sb;
}

/**
 * The in-memory contact directory: normalized number → entry, plus a
 * 10-digit-suffix index for the NANP fallback. The suffix index is
 * rebuilt on every mutation (contacts number in the hundreds — the
 * rebuild is trivial — and rebuilding keeps the two maps from ever
 * disagreeing).
 *
 * Avatar-path discipline: a stored `avatarLocalPath` is current by
 * construction — every mutation that changes a contact's photo
 * (a newer `photo_updated_at`, `has_photo` flipping false, a deleted
 * or pruned number) returns the stale path so the caller can delete
 * the file and clear the stored path. The version comparison lives
 * here, in `upsertRows`; the file deletion + DB clear live in the
 * engine.
 */
export class ContactDirectory {
  private readonly entries = new Map<string, ContactEntry>();
  /** 10-digit NANP suffix → stored number (last write wins). */
  private readonly suffixIndex = new Map<string, string>();

  get size(): number {
    return this.entries.size;
  }

  /** Replace the whole directory (engine init, from SQLite rows). */
  load(rows: ContactRow[]): void {
    this.entries.clear();
    for (const row of rows) {
      // A persisted local override (a photo picked here — see
      // `setLocalAvatar`) restores as it stood: the directory
      // reports a photo at the baseline version, so the avatar
      // renders from the local file after a restart, and the next
      // snapshot compares against the baseline, not the wire row.
      if (row.localAvatar) {
        this.entries.set(row.number, {
          displayName: row.displayName,
          hasPhoto: true,
          photoUpdatedAt: row.localAvatarBaseline ?? null,
          avatarLocalPath: row.avatarLocalPath,
          localAvatar: true,
          localAvatarBaseline: row.localAvatarBaseline ?? null,
        });
        continue;
      }
      this.entries.set(row.number, {
        displayName: row.displayName,
        hasPhoto: row.hasPhoto,
        photoUpdatedAt: row.photoUpdatedAt,
        avatarLocalPath: row.avatarLocalPath,
      });
    }
    this.rebuildSuffixIndex();
  }

  /**
   * Upsert wire rows (a snapshot batch or a live delta). Wire rows
   * carry no avatar path: the stored path is KEPT when the photo
   * version is unchanged, and returned as stale when the photo
   * changed (`photo_updated_at` differs — any contact edit bumps it,
   * so a name edit also re-downloads the photo) or went away
   * (`has_photo` flipped false). A brand-new number has no path.
   *
   * A locally picked photo (see `setLocalAvatar`) is NOT clobbered
   * by a re-sync: while the wire's `photo_updated_at` still equals
   * the override's baseline, the local path stands — even when the
   * wire still says `has_photo: false` (the phone hasn't applied the
   * photo yet, or refused it). The moment the wire version moves
   * from the baseline — the phone wrote a photo, the user changed
   * it on the phone, or it was removed — the phone wins: the local
   * file is returned as stale and the entry takes the wire row, so
   * the phone's photo downloads next.
   */
  upsertRows(rows: ContactRow[]): StaleAvatar[] {
    const stale: StaleAvatar[] = [];
    for (const row of rows) {
      const old = this.entries.get(row.number);
      if (old !== undefined && old.localAvatar) {
        const baseline = old.localAvatarBaseline ?? null;
        if (row.photoUpdatedAt !== baseline) {
          // The phone's photo moved — the override is over. The
          // local file goes stale (the engine deletes it) and the
          // entry takes the wire row, so the phone's photo
          // downloads next. The name still updates either way.
          if (old.avatarLocalPath !== null) {
            stale.push({ number: row.number, path: old.avatarLocalPath });
          }
          this.entries.set(row.number, {
            displayName: row.displayName,
            hasPhoto: row.hasPhoto,
            photoUpdatedAt: row.photoUpdatedAt,
            avatarLocalPath: null,
          });
        } else {
          // Same version — the local choice stands. The display
          // name still updates from the wire row; the photo fields
          // stay the override's (a wire `has_photo: false` must
          // not hide the picked photo).
          this.entries.set(row.number, {
            displayName: row.displayName,
            hasPhoto: true,
            photoUpdatedAt: baseline,
            avatarLocalPath: old.avatarLocalPath,
            localAvatar: true,
            localAvatarBaseline: baseline,
          });
        }
        continue;
      }
      let avatarLocalPath: string | null = null;
      if (old !== undefined) {
        if (
          old.avatarLocalPath !== null &&
          (old.photoUpdatedAt !== row.photoUpdatedAt ||
            old.hasPhoto !== row.hasPhoto)
        ) {
          stale.push({ number: row.number, path: old.avatarLocalPath });
        } else {
          avatarLocalPath = old.avatarLocalPath;
        }
      }
      this.entries.set(row.number, {
        displayName: row.displayName,
        hasPhoto: row.hasPhoto,
        photoUpdatedAt: row.photoUpdatedAt,
        avatarLocalPath,
      });
    }
    this.rebuildSuffixIndex();
    return stale;
  }

  /** Set (or clear, with `null`) one number's cached avatar path. */
  setAvatarPath(number: string, path: string | null): void {
    const entry = this.entries.get(number);
    if (entry !== undefined) entry.avatarLocalPath = path;
  }

  /**
   * A photo the user picked here for `number` (the detail pane's
   * camera badge): the local file at `path` becomes the avatar
   * immediately, and `baseline` — the phone's `photo_updated_at`
   * at pick time (null when the contact had no photo) — is what
   * later upserts compare against (see `upsertRows`). The entry
   * reports a photo at the baseline version, so `avatarFor` renders
   * the local file and the downloader's cache check finds it. No-op
   * when the number isn't in the directory (there is no contact to
   * attach the photo to — the engine refuses before calling this).
   * Picking twice keeps the ORIGINAL baseline: the stored
   * `photoUpdatedAt` already is the baseline while an override
   * stands, so the caller passes the entry's version, unchanged.
   */
  setLocalAvatar(number: string, path: string, baseline: number | null): void {
    const entry = this.entries.get(number);
    if (entry === undefined) return;
    entry.avatarLocalPath = path;
    entry.hasPhoto = true;
    entry.photoUpdatedAt = baseline;
    entry.localAvatar = true;
    entry.localAvatarBaseline = baseline;
  }

  /** True when a locally picked photo stands for `number`. */
  hasLocalAvatar(number: string): boolean {
    return this.entries.get(number)?.localAvatar === true;
  }

  /** Delete numbers (a `contact_deleted` delta, or removed phones). */
  deleteNumbers(numbers: string[]): StaleAvatar[] {
    const stale: StaleAvatar[] = [];
    for (const number of numbers) {
      const old = this.entries.get(number);
      if (old !== undefined && old.avatarLocalPath !== null) {
        stale.push({ number, path: old.avatarLocalPath });
      }
      this.entries.delete(number);
    }
    this.rebuildSuffixIndex();
    return stale;
  }

  /**
   * Drop every number absent from `keep` (snapshot prune). Returns
   * the pruned numbers and their stale avatar files.
   */
  prune(keep: Set<string>): { numbers: string[]; avatars: StaleAvatar[] } {
    const numbers: string[] = [];
    const avatars: StaleAvatar[] = [];
    for (const [number, entry] of this.entries) {
      if (keep.has(number)) continue;
      numbers.push(number);
      if (entry.avatarLocalPath !== null) {
        avatars.push({ number, path: entry.avatarLocalPath });
      }
      this.entries.delete(number);
    }
    this.rebuildSuffixIndex();
    return { numbers, avatars };
  }

  /**
   * Every directory row (one per number — a multi-number contact fans
   * out), sorted by display name for the group picker, ties broken by
   * number so the order is stable. A fresh array of fresh row objects:
   * callers can filter and sort it without touching the directory.
   * Named `listAll` (not `entries`) because the backing Map already
   * owns that name — a method would be shadowed by the field.
   */
  listAll(): ContactRow[] {
    return [...this.entries.entries()]
      .map(([number, entry]) => ({ number, ...entry }))
      .sort(
        (a, b) =>
          a.displayName.localeCompare(b.displayName) ||
          a.number.localeCompare(b.number),
      );
  }

  /** Resolve an address to its entry: exact match, then NANP suffix. */
  lookup(address: string): ContactEntry | null {
    const number = this.lookupNumber(address);
    return number !== null ? this.get(number) : null;
  }

  /** The entry for an exact stored number (no fallback). */
  get(number: string): ContactEntry | null {
    return this.entries.get(number) ?? null;
  }

  /**
   * The stored number an address resolves to (exact, then NANP
   * suffix) — the key avatar paths and DB writes hang off. Null when
   * the address is not a known contact.
   */
  lookupNumber(address: string): string | null {
    const normalized = normalizePhone(address);
    if (this.entries.has(normalized)) return normalized;
    const suffix = nanpSuffix(normalized);
    if (suffix === null) return null;
    return this.suffixIndex.get(suffix) ?? null;
  }

  /**
   * True when EVERY address resolves to a known contact — the
   * `isContact` rule (§5.2). A conversation with no addresses is not
   * a contact.
   */
  isContact(addresses: string[]): boolean {
    return (
      addresses.length > 0 &&
      addresses.every((a) => this.lookupNumber(a) !== null)
    );
  }

  /** Drop everything (hub change, re-sync — the snapshot rebuilds it). */
  clear(): void {
    this.entries.clear();
    this.suffixIndex.clear();
  }

  private rebuildSuffixIndex(): void {
    this.suffixIndex.clear();
    for (const number of this.entries.keys()) {
      const suffix = nanpSuffix(number);
      if (suffix !== null) this.suffixIndex.set(suffix, number);
    }
  }
}
