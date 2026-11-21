/**
 * Notification avatars for contacts WITHOUT a photo: the initials
 * avatar (or the person glyph for an unknown number) rendered to a
 * PNG file, so the OS popup shows the same avatar the conversation
 * list shows.
 *
 * Why a file: the notification server takes an image PATH (the Rust
 * `image-path` hint / the plugin's `icon`), not pixels — so the
 * initials have to be rendered to disk first. The render happens on
 * a canvas in the webview (96×96, the list avatar's look: brand-tint
 * circle, initials at 36% of the size at 600 weight, person glyph at
 * 55%), then the PNG is written under `avatars/notifications/` in
 * the app data dir and reused: the file name is derived from the
 * rendered content, so a contact's avatar is rendered once and every
 * later popup reuses the file (an in-memory memo covers the session;
 * an `exists` check covers later launches). A contact renamed on the
 * phone just renders a new file — the old one is a few KB orphaned,
 * never cleaned (renames are rare; a prune would be more code than
 * the orphans are worth). The dir is NOT under a hub id, so a
 * Re-sync avatar wipe (`deleteHubAvatars`) leaves it alone.
 *
 * Groups need no special case: the popup shows the SENDER's avatar
 * (see `notificationAvatarAddress`), never the group's two-minis
 * avatar — so a group message renders the sender's initials, exactly
 * like a 1:1.
 *
 * Colors are FIXED values, not the live theme: the brand tint is
 * identical in light and dark (`#e4eaff` / `#001c40`), and the
 * unknown grey is the light value (`#e6e6e6` / `#6b6b6b`) — the
 * phone's `unknownGrey` — because the notification server renders
 * outside the app's theme. If the theme values ever change, update
 * the constants below (and `theme.css` is the source of truth).
 *
 * The canvas render itself can't run in node tests (no `document`),
 * so the pure parts — the spec, the file name, the per-site
 * name/unknown resolution — are separate functions covered by
 * `tests/notificationAvatar.test.ts`, and `ensureInitialsAvatarIcon`
 * takes its renderer as an optional parameter so the caching logic
 * is testable with a fake renderer.
 */
import { BaseDirectory } from "@tauri-apps/api/path";
import { exists, mkdir, writeFile } from "@tauri-apps/plugin-fs";
import { absolutePathFor } from "./attachments";
import type { CallParty } from "./calls";
import { isNumberLike } from "./phoneFormat";
import type { Conversation, Message } from "./types";

/** Render size: 2x the 48px the notification server shows. */
export const INITIALS_AVATAR_SIZE = 96;

/** App-data dir for the rendered avatars (see the module comment). */
export const INITIALS_AVATAR_DIR = "avatars/notifications";

/** Brand tint, light AND dark (`--brand-tint` in theme.css). */
export const INITIALS_AVATAR_BG = "#e4eaff";
/** Initials text (`--on-brand-tint` in theme.css). */
export const INITIALS_AVATAR_FG = "#001c40";
/** Unknown-number background (light `--avatar-unknown-bg`). */
export const UNKNOWN_AVATAR_BG = "#e6e6e6";
/** Unknown-number glyph color (light `--on-surface-variant`). */
export const UNKNOWN_AVATAR_FG = "#6b6b6b";

/** App font stack (`theme.css`, the `body` rule) for the canvas. */
const CANVAS_FONT_FAMILY =
  'Inter, "Segoe UI", system-ui, -apple-system, sans-serif';

/**
 * The person glyph's path data — the SAME path as `PersonSolidIcon`
 * in `src/components/icons.tsx` (Kristin's person.svg, 19×19
 * viewBox), duplicated here because a lib module can't import from
 * components (the node test hook only resolves `.ts`). Drawn with
 * `Path2D`, so the rendered glyph matches the icon exactly. If the
 * icon's path ever changes, update this string too.
 */
