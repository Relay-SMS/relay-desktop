/**
 * node:test for the notification initials avatars in
 * `src/lib/notificationAvatar.ts` — the pure spec / file-name logic,
 * the per-site name/unknown resolution, and the render-once caching
 * in `ensureInitialsAvatarIcon` (with a fake renderer: no canvas in
 * node, so the real `renderInitialsAvatarPng` is untestable here and
 * the device check covers what it draws).
 *
 * notificationAvatar.ts imports Tauri modules, so this test runs
 * behind a resolve hook that stubs them (real fs, rooted at a temp
 * dir) and resolves extensionless relative imports to `.ts`:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/notificationAvatar.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INITIALS_AVATAR_BG,
  INITIALS_AVATAR_FG,
  UNKNOWN_AVATAR_BG,
  UNKNOWN_AVATAR_FG,
  clearInitialsAvatarCache,
  ensureInitialsAvatarIcon,
  initialsAvatarFileName,
  initialsAvatarRelativePath,
  initialsAvatarSpec,
  initialsAvatarSpecForCall,
  initialsAvatarSpecForMessage,
  initialsFor,
} from "../src/lib/notificationAvatar.ts";
import { setFsRoot } from "./stubs/root.mjs";

// One fs root for the whole file: `absolutePathFor` memoizes the app
// data dir per process, so a fresh root per test would resolve later
// tests under the first test's root. Distinct specs per `ensure` test
// keep the shared root collision-free.
let root: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "relay-notif-avatars-"));
  setFsRoot(root);
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  clearInitialsAvatarCache();
});

function makeMessage(overrides = {}) {
  return {
    id: "m1",
    conversationId: "c1",
    body: "Hello there",
    isOutgoing: false,
    timestamp: 1_700_000_000_000,
    status: "delivered",
    ...overrides,
  };
}

function makeConversation(overrides = {}) {
  return {
    id: "c1",
    title: "Marie",
    isGroup: false,
    participants: ["Marie"],
    lastMessage: "Hello there",
    lastMessageAt: 1_700_000_000_000,
    unread: 1,
    ...overrides,
  };
}

function makeParty(overrides = {}) {
  return {
    conversationId: null,
    displayName: "Maya Chen",
    phoneNumber: "+15550142343",
    avatar: null,
    ...overrides,
  };
}

/** A fake canvas renderer: fixed bytes, counting its calls. */
function fakeRenderer(bytes: Uint8Array) {
  let calls = 0;
  const render = async () => {
    calls += 1;
    return bytes;
  };
  return { render, calls: () => calls };
}

async function fileExists(relativePath: string): Promise<boolean> {
  try {
    await stat(join(root, relativePath));
    return true;
  } catch {
    return false;
  }
}

describe("initialsFor", () => {
  test("two words give first + last initials", () => {
    assert.equal(initialsFor("Maya Chen"), "MC");
  });

  test("one word gives its first two letters", () => {
    assert.equal(initialsFor("Marie"), "MA");
  });

  test("an empty title gives a question mark", () => {
    assert.equal(initialsFor(""), "?");
    assert.equal(initialsFor("   "), "?");
  });

  test("extra words use the first and last", () => {
    assert.equal(initialsFor("Mary Jane Watson"), "MW");
  });
});

describe("initialsAvatarSpec", () => {
  test("a contact name gives initials on the brand tint", () => {
    const spec = initialsAvatarSpec("Maya Chen", false);
    assert.equal(spec.kind, "initials");
    if (spec.kind === "initials") {
      assert.equal(spec.initials, "MC");
    }
    assert.equal(spec.background, INITIALS_AVATAR_BG);
    assert.equal(spec.foreground, INITIALS_AVATAR_FG);
  });

  test("an unknown sender gives the person glyph, even with a name", () => {
    const spec = initialsAvatarSpec("+1 (555) 014-2343", true);
    assert.equal(spec.kind, "person");
    assert.equal(spec.background, UNKNOWN_AVATAR_BG);
    assert.equal(spec.foreground, UNKNOWN_AVATAR_FG);
  });

  test("a null or blank name gives the person glyph", () => {
    assert.equal(initialsAvatarSpec(null, false).kind, "person");
    assert.equal(initialsAvatarSpec("   ", false).kind, "person");
  });
});

