/**
 * Golden-vector generator for the desktop backup envelope
 * (`src-tauri/src/backup.rs`).
 *
 * Builds `.smsbk` / `.notebk` files with FIXED salt, iteration count,
 * IV and password, using Node's own crypto (an implementation
 * independent of both the phone's Java crypto and the desktop's Rust
 * crypto). The Rust unit tests embed the hex below and assert
 * byte-for-byte equality in both directions (decrypt the golden file,
 * encrypt with fixed params and compare) — that is the cross-compat
 * proof: three implementations (Java, Node, Rust) agreeing on the
 * same bytes.
 *
 * The plaintexts are realistic mini-payloads in the exact mobile
 * schema (field order = the Kotlin declaration order;
 * `encodeDefaults = true`, so every field is present).
 *
 * Run: `node tests/generate-backup-vectors.mjs`
 * (No test runner — this file is a generator, not a test.)
 */
import crypto from "node:crypto";

const PASSWORD = "correct-horse-battery-staple"; // ASCII: UTF-8 == char truncation
const SALT = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
const ITERATIONS = 210000; // PasswordKdf.MIN_ITERATIONS
const IV = Buffer.from("101112131415161718191a1b", "hex");

const SMS_PLAINTEXT =
  '{"header":{"createdAt":1795197000000,"app":"Relay","version":1,"sourceDeviceId":null},' +
  '"conversations":[{"id":7,"threadId":3,"addressesCsv":"+16108423232","displayName":"Marie",' +
  '"lastMessageAt":1795197000000,"lastMessagePreview":"Hello","unreadCount":0,"pinned":false,' +
  '"archived":false,"muted":false,"inVault":false,"draft":null,"notificationChannelId":null,' +
  '"bubbleColorArgb":null,"avatarUri":null,"customName":null,"pinnedMessageId":null,"pinnedMessageAt":null}],' +
  '"messages":[{"id":42,"conversationId":7,"telephonyUri":null,"address":"+16108423232","body":"Hello",' +
  '"type":0,"direction":0,"date":1795197000000,"dateSent":1795196999000,"read":false,"starred":false,' +
  '"status":4,"errorCode":null,"subId":null,"scheduledAt":null,"attachmentsCount":0,"replyToMessageId":null,' +
  '"mmsSystemId":null,"reactionEmoji":null,"sendAttempt":0,"hidden":false}]}';

const NOTES_PLAINTEXT =
  '{"header":{"createdAt":1795197000000,"app":"Relay","version":1},' +
  '"notes":[{"uuid":"123e4567-e89b-12d3-a456-426614174000","title":"Shopping","createdAt":1795196900000,' +
  '"updatedAt":1795197000000,"pinned":false,"archived":false,"bubbleColorArgb":null}],' +
  '"messages":[{"uuid":"123e4567-e89b-12d3-a456-426614174001","noteUuid":"123e4567-e89b-12d3-a456-426614174000",' +
  '"body":"Milk, eggs","date":1795197000000}],"attachments":[]}';

function buildFile(magic, plaintext) {
  const key = crypto.pbkdf2Sync(PASSWORD, SALT, ITERATIONS, 32, "sha512");
  const header = Buffer.concat([
    Buffer.from(magic, "ascii"),
    Buffer.from([1]),
    SALT,
    Buffer.alloc(4),
  ]);
  header.writeUInt32BE(ITERATIONS, 4 + 1 + SALT.length);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, IV);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  // The AEAD blob is the phone's AeadCipher layout:
  // [version:1][iv:12][ciphertext+tag].
  const blob = Buffer.concat([Buffer.from([1]), IV, ciphertext]);
  return { key, file: Buffer.concat([header, blob]) };
}

const sms = buildFile("SMBK", SMS_PLAINTEXT);
const notes = buildFile("NTBK", NOTES_PLAINTEXT);

console.log("password:            ", JSON.stringify(PASSWORD));
console.log("salt hex:            ", SALT.toString("hex"));
console.log("iterations:          ", ITERATIONS);
console.log("iv hex:              ", IV.toString("hex"));
console.log("derived key hex:     ", sms.key.toString("hex"));
console.log("sms plaintext bytes: ", Buffer.byteLength(SMS_PLAINTEXT, "utf8"));
console.log("notes plaintext bytes:", Buffer.byteLength(NOTES_PLAINTEXT, "utf8"));
console.log("SMBK file hex:\n" + sms.file.toString("hex"));
console.log("NTBK file hex:\n" + notes.file.toString("hex"));
// The published PBKDF2-HMAC-SHA512 test vector (password/salt/c=1),
// for the Rust KDF test — independent of the envelope vectors above.
console.log(
  "pbkdf2 vector hex:   ",
  crypto.pbkdf2Sync("password", "salt", 1, 64, "sha512").toString("hex"),
);
