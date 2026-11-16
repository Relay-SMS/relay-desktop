import { useEffect, useState } from "react";
import { toDataURL } from "qrcode";
import { deleteHubAttachments, deleteHubAvatars } from "../lib/attachments";
import { CATEGORY_LABELS, CATEGORY_ORDER, type MessageCategory } from "../lib/categories";
import {
  clearDiagnostics,
  isDiagnosticsEnabled,
  readDiagnostics,
  setDiagnosticsEnabled,
} from "../lib/diag"; // TEMP-DIAG (temporary diagnostics, remove before release)
import {
  connectToPhone,
  disconnectFromPhone,
  getDeviceIdentity,
  isTauri,
  isUnknownDevice,
  scanForPhones,
  shortDeviceId,
  type ConnectionStatus,
  type DeviceIdentity,
  type DiscoveredPhone,
} from "../lib/link";
import {
  TEXT_SCALE_FACTORS,
  type ListDensityOption,
  type PreviewModeOption,
  type TextScaleOption,
  type ThemePreference,
} from "../lib/types";
import { ArrowBackIcon } from "./icons";

interface SettingsViewProps {
  theme: ThemePreference;
  onThemeChange: (theme: ThemePreference) => void;
  amoled: boolean;
  onAmoledChange: (value: boolean) => void;
  textScale: TextScaleOption;
  onTextScaleChange: (value: TextScaleOption) => void;
  density: ListDensityOption;
  onDensityChange: (value: ListDensityOption) => void;
  showAvatars: boolean;
  onShowAvatarsChange: (value: boolean) => void;
  showCategories: boolean;
  onShowCategoriesChange: (value: boolean) => void;
  previewLines: 1 | 2;
  onPreviewLinesChange: (value: 1 | 2) => void;
  signature: string;
  onSignatureChange: (value: string) => void;
  notificationsEnabled: boolean;
  onNotificationsEnabledChange: (value: boolean) => void;
  previewMode: PreviewModeOption;
  onPreviewModeChange: (value: PreviewModeOption) => void;
  mutedCategories: MessageCategory[];
  onToggleMutedCategory: (category: MessageCategory) => void;
  connection: ConnectionStatus;
  onConnectionChange: (status: ConnectionStatus) => void;
  /**
   * False after a `contacts_error` — the Linked devices section shows
   * the reason with a Retry. Message sync is unaffected.
   */
  contactsAvailable: boolean;
  contactsError: { code: string; message: string } | null;
  /** Re-fetch the full contact snapshot (the Retry for the note above). */
  onRetryContacts: () => void;
  /** Wipe the local message cache and re-prompt for the sync mode. */
  onResync: () => void;
  onBack: () => void;
}

const TEXT_SCALE_OPTIONS: { value: TextScaleOption; label: string }[] = [
  { value: "xs", label: "XS" },
  { value: "s", label: "S" },
  { value: "medium", label: "Medium" },
  { value: "l", label: "L" },
  { value: "xl", label: "XL" },
  { value: "xxl", label: "XXL" },
];

const DENSITY_OPTIONS: {
  value: ListDensityOption;
  label: string;
  subtitle: string;
}[] = [
  { value: "comfort", label: "Comfort", subtitle: "Roomier rows, more breathing space" },
  { value: "standard", label: "Standard", subtitle: "The default row height" },
  { value: "compact", label: "Compact", subtitle: "Tighter rows, more on screen" },
];

const PREVIEW_MODE_OPTIONS: {
  value: PreviewModeOption;
  label: string;
  subtitle?: string;
}[] = [
  { value: "always", label: "Always show name and content" },
  {
    value: "when-unlocked",
    label: "Only after unlock",
    subtitle: "Sender name and a redacted body show on the lock screen; the full content appears once unlocked.",
  },
  {
    value: "never",
    label: "Never on lock screen",
    subtitle: "Plays the sound but nothing appears on the lock screen.",
  },
];

