/**
 * node:test for the lightbox helpers in `src/lib/lightbox.ts` and the
 * video MIME sniffing in `src/lib/videoMime.ts` (pure logic — the
 * component itself needs React + the `<video>` element and is
 * device-verified). Run with plain node (no test framework in
 * package.json):
 *
 *   node --test tests/lightbox.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  clampLightboxIndex,
  findDirectConversation,
  isLightboxMimeType,
  lightboxItems,
  nextLightboxIndex,
  prevLightboxIndex,
  runtimeCanvasStyle,
  runtimeControlsStyle,
} from "../src/lib/lightbox.ts";
import {
  is3gpMimeType,
  isThumbnailableVideoMime,
  sniffVideoMimeType,
} from "../src/lib/videoMime.ts";
import type {
  Conversation,
  Message,
  SyncAttachment,
} from "../src/lib/types.ts";

function attachment(
  id: string,
  mimeType: string,
  messageId = "m1",
): SyncAttachment {
  return {
    id,
    messageId,
    mimeType,
    fileName: `${id}.bin`,
    sizeBytes: 100,
    width: null,
    height: null,
    durationMs: null,
    localPath: null,
  };
}

function message(id: string, attachments: SyncAttachment[]): Message {
  return {
    id,
    conversationId: "c1",
    body: "",
    isOutgoing: false,
    timestamp: 0,
    status: "sent",
    syncAttachments: attachments,
  };
}

function conversation(
  id: string,
  opts: Partial<Conversation> = {},
): Conversation {
  return {
    id,
    title: id,
    isGroup: false,
    participants: [],
    lastMessage: "",
    lastMessageAt: 0,
    unread: 0,
    ...opts,
  };
}

describe("lightboxItems", () => {
  test("keeps images and videos in message order, drops audio, files and GIFs", () => {
    const items = lightboxItems([
      message("m1", [
        attachment("a1", "image/jpeg"),
        attachment("a2", "audio/amr"),
      ]),
      message("m2", [
        attachment("a3", "application/pdf"),
        attachment("a4", "video/mp4"),
      ]),
      // A GIF plays inline in the thread — it never enters the
      // lightbox rotation (the Photos tab excludes it the same way).
      message("m3", [attachment("a5", "image/gif")]),
    ]);
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a1", "a4"],
    );
    assert.deepEqual(
      items.map((i) => i.messageId),
      ["m1", "m2"],
    );
  });

  test("an empty thread has no lightbox items", () => {
    assert.deepEqual(lightboxItems([]), []);
    assert.deepEqual(
      lightboxItems([message("m1", [attachment("a1", "audio/ogg")])]),
      [],
    );
  });

  test("a message without syncAttachments contributes nothing", () => {
    const plain: Message = {
      id: "m1",
      conversationId: "c1",
      body: "hi",
      isOutgoing: false,
      timestamp: 0,
      status: "sent",
    };
    assert.deepEqual(lightboxItems([plain]), []);
  });
});

describe("lightboxItems excludes stickers", () => {
  test("a sticker- filename is excluded", () => {
    const items = lightboxItems([
      message("m1", [
        { ...attachment("a1", "image/png"), fileName: "sticker-abc.png" },
        attachment("a2", "image/jpeg"),
      ]),
    ]);
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a2"],
    );
  });

  test("a 512x512 PNG with no caption is excluded", () => {
    const items = lightboxItems([
      message("m1", [
        {
          ...attachment("a1", "image/png"),
          width: 512,
          height: 512,
        },
        attachment("a2", "image/jpeg"),
      ]),
    ]);
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a2"],
    );
  });

  test("a 512x512 PNG WITH a caption is kept", () => {
    const captioned: Message = {
      ...message("m1", [
        {
          ...attachment("a1", "image/png"),
          width: 512,
          height: 512,
        },
      ]),
      body: "look at this",
    };
    const items = lightboxItems([captioned]);
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a1"],
    );
  });

  test("an attachment in stickerIds is excluded (classified after download)", () => {
    // The phone stores width/height NULL, so an incoming sticker
    // matches no metadata arm — the downloaded-file classification
    // (stickerIds) is what catches it.
    const items = lightboxItems(
      [
        message("m1", [
          attachment("a1", "image/png"),
          attachment("a2", "image/jpeg"),
        ]),
      ],
      { stickerIds: new Set(["a1"]) },
    );
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a2"],
    );
  });

  test("the pinned item stays even when it classifies as a sticker", () => {
    // The open item must not vanish from the list mid-view when its
    // classification lands — the pin keeps it until the lightbox
    // navigates away.
    const items = lightboxItems(
      [message("m1", [attachment("a1", "image/png")])],
      { stickerIds: new Set(["a1"]), pinId: "a1" },
    );
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a1"],
    );
  });
});

describe("lightboxItems excludes GIFs", () => {
  test("a GIF between photos is dropped from the rotation", () => {
    const items = lightboxItems([
      message("m1", [
        attachment("a1", "image/jpeg"),
        attachment("a2", "image/gif"),
        attachment("a3", "image/png"),
      ]),
    ]);
    assert.deepEqual(
      items.map((i) => i.attachment.id),
      ["a1", "a3"],
    );
  });

  test("a GIF-only conversation yields an empty list", () => {
    const items = lightboxItems([
      message("m1", [attachment("a1", "image/gif")]),
      message("m2", [attachment("a2", "image/gif")]),
    ]);
    assert.deepEqual(items, []);
  });

  test("a pinned GIF does not re-enter the list (the pin rescues stickers only)", () => {
    // The MIME gate runs before the pin check, so even the open
    // item can't be a GIF — a tap that somehow set a GIF id still
    // finds an empty list and the lightbox never renders.
    const items = lightboxItems(
      [message("m1", [attachment("a1", "image/gif")])],
      { pinId: "a1" },
    );
    assert.deepEqual(items, []);
  });
});

describe("isLightboxMimeType — the tap gate openLightbox uses", () => {
  test("GIFs are refused, so tapping one opens nothing", () => {
    // openLightbox itself lives in App.tsx (React, not
    // unit-testable here); this is the predicate it refuses on.
    assert.equal(isLightboxMimeType("image/gif"), false);
  });

  test("photos and videos are accepted", () => {
    for (const mime of [
      "image/jpeg",
      "image/png",
      "image/webp",
      "video/mp4",
      "video/3gpp",
      "video/webm",
    ]) {
      assert.equal(isLightboxMimeType(mime), true, mime);
    }
  });

  test("audio and files are refused (they open in the system viewer)", () => {
    for (const mime of [
      "audio/amr",
      "audio/ogg",
      "application/pdf",
      "text/vcard",
      "",
    ]) {
      assert.equal(isLightboxMimeType(mime), false, mime);
    }
  });
});

describe("clampLightboxIndex", () => {
  test("clamps below and above the list", () => {
    assert.equal(clampLightboxIndex(-3, 5), 0);
    assert.equal(clampLightboxIndex(0, 5), 0);
    assert.equal(clampLightboxIndex(4, 5), 4);
    assert.equal(clampLightboxIndex(9, 5), 4);
  });

  test("an empty list clamps to 0", () => {
    assert.equal(clampLightboxIndex(0, 0), 0);
    assert.equal(clampLightboxIndex(7, 0), 0);
  });
});

describe("prevLightboxIndex / nextLightboxIndex", () => {
  test("prev is null at the first item, next is null at the last", () => {
    assert.equal(prevLightboxIndex(0), null);
    assert.equal(prevLightboxIndex(2), 1);
    assert.equal(nextLightboxIndex(2, 3), null);
    assert.equal(nextLightboxIndex(0, 3), 1);
  });

  test("a single-item list has no neighbours", () => {
    assert.equal(prevLightboxIndex(0), null);
    assert.equal(nextLightboxIndex(0, 1), null);
  });
});

describe("findDirectConversation", () => {
  const conversations = [
    conversation("c1", { phoneNumber: "+1 (555) 123-4567" }),
    conversation("c2", { addresses: ["5559876543"] }),
    conversation("c3", { isGroup: true, addresses: ["5551112222"] }),
    conversation("c4", { phoneNumber: "77233" }),
  ];

  test("matches by exact digits, ignoring formatting", () => {
    assert.equal(
      findDirectConversation(conversations, "15551234567")?.id,
      "c1",
    );
    assert.equal(
      findDirectConversation(conversations, "+1-555-123-4567")?.id,
      "c1",
    );
  });

  test("matches by the 10-digit NANP suffix across +1", () => {
    assert.equal(
      findDirectConversation(conversations, "5551234567")?.id,
      "c1",
    );
    assert.equal(
      findDirectConversation(conversations, "+15559876543")?.id,
      "c2",
    );
  });

  test("never matches a group, even with the same address", () => {
    assert.equal(
      findDirectConversation(conversations, "5551112222"),
      null,
    );
  });

  test("short codes match exactly only", () => {
    assert.equal(findDirectConversation(conversations, "77233")?.id, "c4");
    assert.equal(findDirectConversation(conversations, "177233"), null);
  });

  test("no match and empty input return null", () => {
    assert.equal(findDirectConversation(conversations, "5550000000"), null);
    assert.equal(findDirectConversation(conversations, ""), null);
    assert.equal(findDirectConversation([], "5551234567"), null);
  });
});

describe("sniffVideoMimeType", () => {
  /** An `ftyp` box with the given 4-char major brand. */
  function ftyp(brand: string): Uint8Array {
    const bytes = new Uint8Array(12);
    bytes[0] = 0;
    bytes[1] = 0;
    bytes[2] = 0;
    bytes[3] = 24;
    bytes[4] = 0x66; // f
    bytes[5] = 0x74; // t
    bytes[6] = 0x79; // y
    bytes[7] = 0x70; // p
    for (let i = 0; i < 4; i++) bytes[8 + i] = brand.charCodeAt(i);
    return bytes;
  }

  test("MP4 brands sniff as video/mp4, even with a 3gpp fallback", () => {
    for (const brand of ["isom", "mp42", "iso2", "avc1", "dash", "M4V "]) {
      assert.equal(
        sniffVideoMimeType(ftyp(brand), "video/3gpp"),
        "video/mp4",
        brand,
      );
    }
  });

  test("3GP brands sniff as video/3gpp", () => {
    for (const brand of ["3gp4", "3gp5", "3g2a"]) {
      assert.equal(
        sniffVideoMimeType(ftyp(brand), "video/mp4"),
        "video/3gpp",
        brand,
      );
    }
  });

  test("an EBML header sniffs as video/webm", () => {
    assert.equal(
      sniffVideoMimeType(
        new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]),
        "video/mp4",
      ),
      "video/webm",
    );
  });

  test("unknown bytes fall back to the sync MIME type", () => {
    assert.equal(
      sniffVideoMimeType(new Uint8Array([1, 2, 3, 4, 5]), "video/3gpp"),
      "video/3gpp",
    );
    assert.equal(
      sniffVideoMimeType(new Uint8Array(0), "video/mp4"),
      "video/mp4",
    );
  });

  test("an ftyp box with an unknown brand falls back", () => {
    assert.equal(
      sniffVideoMimeType(ftyp("zzzz"), "video/3gpp"),
      "video/3gpp",
    );
  });
});