describe("initialsAvatarFileName", () => {
  test("initials specs name the file after the initials", () => {
    assert.equal(
      initialsAvatarFileName(initialsAvatarSpec("Maya Chen", false)),
      "initials-MC.png",
    );
  });

  test("distinct initials give distinct file names", () => {
    assert.notEqual(
      initialsAvatarFileName(initialsAvatarSpec("Maya Chen", false)),
      initialsAvatarFileName(initialsAvatarSpec("Alice Brown", false)),
    );
  });

  test("the person glyph is one shared file", () => {
    assert.equal(
      initialsAvatarFileName(initialsAvatarSpec(null, false)),
      "person-unknown.png",
    );
  });

  test("non-ASCII initials are percent-encoded, never a slash", () => {
    const name = initialsAvatarFileName(
      initialsAvatarSpec("王小 明", false),
    );
    assert.ok(!name.includes("/"));
    assert.ok(name.startsWith("initials-"));
    assert.ok(name.endsWith(".png"));
  });

  test("the relative path lives under avatars/notifications", () => {
    assert.equal(
      initialsAvatarRelativePath(initialsAvatarSpec("Maya Chen", false)),
      "avatars/notifications/initials-MC.png",
    );
  });
});

describe("initialsAvatarSpecForMessage", () => {
  const noDirectory = () => null;

  test("a 1:1 with a contact gives initials from the title", () => {
    const spec = initialsAvatarSpecForMessage(
      makeMessage(),
      makeConversation({ title: "Maya Chen", displayName: "Maya Chen" }),
      "+15550142343",
      noDirectory,
    );
    assert.equal(spec.kind, "initials");
    if (spec.kind === "initials") assert.equal(spec.initials, "MC");
  });

  test("a 1:1 with no display name gives the person glyph", () => {
    const spec = initialsAvatarSpecForMessage(
      makeMessage(),
      makeConversation({
        title: "+1 (555) 014-2343",
        displayName: null,
      }),
      "+15550142343",
      noDirectory,
    );
    assert.equal(spec.kind, "person");
  });

  test("a 1:1 whose display name is number-like gives the person glyph", () => {
    const spec = initialsAvatarSpecForMessage(
      makeMessage(),
      makeConversation({
        title: "+1 (555) 014-2343",
        displayName: "+15550142343",
      }),
      "+15550142343",
      noDirectory,
    );
    assert.equal(spec.kind, "person");
  });

  test("a group message gives the sender's initials", () => {
    const spec = initialsAvatarSpecForMessage(
      makeMessage({ senderName: "Dana Harris", address: "+15550142344" }),
      makeConversation({ isGroup: true, title: "Family" }),
      "+15550142344",
      noDirectory,
    );
    assert.equal(spec.kind, "initials");
    if (spec.kind === "initials") assert.equal(spec.initials, "DH");
  });

  test("a group sender without a message name resolves via the directory", () => {
    const spec = initialsAvatarSpecForMessage(
      makeMessage({ senderName: null, address: "+15550142344" }),
      makeConversation({ isGroup: true, title: "Family" }),
      "+15550142344",
      (address) => (address === "+15550142344" ? "Dana Harris" : null),
    );
    assert.equal(spec.kind, "initials");
    if (spec.kind === "initials") assert.equal(spec.initials, "DH");
  });

  test("a group sender with no name anywhere gives the person glyph", () => {
    const spec = initialsAvatarSpecForMessage(
      makeMessage({ senderName: null, address: "+15550142344" }),
      makeConversation({ isGroup: true, title: "Family" }),
      "+15550142344",
      noDirectory,
    );
    assert.equal(spec.kind, "person");
  });

  test("a group sender whose name is number-like gives the person glyph", () => {
    const spec = initialsAvatarSpecForMessage(
      makeMessage({ senderName: "+15550142344", address: "+15550142344" }),
      makeConversation({ isGroup: true, title: "Family" }),
      "+15550142344",
      noDirectory,
    );
    assert.equal(spec.kind, "person");
  });
});

