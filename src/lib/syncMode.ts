/**
 * First-connect sync-mode prompt data: the two choices. Pure data,
 * so the node tests can pin the copy without React. There is no
 * default — both radios start empty and Continue stays disabled
 * until the user picks one.
 */
import type { SyncMode } from "./types";

export interface SyncModeOption {
  mode: SyncMode;
  title: string;
  description: string;
}

export const SYNC_MODE_OPTIONS: SyncModeOption[] = [
  {
    mode: "full",
    title: "Full sync",
    description:
      "Your entire message history comes over, every conversation, every message.",
  },
  {
    mode: "new_only",
    title: "Just sync",
    description:
      "Only new messages from now on. Your conversation list will come over, with threads starting empty.",
  },
];