describe("thumbnail MIME gates (videoThumbnails.ts)", () => {
  test("3GP/3GPP is never thumbnailable, by either spelling", () => {
    for (const mime of ["video/3gpp", "video/3gpp2", "VIDEO/3GPP"]) {
      assert.equal(isThumbnailableVideoMime(mime), false, mime);
      assert.equal(is3gpMimeType(mime), true, mime);
    }
  });

  test("MP4 and WebM stay thumbnailable", () => {
    for (const mime of ["video/mp4", "video/webm", "Video/MP4"]) {
      assert.equal(isThumbnailableVideoMime(mime), true, mime);
      assert.equal(is3gpMimeType(mime), false, mime);
    }
  });

  test("anything else is out by caution (unknown probe risk)", () => {
    for (const mime of [
      "video/quicktime",
      "video/x-msvideo",
      "video/x-matroska",
      "application/octet-stream",
      "",
    ]) {
      assert.equal(isThumbnailableVideoMime(mime), false, mime);
    }
  });

  test("parameters and whitespace don't smuggle 3GP past the gate", () => {
    assert.equal(
      isThumbnailableVideoMime("video/3gpp; codecs=avc1"),
      false,
    );
    assert.equal(is3gpMimeType(" video/3gpp2 ; codecs=mp4v"), true);
    assert.equal(
      isThumbnailableVideoMime("video/mp4; codecs=avc1"),
      true,
    );
  });
});