/**
 * Settings in the grouped style of the mobile app, carrying over the
 * mobile settings that work on desktop (Appearance, Conversations,
 * Notifications). Labels and subtitles reuse mobile's wording where it
 * fits. Everything here is real persisted state — except the
 * notification rows, which take effect once desktop notifications arrive
 * with phone sync (see the note in that section).
 */
export function SettingsView({
  theme,
  onThemeChange,
  amoled,
  onAmoledChange,
  textScale,
  onTextScaleChange,
  density,
  onDensityChange,
  showAvatars,
  onShowAvatarsChange,
  showCategories,
  onShowCategoriesChange,
  previewLines,
  onPreviewLinesChange,
  signature,
  onSignatureChange,
  notificationsEnabled,
  onNotificationsEnabledChange,
  previewMode,
  onPreviewModeChange,
  mutedCategories,
  onToggleMutedCategory,
  connection,
  onConnectionChange,
  contactsAvailable,
  contactsError,
  onRetryContacts,
  onResync,
  onBack,
}: SettingsViewProps) {
  return (
    <div className="settings-view">
      <header className="settings-header">
        <button type="button" className="icon-button" onClick={onBack} aria-label="Back to chats">
          <ArrowBackIcon size={22} />
        </button>
        <h2>Settings</h2>
      </header>

      <div className="settings-body">
        {/* The scroller is the full panel width so the wheel works over
            the side margins too; this inner column keeps the 720px
            centred layout. */}
        <div className="settings-body-inner">
        <LinkedDevicesSection
          connection={connection}
          onConnectionChange={onConnectionChange}
          contactsAvailable={contactsAvailable}
          contactsError={contactsError}
          onRetryContacts={onRetryContacts}
          onResync={onResync}
        />

        <section className="settings-group">
          <h3>Appearance</h3>
          <div className="settings-card">
            <RadioRow
              label="Light"
              subtitle="Light surfaces"
              selected={theme === "light"}
              onSelect={() => onThemeChange("light")}
            />
            <RadioRow
              label="Dark"
              subtitle="Dark surfaces"
              selected={theme === "dark"}
              onSelect={() => onThemeChange("dark")}
            />
            <RadioRow
              label="System"
              subtitle="Follows your computer"
              selected={theme === "system"}
              onSelect={() => onThemeChange("system")}
            />
            <SettingRow
              title="AMOLED true black"
              subtitle="Pure black surfaces in dark mode"
              control={
                <SwitchControl
                  checked={amoled}
                  label="AMOLED true black"
                  onToggle={() => onAmoledChange(!amoled)}
                />
              }
            />
            <SelectRow
              title="Message text size"
              subtitle="Messages, typing field and conversation list"
              subtitleStyle={{
                fontSize: `${Math.round(13 * TEXT_SCALE_FACTORS[textScale])}px`,
              }}
              value={textScale}
              options={TEXT_SCALE_OPTIONS}
              onChange={onTextScaleChange}
            />
            <SelectRow
              title="List density"
              subtitle={
                DENSITY_OPTIONS.find((o) => o.value === density)?.subtitle
              }
              value={density}
              options={DENSITY_OPTIONS}
              onChange={onDensityChange}
            />
          </div>
        </section>

        <section className="settings-group">
          <h3>Conversations</h3>
          <div className="settings-card">
            <SettingRow
              title="Show avatars"
              control={
                <SwitchControl
                  checked={showAvatars}
                  label="Show avatars"
                  onToggle={() => onShowAvatarsChange(!showAvatars)}
                />
              }
            />
            <SettingRow
              title="Show categories"
              subtitle="When off, filtering is off too and all conversations show in one list."
              control={
                <SwitchControl
                  checked={showCategories}
                  label="Show categories"
                  onToggle={() => onShowCategoriesChange(!showCategories)}
                />
              }
            />
            <CardLabel>Preview lines</CardLabel>
            <RadioRow
              label="1 line"
              subtitle="Single-line previews"
              selected={previewLines === 1}
              onSelect={() => onPreviewLinesChange(1)}
            />
            <RadioRow
              label="2 lines"
              subtitle="Two-line previews"
              selected={previewLines === 2}
              onSelect={() => onPreviewLinesChange(2)}
            />
            <div className="settings-row settings-row-stack">
              <div className="settings-row-text">
                <span className="settings-row-title">Automatic signature</span>
                <span className="settings-row-subtitle">
                  Appended to every message you send, after a separator line.
                </span>
              </div>
              <input
                className="settings-text-input"
                type="text"
                value={signature}
                placeholder="e.g. Pat"
                aria-label="Automatic signature"
                onChange={(e) => onSignatureChange(e.currentTarget.value)}
                onBlur={(e) => onSignatureChange(e.currentTarget.value.trim())}
              />
            </div>
          </div>
        </section>

        <section className="settings-group">
          <h3>Notifications</h3>
          <p className="settings-group-note">
            Desktop notifications arrive with phone sync — these settings
            take effect once your phone is linked.
          </p>
          <div className="settings-card">
            <SettingRow
              title="Desktop notifications"
              subtitle="Show a notification for new messages"
              control={
                <SwitchControl
                  checked={notificationsEnabled}
                  label="Desktop notifications"
                  onToggle={() => onNotificationsEnabledChange(!notificationsEnabled)}
                />
              }
            />
            <SelectRow
              title="Message preview"
              subtitle={
                PREVIEW_MODE_OPTIONS.find((o) => o.value === previewMode)
                  ?.subtitle
              }
              value={previewMode}
              options={PREVIEW_MODE_OPTIONS}
              onChange={onPreviewModeChange}
            />
            <CardLabel>Muted categories</CardLabel>
            {CATEGORY_ORDER.map((category) => {
              const isMuted = mutedCategories.includes(category);
              return (
                <SettingRow
                  key={category}
                  title={CATEGORY_LABELS[category]}
                  subtitle="Turn off notifications for this category"
                  control={
                    <SwitchControl
                      checked={isMuted}
                      label={`Mute ${CATEGORY_LABELS[category]} notifications`}
                      onToggle={() => onToggleMutedCategory(category)}
                    />
                  }
                />
              );
            })}
          </div>
        </section>

        <section className="settings-group">
          <h3>About</h3>
          <div className="settings-card">
            <SettingRow title="Relay Desktop" subtitle="Version 0.1.0 — scaffold build" />
            <SettingRow title="License" subtitle="License checks arrive in a later phase" />
            <SettingRow
              title="Privacy"
              subtitle="No ads, no trackers, no analytics, no Google services"
            />
          </div>
        </section>

        <DiagnosticsSection />
        </div>
      </div>
    </div>
  );
}

