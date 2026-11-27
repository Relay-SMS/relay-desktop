import { useEffect, useMemo } from "react";
import { showEncryptedBadge } from "../lib/e2e";
import { formatPhoneNumberForDisplay, isNumberLike } from "../lib/phoneFormat";
import type { AvatarSource, Conversation } from "../lib/types";
import { Avatar } from "./Avatar";
import { GroupAvatar } from "./GroupAvatar";
import { EncryptedLockIcon } from "./icons";

/**
 * The avatar for a conversation row — the conversation list rows and
 * the scheduled rows share it, so a conversation looks the same in
 * both places: a 1:1 shows the contact photo when one is cached (the
 * unknown-person glyph on grey for a number not in contacts, initials
 * otherwise); a group shows the first two members as overlapping
 * minis, like the phone (Slice 5 §9, question 3 — two overlapping
 * minis, Kristin's call); a group with no member addresses falls back
 * to title initials.
 *
 * The requests fire on render — the download manager dedupes and
 * checks the cache before anything goes on the wire.
 *
 * A note row (`conversation.isNote`, round 36) shows the note glyph
 * on the pale green — no photo, no member logic, no avatar request —
 * with the lock badge of an encrypted row (round 56, item 18).
 */
export function ConversationAvatar({
  conversation,
  size = 48,
  avatarFor,
  onRequestAvatar,
  resolveContactName,
}: {
  conversation: Conversation;
  size?: number;
  avatarFor?: (address: string) => AvatarSource | null;
  onRequestAvatar?: (address: string) => void;
  resolveContactName?: (address: string) => string | null;
}) {
  const address = !conversation.isGroup
    ? (conversation.phoneNumber ?? conversation.addresses?.[0] ?? null)
    : null;
  const avatar = address !== null ? (avatarFor?.(address) ?? null) : null;
  const memberAddresses = useMemo(
    () =>
      conversation.isGroup
        ? (conversation.addresses ?? conversation.participants ?? []).slice(0, 2)
        : [],
    [conversation.isGroup, conversation.addresses, conversation.participants],
  );
  // A joined key, so the request effect re-runs exactly when the
  // member list changes (the array identity is not stable).
  const memberKey = memberAddresses.join("\0");
  // The avatar paths this row renders (1:1 path + member paths):
  // the connect-time directory upsert can INVALIDATE a cached avatar
  // (the phone's photo version moved — the file is deleted, the path
  // clears) while the row stays mounted, and the request effect's
  // deps (address, members) don't change — without this key the row
  // never re-requests and the avatar stays gone until a remount
  // (a category click). A path change re-fires the request; the
  // download manager cache-checks first, so a landed download
  // re-fires once and returns cached.
  const avatarPathsKey = [
    avatar?.path ?? "",
    ...memberAddresses.map((m) => avatarFor?.(m)?.path ?? ""),
  ].join("\0");
  useEffect(() => {
    if (conversation.isNote) return;
    if (address !== null) onRequestAvatar?.(address);
    for (const member of memberAddresses) onRequestAvatar?.(member);
  }, [conversation.isNote, address, memberKey, avatarPathsKey, onRequestAvatar]);

  if (conversation.isNote) {
    // Round 56, item 18 — the lock badge on a note row's avatar,
    // the same disc + lock an encrypted conversation row carries
    // (see `.row-encrypted-badge`): a note is encrypted, so its
    // avatar carries the lock. The note glyph itself is unchanged.
    return (
      <span className="row-avatar-wrap">
        <Avatar title={conversation.title} size={size} note />
        <span className="row-encrypted-badge" aria-hidden="true">
          <EncryptedLockIcon size={8} />
        </span>
      </span>
    );
  }
  if (conversation.isGroup && memberAddresses.length > 0) {
    // Round 60 (s) — the group avatar carries the same lock badge
    // as a 1:1 row when the group is encrypted (every member
    // ENCRYPTED, round 49): the badge sits bottom-right of the
    // whole group avatar, like the phone. Before this the group
    // branch returned a bare <GroupAvatar> with no badge, so an
    // encrypted group showed no lock on the list even though the
    // flag had landed (see `showEncryptedBadge`).
    return (
      <span className="row-avatar-wrap">
        <GroupAvatar
          size={size}
          members={memberAddresses.map((memberAddress) => {
            // A member with no contact name is an unknown number —
            // the grey person glyph, like the phone's group minis.
            // When no resolver is wired (previews), no member is
            // unknown.
            const name = resolveContactName?.(memberAddress);
            return {
              label: name ?? formatPhoneNumberForDisplay(memberAddress),
              photo: avatarFor?.(memberAddress) ?? null,
              unknown: resolveContactName !== undefined && name == null,
            };
          })}
        />
        {showEncryptedBadge(conversation) && (
          <span className="row-encrypted-badge" aria-hidden="true">
            <EncryptedLockIcon size={8} />
          </span>
        )}
      </span>
    );
  }
  return (
    <span className="row-avatar-wrap">
      <Avatar
        title={conversation.title}
        size={size}
        photoSrc={avatar?.src ?? null}
        photoPath={avatar?.path ?? null}
        photoVersion={avatar?.version ?? null}
        // Unknown-ness follows the PHONE's rule (displayName == null
        // means not a contact — the phone's stored name and title are
        // computed together, so a null displayName is the reliable
        // signal), NOT the desktop's derived `isContact`: the live
        // directory can resolve a number the phone's stored row never
        // named (a contact added after the conversation was created),
        // and that disagreement rendered digit initials ("+6") for a
        // number the phone shows the person glyph for. The number-like
        // guard covers a contact named with its own number. Groups
        // never take the person glyph here (a memberless group falls
        // back to title initials, per the doc comment above); a cached
        // photo still wins over the glyph, like the phone.
        unknown={
          !conversation.isGroup &&
          (conversation.displayName == null ||
            isNumberLike(conversation.displayName))
        }
      />
      {/* E2E (§9.3): the lock badge overlapping the avatar's
          bottom-right, per the mobile list. Round 50 — disc badge
          (see `.row-encrypted-badge`). The badge is decorative,
          the row title carries the accessible name. */}
      {showEncryptedBadge(conversation) && (
        <span className="row-encrypted-badge" aria-hidden="true">
          <EncryptedLockIcon size={8} />
        </span>
      )}
    </span>
  );
}