describe("lightboxItems noText", () => {
  test("an item carries whether its message has no text", () => {
    const items = lightboxItems([
      message("m1", [attachment("a1", "image/jpeg")]),
      {
        ...message("m2", [attachment("a2", "image/jpeg")]),
        body: "look at this",
      },
      {
        ...message("m3", [attachment("a3", "image/jpeg")]),
        body: "😀",
      },
    ]);
    assert.deepEqual(
      items.map((i) => [i.attachment.id, i.noText]),
      [
        ["a1", true],
        ["a2", false],
        ["a3", true],
      ],
    );
  });
});

describe("runtimeCanvasStyle", () => {
  test("a 176x144 clip scales to the stage height, aspect preserved", () => {
    assert.deepEqual(runtimeCanvasStyle(176, 144), {
      width:
        "min(100%, calc((var(--lightbox-stage-height) - 48px) * 1.2222))",
      aspectRatio: "176 / 144",
    });
  });

  test("a landscape clip takes the height budget times its ratio", () => {
    assert.deepEqual(runtimeCanvasStyle(1920, 1080), {
      width:
        "min(100%, calc((var(--lightbox-stage-height) - 48px) * 1.7778))",
      aspectRatio: "1920 / 1080",
    });
  });

  test("a portrait clip stays narrow", () => {
    assert.deepEqual(runtimeCanvasStyle(144, 176), {
      width:
        "min(100%, calc((var(--lightbox-stage-height) - 48px) * 0.8182))",
      aspectRatio: "144 / 176",
    });
  });

  test("invalid dimensions return no style", () => {
    assert.deepEqual(runtimeCanvasStyle(0, 144), {});
    assert.deepEqual(runtimeCanvasStyle(176, 0), {});
    assert.deepEqual(runtimeCanvasStyle(-176, 144), {});
    assert.deepEqual(runtimeCanvasStyle(Number.NaN, 144), {});
    assert.deepEqual(runtimeCanvasStyle(176, Number.POSITIVE_INFINITY), {});
  });
});

