/**
 * Stub for `./db` (as imported by `attachments.ts`): records every
 * `local_path` write so tests can assert the cache bookkeeping
 * without SQLite.
 */
export const localPathWrites = [];

export function resetLocalPathWrites() {
  localPathWrites.length = 0;
}

export async function setAttachmentLocalPath(attachmentId, localPath) {
  localPathWrites.push({ attachmentId, localPath });
}
