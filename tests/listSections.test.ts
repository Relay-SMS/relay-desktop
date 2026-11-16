/**
 * node:test for the conversation-list sectioning in
 * `src/lib/listSections.ts` (pure logic — the list component renders
 * these sections). Run with plain node (no test framework in
 * package.json):
 *
 *   node --test tests/listSections.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { sectionConversations } from "../src/lib/listSections.ts";
import type { Conversation } from "../src/lib/types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfToday(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

function conversation(
  id: string,
  lastMessageAt: number,
  unread = 0,
): Conversation {
  return {
    id,
    title: id,
    isGroup: false,
    participants: [],
    lastMessage: "",
    lastMessageAt,
    unread,
  };
}

describe("sectionConversations", () => {
  test("recent: date groups in order, no Unread section", () => {
    const today = startOfToday();
    const sections = sectionConversations(
      [
        conversation("a", today + 1000, 3),
        conversation("b", today - DAY_MS + 1000),
        conversation("c", today - 40 * DAY_MS),
      ],
      "recent",
    );
    assert.deepEqual(
      sections.map((s) => s.title),
      ["Today", "Yesterday", "Older"],
    );
    assert.deepEqual(
      sections.map((s) => s.conversations.map((c) => c.id)),
      [["a"], ["b"], ["c"]],
    );
  });

  test("unread: an Unread section first, then the read remainder date-grouped", () => {
    const today = startOfToday();
    const sections = sectionConversations(
      [
        conversation("u1", today + 3000, 2),
        conversation("u2", today + 1000, 1),
        conversation("r1", today + 2000, 0),
        conversation("r2", today - DAY_MS + 1000, 0),
      ],
      "unread",
    );
    assert.deepEqual(
      sections.map((s) => s.title),
      ["Unread", "Today", "Yesterday"],
    );
    assert.deepEqual(
      sections.map((s) => s.conversations.map((c) => c.id)),
      [["u1", "u2"], ["r1"], ["r2"]],
    );
  });

  test("unread: no date header repeats in two places", () => {
    // An unread Today conversation and a read Today conversation
    // must not produce two "Today" headers.
    const today = startOfToday();
    const sections = sectionConversations(
      [
        conversation("u1", today + 1000, 1),
        conversation("r1", today + 2000, 0),
      ],
      "unread",
    );
    const titles = sections.map((s) => s.title);
    assert.equal(new Set(titles).size, titles.length);
    assert.deepEqual(titles, ["Unread", "Today"]);
  });

  test("unread: no Unread section when nothing is unread", () => {
    const today = startOfToday();
    const sections = sectionConversations(
      [conversation("r1", today + 1000, 0)],
      "unread",
    );
    assert.deepEqual(
      sections.map((s) => s.title),
      ["Today"],
    );
  });

  test("unread: only the Unread section when everything is unread", () => {
    const today = startOfToday();
    const sections = sectionConversations(
      [
        conversation("u1", today + 1000, 1),
        conversation("u2", today - DAY_MS + 1000, 2),
      ],
      "unread",
    );
    assert.deepEqual(
      sections.map((s) => s.title),
      ["Unread"],
    );
    assert.deepEqual(
      sections[0].conversations.map((c) => c.id),
      ["u1", "u2"],
    );
  });

  test("an empty list has no sections", () => {
    assert.deepEqual(sectionConversations([], "recent"), []);
    assert.deepEqual(sectionConversations([], "unread"), []);
  });
});