describe("runtimeControlsStyle", () => {
  test("a 176x144 clip's bar is the canvas width minus 12px per side", () => {
    assert.deepEqual(runtimeControlsStyle(176, 144), {
      width:
        "min(calc(100% - 24px), calc((var(--lightbox-stage-height) - 48px) * 1.2222 - 24px))",
    });
  });

  test("a landscape clip's bar is inset from both the stage and the height budget", () => {
    assert.deepEqual(runtimeControlsStyle(1920, 1080), {
      width:
        "min(calc(100% - 24px), calc((var(--lightbox-stage-height) - 48px) * 1.7778 - 24px))",
    });
  });

  test("a portrait clip's bar stays narrow with the canvas", () => {
    assert.deepEqual(runtimeControlsStyle(144, 176), {
      width:
        "min(calc(100% - 24px), calc((var(--lightbox-stage-height) - 48px) * 0.8182 - 24px))",
    });
  });

  test("invalid dimensions return no style", () => {
    assert.deepEqual(runtimeControlsStyle(0, 144), {});
    assert.deepEqual(runtimeControlsStyle(176, 0), {});
    assert.deepEqual(runtimeControlsStyle(-176, 144), {});
    assert.deepEqual(runtimeControlsStyle(Number.NaN, 144), {});
    assert.deepEqual(runtimeControlsStyle(176, Number.POSITIVE_INFINITY), {});
  });
});