const PERSON_SOLID_PATH = "M12.3443 2.39652C11.6221 1.61686 10.6135 1.1875 9.50021 1.1875C8.38099 1.1875 7.36902 1.61426 6.65021 2.3891C5.92361 3.17248 5.56959 4.23715 5.65271 5.3868C5.81748 7.65492 7.54344 9.5 9.50021 9.5C11.457 9.5 13.18 7.65529 13.3473 5.38754C13.4316 4.24828 13.0753 3.18584 12.3443 2.39652ZM16.0315 17.8125H2.96896C2.79799 17.8147 2.62866 17.7788 2.47332 17.7074C2.31797 17.6359 2.1805 17.5307 2.07092 17.3995C1.8297 17.1111 1.73248 16.7174 1.80447 16.3192C2.11767 14.5818 3.09513 13.1222 4.63146 12.0977C5.99635 11.1881 7.72527 10.6875 9.50021 10.6875C11.2752 10.6875 13.0041 11.1885 14.369 12.0977C15.9053 13.1219 16.8828 14.5814 17.196 16.3188C17.2679 16.717 17.1707 17.1108 16.9295 17.3991C16.82 17.5304 16.6825 17.6357 16.5272 17.7072C16.3718 17.7787 16.2025 17.8147 16.0315 17.8125Z";

