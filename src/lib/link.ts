/**
 * Link flow: typed wrappers around the Tauri commands in ARCHITECTURE.md
 * ("Tauri command surface"). The command names and shapes are the shared
 * contract with the Rust side — do not rename or reshape them.
 *
 * Outside the desktop app (plain browser / vite preview) there is no
 * Tauri bridge: every call throws LinkUnavailableError, and the UI shows
 * an honest "Linking needs the desktop app" state instead of crashing or
 * inventing phones or connection state.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface DeviceIdentity {
  device_id: string;
  display_name: string;
  kind: string;
  pairing_url: string;
}

export interface DiscoveredPhone {
  name: string;
  host: string;
  port: number;
  hub_id: string;
}

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "failed";

export interface ConnectionStatus {
  state: ConnectionState;
  hub_name?: string;
  hub_id?: string;
  error?: string;
}

/** True when the page runs inside the Tauri webview (the bridge exists). */
export function isTauri(): boolean {
  return (
    typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
  );
}

/** Thrown by every wrapper below when there is no Tauri bridge. */
export class LinkUnavailableError extends Error {
  constructor() {
    super("Linking needs the desktop app");
    this.name = "LinkUnavailableError";
  }
}

function requireTauri(): void {
  if (!isTauri()) throw new LinkUnavailableError();
}

export async function getDeviceIdentity(): Promise<DeviceIdentity> {
  requireTauri();
  return invoke<DeviceIdentity>("get_device_identity");
}

export async function scanForPhones(
  timeoutSecs = 5,
): Promise<DiscoveredPhone[]> {
  requireTauri();
  // Tauri v2 expects invoke argument keys in camelCase: the Rust side
  // declares `timeout_secs`, but the bridge looks for `timeoutSecs`.
  // Sending the snake_case key fails instantly with "missing required
  // key timeoutSecs" and no scan ever runs (seen on device 2026-11-13).
  return invoke<DiscoveredPhone[]>("scan_for_phones", {
    timeoutSecs,
  });
}

export async function connectToPhone(
  host: string,
  port: number,
): Promise<ConnectionStatus> {
  requireTauri();
  return invoke<ConnectionStatus>("connect_to_phone", { host, port });
}

export async function disconnectFromPhone(): Promise<void> {
  requireTauri();
  return invoke<void>("disconnect");
}

export async function getConnectionStatus(): Promise<ConnectionStatus> {
  requireTauri();
  return invoke<ConnectionStatus>("get_connection_status");
}

/**
 * Ask the hub to start (or restart) a sync. `mode` is `"full"` or
 * `"new_only"`; `sinceMessageId` is the stored global cursor (`"0"` on
 * a first sync). Rejects with "not connected" when no session is live.
 * The Rust side declares `since_message_id`, but the bridge wants the
 * camelCase key `sinceMessageId` (same rule as `scanForPhones`).
 */
export async function startSync(
  mode: "full" | "new_only",
  sinceMessageId = "0",
): Promise<void> {
  requireTauri();
  return invoke<void>("start_sync", { mode, sinceMessageId });
}

/**
 * Ask the hub for one page of one conversation: messages with id
 * strictly below `beforeId` (`"0"` = newest), newest first, at most
 * `limit` rows. The hub answers with one `messages_batch` on the
 * `sync-message` event. Rejects with "not connected" when no session is
 * live. CamelCase keys again: `conversationId` / `beforeId`.
 */
export async function requestMessages(
  conversationId: string,
  beforeId: string,
  limit = 200,
): Promise<void> {
  requireTauri();
  return invoke<void>("request_messages", {
    conversationId,
    beforeId,
    limit,
  });
}

/**
 * Subscribe to the "sync-message" event the backend emits for every
 * inbound sync frame (`sync_started`, `conversations`, `messages_batch`,
 * `message_new`, ...). The payload is the raw wire JSON, verbatim —
 * the sync engine in `sync.ts` parses it. Returns the unlisten function.
 */
export async function onSyncMessage(
  handler: (payload: unknown) => void,
): Promise<UnlistenFn> {
  requireTauri();
  return listen<unknown>("sync-message", (event) => handler(event.payload));
}

/**
 * Subscribe to the "connection-state" event the backend emits on every
 * state change. Returns the unlisten function.
 */
export async function onConnectionState(
  handler: (status: ConnectionStatus) => void,
): Promise<UnlistenFn> {
  requireTauri();
  return listen<ConnectionStatus>("connection-state", (event) =>
    handler(event.payload),
  );
}

/** True when a failed status means the phone has never paired this device. */
export function isUnknownDevice(status: ConnectionStatus): boolean {
  return /unknown[_\s-]?device/i.test(status.error ?? "");
}

/** Short, readable form of a device id for display ("a1b2c3d4…"). */
export function shortDeviceId(deviceId: string): string {
  return deviceId.length > 8 ? `${deviceId.slice(0, 8)}…` : deviceId;
}