/**
 * TEMP-DIAG (temporary diagnostics, remove before release): a local
 * troubleshooting log while the media-heavy freeze is being sorted
 * out. The log lives in a file on this computer only — nothing is sent
 * anywhere. The toggle stops the heartbeat and event logging; the
 * section stays visible so it can be turned back on.
 */
function DiagnosticsSection() {
  const [logEnabled, setLogEnabled] = useState(isDiagnosticsEnabled());
  const [logText, setLogText] = useState("");
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void readDiagnostics().then((text) => {
      if (!cancelled) {
        setLogText(text);
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const refresh = () => {
    setLoading(true);
    void readDiagnostics().then((text) => {
      setLogText(text);
      setLoading(false);
    });
  };

  const toggle = () => {
    const next = !logEnabled;
    setDiagnosticsEnabled(next);
    setLogEnabled(next);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(logText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable — the log text is selectable below.
    }
  };

  const clear = () => {
    void clearDiagnostics().then(() => setLogText(""));
  };

  return (
    <section className="settings-group">
      <h3>Diagnostics</h3>
      <div className="settings-card">
        <SettingRow
          title="Diagnostics log"
          subtitle="Temporary troubleshooting log for the freeze. Stays on this computer — nothing is sent anywhere."
          control={
            <SwitchControl
              checked={logEnabled}
              label="Diagnostics log"
              onToggle={toggle}
            />
          }
        />
        <div className="settings-row">
          <div className="settings-row-text">
            <span className="settings-row-subtitle">
              {loading
                ? "Loading…"
                : logText.length === 0
                  ? "No diagnostics yet."
                  : "Newest lines are at the bottom."}
            </span>
          </div>
          <span className="diag-actions">
            <button type="button" className="link-text-button" onClick={refresh}>
              Refresh
            </button>
            <button
              type="button"
              className="link-text-button"
              onClick={() => void copy()}
              disabled={logText.length === 0}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              className="link-text-button link-destructive"
              onClick={clear}
              disabled={logText.length === 0}
            >
              Clear
            </button>
          </span>
        </div>
        {logText.length > 0 && <pre className="diag-log">{logText}</pre>}
      </div>
    </section>
  );
}

/** One row with a dropdown picker — for option lists too long to show as
 * radio rows (text size, density, message preview). */
function SelectRow<T extends string>({
  title,
  subtitle,
  subtitleStyle,
  value,
  options,
  onChange,
}: {
  title: string;
  subtitle?: string;
  subtitleStyle?: React.CSSProperties;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <span className="settings-row-title">{title}</span>
        {subtitle && (
          <span className="settings-row-subtitle" style={subtitleStyle}>
            {subtitle}
          </span>
        )}
      </div>
      <select
        className="settings-select"
        value={value}
        aria-label={title}
        onChange={(e) => onChange(e.currentTarget.value as T)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function RadioRow({
  label,
  subtitle,
  subtitleStyle,
  selected,
  onSelect,
}: {
  label: string;
  subtitle?: string;
  subtitleStyle?: React.CSSProperties;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      className="settings-row theme-option"
      onClick={onSelect}
    >
      <span className="settings-row-text">
        <span className="settings-row-title">{label}</span>
        {subtitle && (
          <span className="settings-row-subtitle" style={subtitleStyle}>
            {subtitle}
          </span>
        )}
      </span>
      <span className={`radio-circle${selected ? " selected" : ""}`} aria-hidden="true" />
    </button>
  );
}

function SwitchControl({
  checked,
  label,
  onToggle,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`switch${checked ? " on" : ""}`}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onToggle}
    >
      <span className="switch-knob" />
    </button>
  );
}

/** Small label heading a group of rows inside a card. */
function CardLabel({ children }: { children: React.ReactNode }) {
  return <div className="settings-card-label">{children}</div>;
}

function SettingRow({
  title,
  subtitle,
  control,
}: {
  title: string;
  subtitle?: string;
  control?: React.ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <span className="settings-row-title">{title}</span>
        {subtitle && <span className="settings-row-subtitle">{subtitle}</span>}
      </div>
      {control}
    </div>
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Plain-language line for the Connection row, including failure detail. */
function connectionStatusText(status: ConnectionStatus): string {
  switch (status.state) {
    case "connected":
      return `Connected to ${status.hub_name ?? "your phone"}`;
    case "connecting":
      return "Connecting…";
    case "failed":
      if (isUnknownDevice(status)) {
        return "Couldn't connect — this device isn't paired on your phone yet. Scan the pairing QR first, then try again.";
      }
      return status.error
        ? `Couldn't connect — ${status.error}`
        : "Couldn't connect. Try again.";
    default:
      return "Disconnected";
  }
}

/**
 * Settings → Linked devices: this device's identity, the pairing QR, LAN
 * discovery, and the live connection state. Everything shown here is real
 * — discovery lists only phones the scan actually found, and the status
 * comes from the backend (App owns it; connect/disconnect results feed
 * back through onConnectionChange, and the "connection-state" event
 * keeps it live). Outside the desktop app the section says so honestly
 * instead of pretending to link.
 */
function LinkedDevicesSection({
  connection,
  onConnectionChange,
  contactsAvailable,
  contactsError,
  onRetryContacts,
  onResync,
}: {
  connection: ConnectionStatus;
  onConnectionChange: (status: ConnectionStatus) => void;
  contactsAvailable: boolean;
  contactsError: { code: string; message: string } | null;
  onRetryContacts: () => void;
  onResync: () => void;
}) {
  const available = isTauri();
  const [identity, setIdentity] = useState<DeviceIdentity | null>(null);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  // The QR is the first thing an unlinked user needs, so it starts open
  // until the device is connected.
  const [qrOpen, setQrOpen] = useState(connection.state !== "connected");
  const [scanning, setScanning] = useState(false);
  const [scanDone, setScanDone] = useState(false);
  const [phones, setPhones] = useState<DiscoveredPhone[]>([]);
  const [scanError, setScanError] = useState<string | null>(null);
  const [connectingHost, setConnectingHost] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Re-sync asks once before wiping: the first tap arms the confirm,
  // the second wipes the cache and re-prompts for the sync mode.
  const [resyncArmed, setResyncArmed] = useState(false);

  // This device's identity, loaded once when the section opens.
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    getDeviceIdentity()
      .then((value) => {
        if (!cancelled) setIdentity(value);
      })
      .catch((err: unknown) => {
        if (!cancelled) setIdentityError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [available]);

  // Render the pairing QR from the identity's pairing URL — dark modules
  // on a white tile, rendered at 2x the displayed size so it stays crisp.
  useEffect(() => {
    if (!identity) return;
    let cancelled = false;
    toDataURL(identity.pairing_url, {
      width: 440,
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#000000", light: "#ffffff" },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [identity]);

  const handleScan = async () => {
    setScanning(true);
    setScanError(null);
    setActionError(null);
    try {
      const found = await scanForPhones(5);
      setPhones(found);
      setScanDone(true);
    } catch (err) {
      setScanError(errorMessage(err));
    } finally {
      setScanning(false);
    }
  };

  const handleConnect = async (phone: DiscoveredPhone) => {
    setConnectingHost(phone.host);
    setActionError(null);
    try {
      const status = await connectToPhone(phone.host, phone.port);
      onConnectionChange(status);
    } catch (err) {
      // The command itself failed (no bridge, backend error) — report it
      // as a failed connection rather than swallowing it.
      onConnectionChange({ state: "failed", error: errorMessage(err) });
    } finally {
      setConnectingHost(null);
    }
  };

  const handleDisconnect = async () => {
    setActionError(null);
    try {
      await disconnectFromPhone();
      onConnectionChange({ state: "disconnected" });
    } catch (err) {
      setActionError(errorMessage(err));
    }
  };

  const handleResync = () => {
    if (!resyncArmed) {
      setResyncArmed(true);
      return;
    }
    setResyncArmed(false);
    // A wiped cache must not leave orphaned files: the hub's
    // attachments and avatars dirs go with its rows (fire-and-forget
    // — a missing dir is already wiped, and the resync doesn't wait
    // on disk IO).
    if (connection.hub_id) {
      void deleteHubAttachments(connection.hub_id).catch(() => {});
      void deleteHubAvatars(connection.hub_id).catch(() => {});
    }
    onResync();
  };

  const busy = scanning || connectingHost !== null || connection.state === "connecting";

  return (
    <section className="settings-group">
      <h3>Linked devices</h3>
      <div className="settings-card">
        {!available ? (
          <SettingRow
            title="This device"
            subtitle="Linking needs the desktop app — this preview can't reach your phone. Open Relay Desktop to link a device."
          />
        ) : (
          <>
            <SettingRow
              title={identity ? identity.display_name : "This device"}
              subtitle={
                identityError ??
                (identity
                  ? `Device ID ${shortDeviceId(identity.device_id)}`
                  : "Loading…")
              }
            />
            <SettingRow
              title="Connection"
              subtitle={connectionStatusText(connection)}
              control={
                connection.state === "connected" ? (
                  <button
                    type="button"
                    className="link-text-button"
                    onClick={handleDisconnect}
                  >
                    Disconnect
                  </button>
                ) : undefined
              }
            />
            {connection.state === "connected" && !contactsAvailable && (
              <SettingRow
                title="Contacts"
                subtitle={
                  contactsError?.message ??
                  "Your phone couldn't sync contacts right now — names and photos stay as raw numbers and initials."
                }
                control={
                  <button
                    type="button"
                    className="link-text-button"
                    onClick={onRetryContacts}
                  >
                    Retry
                  </button>
                }
              />
            )}
            {actionError && (
              <div className="settings-row">
                <div className="settings-row-text">
                  <span className="settings-row-subtitle link-error-text">
                    {actionError}
                  </span>
                </div>
              </div>
            )}
            {connection.state === "connected" && (
              <SettingRow
                title="Re-sync messages"
                subtitle={
                  resyncArmed
                    ? "This clears the messages stored on this computer and asks how much to sync again. Nothing is deleted from your phone."
                    : "Clears the messages stored on this computer and syncs them again from your phone."
                }
                control={
                  resyncArmed ? (
                    <span className="link-resync-confirm">
                      <button
                        type="button"
                        className="link-text-button link-destructive"
                        onClick={handleResync}
                      >
                        Re-sync
                      </button>
                      <button
                        type="button"
                        className="link-text-button"
                        onClick={() => setResyncArmed(false)}
                      >
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="link-text-button"
                      onClick={handleResync}
                    >
                      Re-sync
                    </button>
                  )
                }
              />
            )}
            <div className="settings-row settings-row-stack">
              <button
                type="button"
                className="link-qr-toggle"
                onClick={() => setQrOpen((v) => !v)}
                aria-expanded={qrOpen}
              >
                {qrOpen ? "Hide pairing QR" : "Show pairing QR"}
              </button>
              {qrOpen && (
                <div className="link-qr-block">
                  {identityError ? (
                    <p className="link-note link-error-text">{identityError}</p>
                  ) : qrDataUrl ? (
                    <span className="link-qr-tile">
                      <img
                        className="link-qr"
                        src={qrDataUrl}
                        alt="Pairing QR code"
                      />
                    </span>
                  ) : (
                    <span className="link-qr-tile link-qr-loading">
                      Loading QR…
                    </span>
                  )}
                  <p className="link-qr-instructions">
                    On your phone: Settings → Linked devices → Link a
                    device, then scan this code.
                  </p>
                </div>
              )}
            </div>
            <div className="settings-row settings-row-stack">
              <div className="settings-row-text">
                <span className="settings-row-title">Connect to your phone</span>
                <span className="settings-row-subtitle">
                  Searches your Wi-Fi for a phone running Relay.
                </span>
              </div>
              <button
                type="button"
                className="link-scan-button"
                onClick={handleScan}
                disabled={busy}
              >
                {scanning ? "Searching…" : "Find your phone"}
              </button>
              {scanError && (
                <p className="link-note link-error-text">{scanError}</p>
              )}
              {phones.length > 0 && (
                <div className="link-phone-list">
                  {phones.map((phone) => {
                    const rowBusy =
                      connectingHost === phone.host ||
                      connection.state === "connecting";
                    const isCurrent =
                      connection.state === "connected" &&
                      connection.hub_id === phone.hub_id;
                    return (
                      <button
                        key={phone.hub_id}
                        type="button"
                        className="link-phone-row"
                        onClick={() => handleConnect(phone)}
                        disabled={busy}
                      >
                        <span className="link-phone-text">
                          <span className="link-phone-name">{phone.name}</span>
                          <span className="link-phone-host">{phone.host}</span>
                        </span>
                        <span className="link-phone-action">
                          {isCurrent
                            ? "Connected"
                            : rowBusy
                              ? "Connecting…"
                              : "Connect"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              {scanDone && !scanning && phones.length === 0 && !scanError && (
                <p className="link-note">
                  No phone found — make sure Relay is open on your phone
                  and both are on the same Wi-Fi.
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
