/**
 * node:test for the file-type → icon mapping in
 * `src/lib/fileTypeIcon.ts` (round 73, item 9): the same mapping as
 * mobile — audio the mic, PDF its own document, Word/text the lined
 * document, vCards the person-in-a-circle, PowerPoint / unknown /
 * everything else the blank document. Run with plain node:
 *
 *   node --test --import ./tests/register-hooks.mjs tests/fileTypeIcon.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { fileIconKind } = await import("../src/lib/fileTypeIcon.ts");

describe("fileIconKind", () => {
  test("audio MIME type gets the mic", () => {
    assert.equal(fileIconKind("recording.3gp", "audio/3gpp"), "audio");
    assert.equal(fileIconKind("voice.mp3", "audio/mpeg"), "audio");
  });

  test("an audio extension wins over a generic MIME type", () => {
    assert.equal(
      fileIconKind("song.mp3", "application/octet-stream"),
      "audio",
    );
  });

  test(".pdf (extension or MIME) gets the PDF document", () => {
    assert.equal(fileIconKind("report.pdf", "application/pdf"), "pdf");
    assert.equal(
      fileIconKind("report.pdf", "application/octet-stream"),
      "pdf",
    );
    assert.equal(fileIconKind("report", "application/pdf"), "pdf");
  });

  test(".doc / .docx / .txt get the lined document", () => {
    assert.equal(fileIconKind("notes.doc", "application/msword"), "text");
    assert.equal(
      fileIconKind("notes.docx", "application/octet-stream"),
      "text",
    );
    assert.equal(fileIconKind("notes.txt", "text/plain"), "text");
    assert.equal(fileIconKind("notes", "text/plain"), "text");
    assert.equal(
      fileIconKind(
        "notes",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ),
      "text",
    );
  });

  test(".vcf (extension or vCard MIME) gets the person-in-a-circle", () => {
    assert.equal(fileIconKind("ada.vcf", "text/vcard"), "contact");
    assert.equal(fileIconKind("ada.vcf", "application/octet-stream"), "contact");
    assert.equal(fileIconKind("ada", "text/x-vcard"), "contact");
    assert.equal(fileIconKind("ada", "application/vcard"), "contact");
  });

  test(".ppt / .pptx get the blank document", () => {
    assert.equal(
      fileIconKind("deck.ppt", "application/vnd.ms-powerpoint"),
      "document",
    );
    assert.equal(
      fileIconKind(
        "deck.pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ),
      "document",
    );
  });

  test("unknown extensions and MIME types get the blank document", () => {
    assert.equal(fileIconKind("archive.zip", "application/zip"), "document");
    assert.equal(fileIconKind("data.bin", "application/octet-stream"), "document");
    assert.equal(fileIconKind(null, "application/octet-stream"), "document");
    assert.equal(fileIconKind(undefined, ""), "document");
  });

  test("matching is case-insensitive", () => {
    assert.equal(fileIconKind("REPORT.PDF", "application/pdf"), "pdf");
    assert.equal(fileIconKind("Ada.VCF", "TEXT/VCARD"), "contact");
    assert.equal(fileIconKind("SONG.MP3", "AUDIO/MPEG"), "audio");
  });
});
