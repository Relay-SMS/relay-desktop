import { useEffect, useMemo } from "react";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import type { AvatarSource, Conversation } from "../lib/types";
import { Avatar } from "./Avatar";
import { GroupAvatar } from "./GroupAvatar";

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
    if (address !== null) onRequestAvatar?.(address);
    for (const member of memberAddresses) onRequestAvatar?.(member);
  }, [address, memberKey, avatarPathsKey, onRequestAvatar]);

  if (conversation.isGroup && memberAddresses.length > 0) {
    return (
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
    );
  }
  return (
    <Avatar
      title={conversation.title}
      size={size}
      photoSrc={avatar?.src ?? null}
      photoPath={avatar?.path ?? null}
      photoVersion={avatar?.version ?? null}
      unknown={conversation.isContact === false}
    />
  );
}
