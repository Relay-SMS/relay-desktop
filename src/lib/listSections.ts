import type { Conversation, SortOrder } from "./types";
import { GROUP_ORDER, groupFor } from "./dateGroups";

/** One section of the conversation list: a header label + its rows. */
export interface ListSection {
  title: string;
  conversations: Conversation[];
}

/**
 * Sections the (already sorted, non-pinned, non-blocked) remainder
 * of the conversation list. With "Most recent first" the remainder
 * is grouped purely by the date of the latest message ("Today",
 * "Yesterday", ...). With "Unread first" the unread conversations
 * come first in a single "Unread" section (ordered by recency among
 * themselves), and the read remainder is date-grouped below — so no
 * date header ever repeats in two places.
 *
 * Pure function, so the sectioning is unit-testable.
 */
export function sectionConversations(
  conversations: readonly Conversation[],
  sort: SortOrder,
): ListSection[] {
  if (sort === "unread") {
    const unread = conversations.filter((c) => c.unread > 0);
    const read = conversations.filter((c) => c.unread === 0);
    const sections: ListSection[] = [];
    if (unread.length > 0) {
      sections.push({ title: "Unread", conversations: unread });
    }
    sections.push(...groupByDate(read));
    return sections;
  }
  return groupByDate(conversations);
}

function groupByDate(conversations: readonly Conversation[]): ListSection[] {
  const byGroup = new Map<string, Conversation[]>();
  for (const conversation of conversations) {
    const group = groupFor(conversation.lastMessageAt);
    const bucket = byGroup.get(group);
    if (bucket !== undefined) bucket.push(conversation);
    else byGroup.set(group, [conversation]);
  }
  return GROUP_ORDER.filter((group) => byGroup.has(group)).map((group) => ({
    title: group,
    conversations: byGroup.get(group) ?? [],
  }));
}
