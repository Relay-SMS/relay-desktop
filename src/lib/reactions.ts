/**
 * Round 54 — ownership-aware reactions, the desktop half of the
 * phone's `toggleReaction` (`QuickReactionConfig.kt`). The reaction
 * model is one emoji per message with the reactor recorded
 * (`Message.reactionBy` / `reactionIsOwn`, synced from the phone —
 * the phone is the source of truth, never this device's memory of
 * what it set: a reaction set from the phone must be removable from
 * here too, and vice versa).
 *
 * Pure functions, covered by `tests/reactions.test.ts`. The
 * `node:test` suite runs with plain node (no test framework in
 * package.json):
 *
 *   node --test tests/reactions.test.ts
 */

import { formatPhoneNumberForDisplay } from "./phoneFormat";

/**
 * What a tap on a reaction emoji stores. `current` is the stored
 * reaction (absent when none), `tapped` is the tapped emoji, and
 * `isOwnReaction` is true only when the stored reaction is the
 * user's own (`Message.reactionIsOwn` — a peer's reaction, or one
 * of unknown ownership from an older hub, reads as not-mine).
 *
 *   - same emoji + own → remove (`reaction: undefined`);
 *   - same emoji + not own → NO-OP (`changed: false`, the stored
 *     reaction comes back unchanged — the caller must not send a
 *     `set_reaction` for it, and the phone refuses the removal
 *     too, as the choke point);
 *   - different emoji → the tapped emoji (replace — the
 *     single-emoji slot holds only the latest reactor, so reacting
 *     differently always replaces whoever reacted before).
 */
export function toggleReaction(
  current: string | undefined,
  tapped: string,
  isOwnReaction: boolean,
): { reaction: string | undefined; changed: boolean } {
  if (tapped === current) {
    return isOwnReaction
      ? { reaction: undefined, changed: true }
      : { reaction: current, changed: false };
  }
  return { reaction: tapped, changed: true };
}

/**
 * The picker header line naming who set the reaction (`"❤️ by
 * Curt"`, `"❤️ by you"`), or null when there is nothing to name:
 * no reaction set, or its owner is unknown (an older hub, or a row
 * restored from a backup — the reaction shows with no header).
 * `nameForAddress` resolves the reactor's address to a contact
 * name (the engine's directory); the number itself, formatted for
 * display, is the fallback.
 */
/**
 * Round 56 — the "by …" suffix of a reaction header ("by Curt",
 * "by you"), without the emoji: the picker header renders the
 * emoji as its own big mark, so it needs the name part separately.
 * Null when the owner is unknown (and the reaction is not the
 * user's own).
 */
export function reactionByName(
  reactionBy: string | null | undefined,
  isOwnReaction: boolean | undefined,
  nameForAddress: (address: string) => string | null,
): string | null {
  if (isOwnReaction === true) return "by you";
  if (reactionBy === undefined || reactionBy === null) return null;
  const name = nameForAddress(reactionBy);
  return `by ${name ?? formatPhoneNumberForDisplay(reactionBy)}`;
}

export function reactionByLabel(
  reaction: string | undefined,
  reactionBy: string | null | undefined,
  isOwnReaction: boolean | undefined,
  nameForAddress: (address: string) => string | null,
): string | null {
  if (reaction === undefined) return null;
  const by = reactionByName(reactionBy, isOwnReaction, nameForAddress);
  return by === null ? null : `${reaction} ${by}`;
}
