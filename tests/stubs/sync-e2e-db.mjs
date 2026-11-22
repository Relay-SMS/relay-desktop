/**
 * In-memory stub for `./db` (as imported by `sync.ts`) for the
 * round-42 E2E engine tests: re-exports the notes stub
 * (`sync-notes-db.mjs`, which re-exports the frozen round-35
 * `sync-db.mjs` and adds the note stores) and adds real in-memory
 * E2E stores — the E2E engine tests drive wholesale-replace
 * behaviour through them, and assert on the stored rows via
 * `getStoredE2ePeers` / `getStoredE2eNotices`. No SQLite in node.
 * The stores are keyed like the real tables: peers by address,
 * notices by id.
 */
import * as base from "./sync-notes-db.mjs";

export * from "./sync-notes-db.mjs";

let storedE2ePeers = new Map();
let storedE2eNotices = new Map();

/** Seed the `e2e_peers` rows `listE2ePeers` returns. */
export function setStoredE2ePeers(rows) {
  storedE2ePeers = new Map(rows.map((row) => [row.address, { ...row }]));
}

/** Seed the `e2e_notices` rows `listE2eNotices` returns. */
export function setStoredE2eNotices(rows) {
  storedE2eNotices = new Map(rows.map((row) => [row.id, { ...row }]));
}

/** The stored peer rows, in address order. */
export function getStoredE2ePeers() {
  return [...storedE2ePeers.values()]
    .map((row) => ({ ...row }))
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
}

/** The stored notice rows, in date order. */
export function getStoredE2eNotices() {
  return [...storedE2eNotices.values()]
    .map((row) => ({ ...row }))
    .sort((a, b) => a.date - b.date);
}

/**
 * Reset the base stub, the note stores, AND the E2E stores (the E2E
 * tests call this instead of `resetSyncNotesDb`).
 */
export function resetSyncE2eDb() {
  base.resetSyncNotesDb();
  storedE2ePeers = new Map();
  storedE2eNotices = new Map();
}

export async function listE2ePeers() {
  return getStoredE2ePeers();
}

export async function listE2eNotices() {
  return getStoredE2eNotices();
}

export async function listE2eNoticesForConversation(conversationId) {
  return getStoredE2eNotices().filter(
    (notice) => notice.conversationId === conversationId,
  );
}

export async function replaceE2ePeers(peers) {
  storedE2ePeers = new Map(peers.map((row) => [row.address, { ...row }]));
}

export async function replaceE2eNotices(notices) {
  storedE2eNotices = new Map(notices.map((row) => [row.id, { ...row }]));
}