/** Two-letter initials from a display name, like the mobile app. */
export function initialsFor(title: string): string {
  const words = title.split(" ").filter((w) => w.length > 0);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

/**
 * What to render for one notification: initials on the brand tint,
 * or the person glyph on the unknown grey.
 */
export type InitialsAvatarSpec =
  | {
      kind: "initials";
      initials: string;
      background: string;
      foreground: string;
    }
  | {
      kind: "person";
      background: string;
      foreground: string;
    };

/**
 * The spec for one sender: initials from the display name, unless
 * the sender is unknown (or has no usable name) — then the person
 * glyph, exactly like the list avatar's rule (a photo wins over
 * both, but this fallback only runs when there is no photo).
 */
export function initialsAvatarSpec(
  name: string | null,
  unknown: boolean,
): InitialsAvatarSpec {
  if (unknown || name === null || name.trim() === "") {
    return {
      kind: "person",
      background: UNKNOWN_AVATAR_BG,
      foreground: UNKNOWN_AVATAR_FG,
    };
  }
  return {
    kind: "initials",
    initials: initialsFor(name),
    background: INITIALS_AVATAR_BG,
    foreground: INITIALS_AVATAR_FG,
  };
}

/**
 * File name for a spec, derived from the rendered content — so the
 * same sender always maps to the same file (the cache key). The
 * initials are percent-encoded, so any script is filesystem-safe;
 * the person glyph is one shared file (it never varies).
 */
export function initialsAvatarFileName(spec: InitialsAvatarSpec): string {
  if (spec.kind === "person") return "person-unknown.png";
  return `initials-${encodeURIComponent(spec.initials)}.png`;
}

/** App-data-relative path for a spec's PNG. */
export function initialsAvatarRelativePath(spec: InitialsAvatarSpec): string {
  return `${INITIALS_AVATAR_DIR}/${initialsAvatarFileName(spec)}`;
}

/**
 * The spec for a message notification: a 1:1 uses the conversation
 * title with the list's unknown rule (`displayName == null` or
 * number-like — see `ConversationAvatar`); a group uses the
 * SENDER's name (`message.senderName`, else the live directory),
 * unknown when no name resolves. `avatarAddress` is the sender's
 * address from `notificationAvatarAddress` (null when unknown).
 */
export function initialsAvatarSpecForMessage(
  message: Message,
  conversation: Conversation,
  avatarAddress: string | null,
  resolveContactName: (address: string) => string | null,
): InitialsAvatarSpec {
  if (!conversation.isGroup) {
    return initialsAvatarSpec(
      conversation.title,
      conversation.displayName == null ||
        isNumberLike(conversation.displayName),
    );
  }
  const senderName =
    message.senderName ??
    (avatarAddress === null ? null : resolveContactName(avatarAddress));
  return initialsAvatarSpec(
    senderName,
    senderName === null || isNumberLike(senderName),
  );
}

/**
 * The spec for a call notification: the caller's 1:1 conversation
 * when one exists (same rule as a 1:1 message), else the live
 * directory's name for the number, else the party's display name —
 * unknown when that resolves to a number-like string.
 */
export function initialsAvatarSpecForCall(
  party: CallParty,
  conversation: Conversation | undefined,
  resolveContactName: (address: string) => string | null,
): InitialsAvatarSpec {
  if (conversation !== undefined) {
    return initialsAvatarSpec(
      conversation.title,
      conversation.displayName == null ||
        isNumberLike(conversation.displayName),
    );
  }
  const name =
    resolveContactName(party.phoneNumber) ?? party.displayName;
  return initialsAvatarSpec(name, isNumberLike(name));
}

/**
 * Render one spec to PNG bytes on a canvas (webview only — never
 * called in node tests): the circle first (transparent corners,
 * like the list avatar's `overflow: hidden`), then the initials
 * (600 weight, 36% of the size, centered) or the person glyph
 * (55% of the size, centered, via `Path2D`).
 */
export async function renderInitialsAvatarPng(
  spec: InitialsAvatarSpec,
): Promise<Uint8Array> {
  const size = INITIALS_AVATAR_SIZE;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("2d canvas context unavailable");
  const radius = size / 2;
  ctx.beginPath();
  ctx.arc(radius, radius, radius, 0, Math.PI * 2);
  ctx.fillStyle = spec.background;
  ctx.fill();
  ctx.fillStyle = spec.foreground;
  if (spec.kind === "person") {
    // The glyph box is 55% of the avatar (Avatar.tsx), centered.
    const glyphSize = Math.round(size * 0.55);
    const offset = (size - glyphSize) / 2;
    ctx.save();
    ctx.translate(offset, offset);
    ctx.scale(glyphSize / 19, glyphSize / 19);
    ctx.fill(new Path2D(PERSON_SOLID_PATH));
    ctx.restore();
  } else {
    // Initials at 36% of the size (Avatar.tsx), centered.
    ctx.font = `600 ${Math.round(size * 0.36)}px ${CANVAS_FONT_FAMILY}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(spec.initials, radius, radius);
  }
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  if (blob === null) throw new Error("canvas PNG encode failed");
  return new Uint8Array(await blob.arrayBuffer());
}

/** Session memo: relative path → absolute path (see below). */
const initialsAvatarCache = new Map<string, string>();

/** Forget the session memo (tests; nothing in the app calls this). */
export function clearInitialsAvatarCache(): void {
  initialsAvatarCache.clear();
}

/**
 * The absolute path of one spec's PNG, rendering + writing it on
 * first use: the session memo answers repeats at once, and the
 * `exists` check skips the render on later launches (the file
 * persists in the app data dir). Throws on any failure — the caller
 * (App's notification handlers) catches it and shows the popup
 * without an icon. `renderPng` is the test seam: node tests pass a
 * fake renderer (no canvas in node); the app uses the default.
 */
export async function ensureInitialsAvatarIcon(
  spec: InitialsAvatarSpec,
  renderPng: (
    spec: InitialsAvatarSpec,
  ) => Promise<Uint8Array> = renderInitialsAvatarPng,
): Promise<string> {
  const relativePath = initialsAvatarRelativePath(spec);
  const memoized = initialsAvatarCache.get(relativePath);
  if (memoized !== undefined) return memoized;
  if (
    !(await exists(relativePath, { baseDir: BaseDirectory.AppData }))
  ) {
    const bytes = await renderPng(spec);
    await mkdir(INITIALS_AVATAR_DIR, {
      baseDir: BaseDirectory.AppData,
      recursive: true,
    });
    await writeFile(relativePath, bytes, {
      baseDir: BaseDirectory.AppData,
    });
  }
  const absolute = await absolutePathFor(relativePath);
  initialsAvatarCache.set(relativePath, absolute);
  return absolute;
}