describe("initialsAvatarSpecForCall", () => {
  const noDirectory = () => null;

  test("a caller with a 1:1 thread gives initials from its title", () => {
    const spec = initialsAvatarSpecForCall(
      makeParty(),
      makeConversation({ title: "Maya Chen", displayName: "Maya Chen" }),
      noDirectory,
    );
    assert.equal(spec.kind, "initials");
    if (spec.kind === "initials") assert.equal(spec.initials, "MC");
  });

  test("a caller with an unknown 1:1 thread gives the person glyph", () => {
    const spec = initialsAvatarSpecForCall(
      makeParty({ displayName: "+1 (555) 014-2343" }),
      makeConversation({
        title: "+1 (555) 014-2343",
        displayName: null,
      }),
      noDirectory,
    );
    assert.equal(spec.kind, "person");
  });

  test("a caller with no thread resolves via the directory", () => {
    const spec = initialsAvatarSpecForCall(
      makeParty(),
      undefined,
      (address) => (address === "+15550142343" ? "Maya Chen" : null),
    );
    assert.equal(spec.kind, "initials");
    if (spec.kind === "initials") assert.equal(spec.initials, "MC");
  });

  test("a caller with no thread and a number-like name gives the person glyph", () => {
    const spec = initialsAvatarSpecForCall(
      makeParty({ displayName: "+1 (555) 014-2343" }),
      undefined,
      noDirectory,
    );
    assert.equal(spec.kind, "person");
  });

  test("a caller with no thread but a real display name gives initials", () => {
    const spec = initialsAvatarSpecForCall(
      makeParty({ displayName: "Maya Chen" }),
      undefined,
      noDirectory,
    );
    assert.equal(spec.kind, "initials");
    if (spec.kind === "initials") assert.equal(spec.initials, "MC");
  });
});

describe("ensureInitialsAvatarIcon", () => {
  test("renders once, writes the file, and returns its absolute path", async () => {
    const bytes = new TextEncoder().encode("fake-png-bytes");
    const { render, calls } = fakeRenderer(bytes);
    const spec = initialsAvatarSpec("Maya Chen", false);
    const absolute = await ensureInitialsAvatarIcon(spec, render);
    assert.equal(calls(), 1);
    assert.equal(
      absolute,
      join(root, "avatars/notifications/initials-MC.png"),
    );
    const written = await readFile(
      join(root, "avatars/notifications/initials-MC.png"),
    );
    assert.deepEqual(new Uint8Array(written), bytes);
  });

  test("a second call for the same spec does not re-render (memo)", async () => {
    const { render, calls } = fakeRenderer(
      new TextEncoder().encode("fake-png-bytes"),
    );
    const spec = initialsAvatarSpec("Alice Brown", false);
    const first = await ensureInitialsAvatarIcon(spec, render);
    const second = await ensureInitialsAvatarIcon(spec, render);
    assert.equal(calls(), 1);
    assert.equal(second, first);
  });

  test("after the memo clears, an existing file is reused without rendering", async () => {
    const { render, calls } = fakeRenderer(
      new TextEncoder().encode("fake-png-bytes"),
    );
    const spec = initialsAvatarSpec("Carlos Diaz", false);
    const first = await ensureInitialsAvatarIcon(spec, render);
    assert.equal(calls(), 1);
    clearInitialsAvatarCache();
    const second = await ensureInitialsAvatarIcon(spec, render);
    assert.equal(calls(), 1);
    assert.equal(second, first);
  });

  test("a pre-existing file is never re-rendered or overwritten", async () => {
    const dir = join(root, "avatars/notifications");
    await mkdir(dir, { recursive: true });
    const existing = new TextEncoder().encode("already-there");
    await writeFile(join(dir, "initials-EF.png"), existing);
    const { render, calls } = fakeRenderer(
      new TextEncoder().encode("would-overwrite"),
    );
    const spec = initialsAvatarSpec("Emma Frost", false);
    const absolute = await ensureInitialsAvatarIcon(spec, render);
    assert.equal(calls(), 0);
    assert.equal(absolute, join(dir, "initials-EF.png"));
    const kept = await readFile(join(dir, "initials-EF.png"));
    assert.deepEqual(new Uint8Array(kept), existing);
  });

  test("the person glyph writes the shared person file", async () => {
    const { render, calls } = fakeRenderer(
      new TextEncoder().encode("fake-person-png"),
    );
    const absolute = await ensureInitialsAvatarIcon(
      initialsAvatarSpec(null, false),
      render,
    );
    assert.equal(calls(), 1);
    assert.equal(absolute, join(root, "avatars/notifications/person-unknown.png"));
    assert.ok(await fileExists("avatars/notifications/person-unknown.png"));
  });

  test("a renderer failure throws and writes no file", async () => {
    const spec = initialsAvatarSpec("Zed Zebra", false);
    await assert.rejects(
      ensureInitialsAvatarIcon(spec, async () => {
        throw new Error("canvas unavailable");
      }),
      /canvas unavailable/,
    );
    assert.equal(
      await fileExists("avatars/notifications/initials-ZZ.png"),
      false,
    );
  });
});
