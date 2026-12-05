import { useEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import { toDataURL } from "qrcode";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import { openExternalUrl } from "../lib/externalOpen";
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT,
  parseAccentColor,
} from "../lib/accent";
import {
  GRADIENT_PRESETS,
  gradientValue,
  parseGradientValue,
} from "../lib/chatGradients";
import {
  deleteHubAttachments,
  deleteHubAvatars,
  deleteRestoredAttachments,
} from "../lib/attachments";
import {
  AUTO_LINK_MAX_WAIT_MS,
  AUTO_LINK_SCAN_TIMEOUT_SECS,
  addErrorLine,
  autoLinkStatusLine,
  classifyConnectFailure,
  hasLiveRetryTask,
  initialAutoLinkState,
  nextCycleDelayMs,
  orderPhonesForCycle,
  type AutoLinkViewState,
} from "../lib/autoLink";
import { loadCacheHubId } from "../lib/cacheHub";
import {
  exportNotesBackup,
  exportSmsBackup,
  restoreNotesBackup,
  restoreSmsBackup,
  userFacingBackupError,
} from "../lib/backup";
import { CATEGORY_LABELS, CATEGORY_ORDER, type MessageCategory } from "../lib/categories";
import {
  DELAYED_SEND_SECONDS_OPTIONS,
  delayedSendSecondsLabel,
  parseDelayedSendSeconds,
  type DelayedSendSeconds,
} from "../lib/delayedSend";
import {
  MAPS_PROVIDER_OPTIONS,
  type MapsProvider,
} from "../lib/smartActions";
import {
  audioDeviceOptions,
  setSelectedMic,
  setSelectedSpeaker,
  useAudioDevices,
  useCallDeviceSelection,
} from "../lib/callDevices";
import {
  SPEAKER_TEST_BEEP_MS,
  micLevelLabel,
  onMicTestEnded,
  onMicTestLevel,
  startMicTest,
  stopMicTest,
  testDeviceLabel,
  testSpeaker,
} from "../lib/audioTest";
import {
  clearDiagnostics,
  diag,
  formatErrorForLog,
  isDiagnosticsEnabled,
  readDiagnostics,
  setDiagnosticsEnabled,
} from "../lib/diag"; // Error log (local-only, see src/lib/diag.ts)
import {
  INVITE_TEXT,
  SUPPORT_EMAIL,
  SUPPORT_MAILTO,
} from "../lib/invite";
import {
  DEFAULT_HUB_PORT,
  connectToPhone,
  disconnectFromPhone,
  forgetKnownHub,
  forgetPhone,
  formatLastSeen,
  getDeviceIdentity,
  isKnownPhone,
  isTauri,
  isUnknownDevice,
  listKnownHubs,
  scanForPhones,
  shortDeviceId,
  type ConnectionStatus,
  type DeviceIdentity,
  type DiscoveredPhone,
  type KnownHub,
} from "../lib/link";
import {
  TEXT_SCALE_FACTORS,
  peerAvatarSrc,
  type EncryptionSettingKey,
  type EncryptionSettings,
  type ListDensityOption,
  type OwnProfile,
  type PreviewModeOption,
  type TextScaleOption,
  type ThemePreference,
} from "../lib/types";
import {
  ArrowBackIcon,
  CameraIcon,
  ChevronRightIcon,
  LockIcon,
  TrashIcon,
} from "./icons";
import { Avatar } from "./Avatar";
import { Dialog } from "./Dialog";
import {
  SETTINGS_SECTIONS,
  settingsSectionTitle,
  type SettingsSectionId,
} from "../lib/settingsSections";

interface SettingsViewProps {
  theme: ThemePreference;
  onThemeChange: (theme: ThemePreference) => void;
  /** The accent (null = default Relay blue, no overrides). An
   * accent VALUE: a solid hex or a `gradient:<id>` (round 71, item
   * 14 — a gradient shades the thread's own bubbles; brand surfaces
   * take its top color). */
  accent: string | null;
  onAccentChange: (accent: string | null) => void;
  amoled: boolean;
  onAmoledChange: (value: boolean) => void;
  textScale: TextScaleOption;
  onTextScaleChange: (value: TextScaleOption) => void;
  density: ListDensityOption;
  onDensityChange: (value: ListDensityOption) => void;
  showAvatars: boolean;
  onShowAvatarsChange: (value: boolean) => void;
  useAddressBookPhotos: boolean;
  onUseAddressBookPhotosChange: (value: boolean) => void;
  showCategories: boolean;
  onShowCategoriesChange: (value: boolean) => void;
  previewLines: 1 | 2;
  onPreviewLinesChange: (value: 1 | 2) => void;
  /**
   * Round 74 — the phone's OWN profile, synced from the hub
   * (the phone is the source of truth; the frame replaces it
   * wholesale). The profile section at the top of Settings
   * renders it; an edit writes back through
   * [onOwnProfileChange] — optimistically, with a revert if
   * the phone refuses. `avatarBase64` is the 96 px thumbnail
   * (or null to leave the avatar unchanged — there is no
   * "clear avatar" in this frame, so the section has no remove
   * button today).
   */
  ownProfile: OwnProfile;
  onOwnProfileChange: (
    displayName: string | null,
    avatarBase64: string | null,
  ) => void;
  signature: string;
  onSignatureChange: (value: string) => void;
  /** Round 62, item 10 — the delayed-sending hold, in seconds. */
  delayedSendSeconds: DelayedSendSeconds;
  onDelayedSendSecondsChange: (value: DelayedSendSeconds) => void;
  /** Round 71, item 20 — voice compatibility mode: record voice
   * in AMR-NB (narrowband) instead of the wideband AMR-WB default. */
  voiceCompatMode: boolean;
  onVoiceCompatModeChange: (value: boolean) => void;
  /** Round 71, item 20 — limit voice message length: auto-stop
   * recordings at the MMS size limit instead of no limit. */
  voiceLimitLength: boolean;
  onVoiceLimitLengthChange: (value: boolean) => void;
  /**
   * GAP 12-desktop — the phone's Encryption toggles, synced from
   * the hub (the phone is the source of truth; the desktop shows
   * the phone's values). Tapping a toggle writes it back to the
   * phone — optimistically, with a revert if the phone refuses.
   * All four are send-only. The auto-discover toggle is the hub's
   * own toggle; the desktop does not probe.
   */
  encryptionSettings: EncryptionSettings;
  onToggleEncryptionSetting: (setting: EncryptionSettingKey) => void;
  notificationsEnabled: boolean;
  onNotificationsEnabledChange: (value: boolean) => void;
  previewMode: PreviewModeOption;
  onPreviewModeChange: (value: PreviewModeOption) => void;
  /** Round 53: where an address opens (see `smartActions.ts`). */
  mapsProvider: MapsProvider;
  onMapsProviderChange: (value: MapsProvider) => void;
  mutedCategories: MessageCategory[];
  onToggleMutedCategory: (category: MessageCategory) => void;
  connection: ConnectionStatus;
  onConnectionChange: (status: ConnectionStatus) => void;
  /**
   * True after the user deliberately disconnected (the Disconnect
   * button): the QR auto-link loop stays off until they reconnect
   * manually or restart — otherwise opening Linked devices would undo
   * the disconnect on its own (the section mounts with the QR open
   * whenever disconnected). First-time pairing never sets this:
   * there is no connection to disconnect from yet.
   */
  autoConnectSuppressed: boolean;
  /** The user deliberately disconnected — App suppresses auto-connect. */
  onUserDisconnect: () => void;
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
  /** Forget the linked phone: disconnect, delete its pin, wipe the cache. */
  onForget: () => void;
  /** A backup restore landed — App reloads the lists from the cache. */
  onBackupRestored?: () => void;
  onBack: () => void;
  /**
   * Open straight into a sub-screen instead of the landing (the
   * Connection lost banner opens Linked devices). Read once, at
   * mount — leaving Settings unmounts the view, so a later open
   * starts from whatever the caller passes then.
   */
  initialSection?: SettingsSectionId | null;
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
 * Round 74 — the own-profile section at the top of Settings
 * (the desktop half of mobile's `ProfileSection`): the 96 px
 * avatar with a camera badge to change it, the editable display
 * name under it, the phone number below — the same layout as
 * the mobile Details screen, adapted to desktop CSS.
 *
 * The avatar pick resizes on the desktop: the picked file is
 * read, decoded, center-cropped square and downscaled to the
 * 96 px thumbnail (JPEG, quality 0.7) before it ever leaves —
 * the full-size image never goes to the phone (the phone stores
 * the thumbnail as both its files). A file that does not decode
 * as an image fails soft with an inline error, never a crash.
 * The name saves on blur / Enter, capped at 50 chars (the
 * phone's cap — longer input is cut, not rejected). Typing never
 * writes: each write would push the profile to every encrypted
 * peer. There is no remove-avatar button: `set_profile` carries
 * no "clear avatar" (see `OwnProfile` in `types.ts`) — clearing
 * rides the phone's Settings today.
 */
function OwnProfileSection({
  profile,
  onChange,
}: {
  profile: OwnProfile;
  onChange: (displayName: string | null, avatarBase64: string | null) => void;
}) {
  const [name, setName] = useState(profile.displayName ?? "");
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  // The phone's frame is the source of truth: when it lands (a
  // change made on the phone, or the revert after a refusal) the
  // field follows it — except while the user is mid-edit, where
  // clobbering the text would eat keystrokes.
  const editingRef = useRef(false);
  useEffect(() => {
    if (editingRef.current) return;
    setName(profile.displayName ?? "");
  }, [profile.displayName]);

  const saveName = () => {
    editingRef.current = false;
    const trimmed = name.trim().slice(0, 50);
    if (trimmed !== (profile.displayName ?? "")) {
      onChange(trimmed === "" ? null : trimmed, null);
    } else {
      // No change — still resync the field (a refused edit's
      // revert lands through the prop, but a no-op blur after a
      // mid-edit keeps the trimmed text).
      setName(profile.displayName ?? "");
    }
  };

  const pickAvatar = async () => {
    if (picking) return;
    setPicking(true);
    setAvatarError(null);
    try {
      const path = await open({
        multiple: false,
        filters: [
          {
            name: "Images",
            extensions: ["png", "jpg", "jpeg", "webp", "gif"],
          },
        ],
      });
      if (typeof path !== "string" || path === "") return;
      const bytes = await readFile(path);
      const blob = new Blob([bytes as BlobPart]);
      const url = URL.createObjectURL(blob);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = () =>
            reject(new Error("That image couldn't be used — try another one."));
          image.src = url;
        });
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        if (side === 0) throw new Error("That image couldn't be used — try another one.");
        const canvas = document.createElement("canvas");
        canvas.width = 96;
        canvas.height = 96;
        const ctx = canvas.getContext("2d");
        if (ctx === null) throw new Error("That image couldn't be used — try another one.");
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, 96, 96);
        const thumbBlob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, "image/jpeg", 0.7),
        );
        if (thumbBlob === null) {
          throw new Error("That image couldn't be used — try another one.");
        }
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const dataUrl = reader.result as string;
            resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
          };
          reader.onerror = () =>
            reject(new Error("That image couldn't be used — try another one."));
          reader.readAsDataURL(thumbBlob);
        });
        if (base64.length > 12000) {
          throw new Error("That image couldn't be used — try another one.");
        }
        onChange(profile.displayName, base64);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      // A cancelled picker resolves null (handled above, no
      // error); anything else is a bad file or a failed read —
      // fail soft with the inline message, never a crash.
      if (err instanceof Error) {
        setAvatarError(err.message);
      } else {
        setAvatarError("That image couldn't be used — try another one.");
      }
    } finally {
      setPicking(false);
    }
  };

  const title = profile.displayName?.trim()
    ? profile.displayName
    : (profile.phoneNumber ?? "Your profile");
  return (
    <div className="settings-profile">
      <div className="settings-profile-avatar-wrap">
        <Avatar
          title={title}
          size={96}
          photoSrc={peerAvatarSrc(profile)}
          photoVersion={profile.updatedAtMs || null}
        />
        <button
          type="button"
          className="settings-profile-camera"
          onClick={() => void pickAvatar()}
          disabled={picking}
          aria-label="Change profile photo"
          title="Change profile photo"
        >
          <CameraIcon size={16} />
        </button>
      </div>
      <input
        type="text"
        className="settings-text-input settings-profile-name"
        value={name}
        placeholder="Your display name"
        maxLength={50}
        aria-label="Your display name"
        onFocus={() => {
          editingRef.current = true;
        }}
        onChange={(e) => setName(e.target.value)}
        onBlur={saveName}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
      />
      {profile.phoneNumber !== null && profile.phoneNumber !== "" && (
        <span className="settings-profile-number">
          {formatPhoneNumberForDisplay(profile.phoneNumber)}
        </span>
      )}
      {avatarError !== null && (
        <span className="settings-error-note settings-profile-error">
          {avatarError}
        </span>
      )}
    </div>
  );
}

/**
 * Settings in the grouped style of the mobile app, carrying over the
 * mobile settings that work on desktop. A landing screen lists the
 * sections (see `src/lib/settingsSections.ts`); tapping one opens a
 * sub-screen with that section's rows, and the sub-screen's back arrow
 * returns to the landing. Labels and subtitles reuse mobile's wording
 * where it fits. Everything here is real persisted state — desktop
 * notifications work (device-confirmed), arriving with phone sync, so
 * the notification rows take effect once a phone is linked.
 */
export function SettingsView({
  theme,
  onThemeChange,
  accent,
  onAccentChange,
  amoled,
  onAmoledChange,
  textScale,
  onTextScaleChange,
  density,
  onDensityChange,
  showAvatars,
  onShowAvatarsChange,
  useAddressBookPhotos,
  onUseAddressBookPhotosChange,
  showCategories,
  onShowCategoriesChange,
  previewLines,
  onPreviewLinesChange,
  ownProfile,
  onOwnProfileChange,
  signature,
  onSignatureChange,
  delayedSendSeconds,
  onDelayedSendSecondsChange,
  voiceCompatMode,
  onVoiceCompatModeChange,
  voiceLimitLength,
  onVoiceLimitLengthChange,
  encryptionSettings,
  onToggleEncryptionSetting,
  notificationsEnabled,
  onNotificationsEnabledChange,
  previewMode,
  onPreviewModeChange,
  mapsProvider,
  onMapsProviderChange,
  mutedCategories,
  onToggleMutedCategory,
  connection,
  onConnectionChange,
  autoConnectSuppressed,
  onUserDisconnect,
  contactsAvailable,
  contactsError,
  onRetryContacts,
  onResync,
  onForget,
  onBackupRestored,
  onBack,
  initialSection,
}: SettingsViewProps) {
  // null = the landing; otherwise the open sub-screen. Leaving Settings
  // unmounts the view, so coming back always lands on the landing —
  // unless the caller asked for a section (see `initialSection`).
  const [section, setSection] = useState<SettingsSectionId | null>(
    initialSection ?? null,
  );
  // Invite friends: true while the row shows its "Copied" confirmation.
  const [inviteCopied, setInviteCopied] = useState(false);
  const inviteCopyTimerRef = useRef<number | null>(null);

  // Copies the invite text and flips the row's subtitle to "Copied"
  // for a beat (desktop has no toast; the row itself is the
  // confirmation, like the OTP "Copy code" pill in ThreadView).
  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(INVITE_TEXT);
    } catch {
      // Clipboard API unavailable — fall back to the execCommand
      // path, same as the OTP copy in ThreadView.
      const area = document.createElement("textarea");
      area.value = INVITE_TEXT;
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
    }
    setInviteCopied(true);
    if (inviteCopyTimerRef.current !== null) {
      window.clearTimeout(inviteCopyTimerRef.current);
    }
    inviteCopyTimerRef.current = window.setTimeout(
      () => setInviteCopied(false),
      1500,
    );
  };

  // Support: hands the mailto: link to the system's default mail app
  // via the external-open command (round 57) — the opener plugin's
  // xdg-open inherits the AppImage environment and the mail app
  // never appears. Outside the desktop app the browser handles the
  // mailto: itself. A failure is logged (message only — never the
  // address) instead of swallowed, so the diagnostics log shows why.
  const openSupportEmail = () => {
    if (isTauri()) {
      void openExternalUrl(SUPPORT_MAILTO).catch((err: unknown) => {
        diag("error", `support email failed: ${formatErrorForLog(err)}`);
      });
    } else {
      window.location.href = SUPPORT_MAILTO;
    }
  };

  return (
    <div className="settings-view">
      <header className="settings-header">
        <button
          type="button"
          className="icon-button"
          onClick={section === null ? onBack : () => setSection(null)}
          aria-label={section === null ? "Back to chats" : "Back to settings"}
        >
          <ArrowBackIcon size={22} />
        </button>
        <h2>{section === null ? "Settings" : settingsSectionTitle(section)}</h2>
      </header>

      <div className="settings-body">
        {/* The scroller is the full panel width so the wheel works over
            the side margins too; this inner column keeps the 720px
            centred layout. */}
        <div className="settings-body-inner">
        {section === null ? (
          <>
            {/* Round 74 — the own profile, above the section list:
                the phone's profile, synced from the hub. */}
            <OwnProfileSection profile={ownProfile} onChange={onOwnProfileChange} />
            <div className="settings-card">
            {SETTINGS_SECTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="settings-row settings-nav-row"
                onClick={() => setSection(item.id)}
              >
                <span className="settings-row-text">
                  <span className="settings-row-title">{item.title}</span>
                </span>
                <ChevronRightIcon size={20} className="settings-nav-chevron" />
              </button>
            ))}
            {/* Invite friends: the bottom row of the Settings screen.
                Not a section — it copies the invite text instead of
                opening a sub-screen, so it has no chevron; the
                subtitle flips to the "Copied" confirmation. */}
            <button
              type="button"
              className="settings-row settings-nav-row"
              onClick={() => void copyInvite()}
              aria-label="Invite your friends — copy invite text"
            >
              <span className="settings-row-text">
                <span className="settings-row-title">Invite your friends</span>
                <span className="settings-row-subtitle">
                  {inviteCopied
                    ? "Copied to clipboard"
                    : "Copy an invite message to share Relay"}
                </span>
              </span>
            </button>
          </div>
          </>
        ) : section === "linked-devices" ? (
          <LinkedDevicesSection
            connection={connection}
            onConnectionChange={onConnectionChange}
            autoConnectSuppressed={autoConnectSuppressed}
            onUserDisconnect={onUserDisconnect}
            contactsAvailable={contactsAvailable}
            contactsError={contactsError}
            onRetryContacts={onRetryContacts}
            onResync={onResync}
            onForget={onForget}
          />
        ) : section === "appearance" ? (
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
              title="Accent color"
              subtitle="Buttons, bubbles and highlights"
              control={
                <div className="accent-swatches">
                  {ACCENT_PRESETS.map((preset) => {
                    // The default accent is stored as null, so the
                    // Relay-blue preset reads as selected when unset.
                    const selected =
                      accent === preset ||
                      (accent === null && preset === DEFAULT_ACCENT);
                    return (
                      <button
                        key={preset}
                        type="button"
                        className={`accent-swatch${selected ? " selected" : ""}`}
                        style={{ backgroundColor: preset }}
                        aria-label={`Accent color ${preset}`}
                        aria-pressed={selected}
                        onClick={() =>
                          // Tapping the default-blue preset clears the
                          // stored value; the visible result is identical.
                          onAccentChange(
                            preset === DEFAULT_ACCENT ? null : preset,
                          )
                        }
                      />
                    );
                  })}
                  {/* Round 71, item 14 — gradient accents: the swatch
                      shows the gradient; picking one stores
                      `gradient:<id>`. Brand surfaces take the top
                      color (deriveAccentVars); threads without an
                      override shade their own bubbles with it. */}
                  {GRADIENT_PRESETS.map((gradient) => {
                    const value = gradientValue(gradient.id);
                    return (
                      <button
                        key={value}
                        type="button"
                        className={`accent-swatch${accent === value ? " selected" : ""}`}
                        style={{
                          background: `linear-gradient(180deg, ${gradient.top}, ${gradient.bottom})`,
                        }}
                        aria-label={`Accent gradient ${gradient.name}`}
                        aria-pressed={accent === value}
                        onClick={() => onAccentChange(value)}
                      />
                    );
                  })}
                  <input
                    type="color"
                    className="accent-custom"
                    aria-label="Custom accent color"
                    // A gradient accent shows its top color here (a
                    // color input only takes a hex); picking a custom
                    // color replaces the gradient with the solid.
                    value={
                      accent === null
                        ? DEFAULT_ACCENT
                        : (parseGradientValue(accent)?.top ??
                          parseAccentColor(accent) ??
                          DEFAULT_ACCENT)
                    }
                    onChange={(e) => {
                      const parsed = parseAccentColor(e.target.value);
                      onAccentChange(
                        parsed === DEFAULT_ACCENT ? null : parsed,
                      );
                    }}
                  />
                </div>
              }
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
            {/* The conversation-list display options live here too (they
                are list-display options, like text size and density);
                the signature moved to Sending. */}
            <CardLabel>Conversation list</CardLabel>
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
              title="Use address book photos"
              subtitle="Display contact photos from your address book if available"
              control={
                <SwitchControl
                  checked={useAddressBookPhotos}
                  label="Use address book photos"
                  onToggle={() =>
                    onUseAddressBookPhotosChange(!useAddressBookPhotos)
                  }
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
            {/* Round 53 — where an address in a message opens. The
                choice drives every directions open from a message —
                the pill and the address tap. */}
            <CardLabel>Maps</CardLabel>
            <SelectRow
              title="Maps app"
              subtitle={
                MAPS_PROVIDER_OPTIONS.find((o) => o.value === mapsProvider)
                  ?.subtitle
              }
              value={mapsProvider}
              options={MAPS_PROVIDER_OPTIONS}
              onChange={onMapsProviderChange}
            />
          </div>
        ) : section === "sending" ? (
          <div className="settings-card">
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
            {/* Round 62, item 10 — delayed sending: hold a text
                message before it goes, so it can be cancelled from
                the thread. The hold is a local timer; the pending
                rows live in the desktop SQLite store, so a restart
                mid-delay never loses the message. */}
            <SelectRow
              title="Delayed sending"
              subtitle="Hold text messages before sending, so you can cancel them from the thread. Media sends go at once."
              value={String(delayedSendSeconds)}
              options={DELAYED_SEND_SECONDS_OPTIONS.map((seconds) => ({
                value: String(seconds),
                label: delayedSendSecondsLabel(seconds),
              }))}
              onChange={(value) =>
                onDelayedSendSecondsChange(
                  parseDelayedSendSeconds(Number(value)),
                )
              }
            />
            {/* Round 71, item 20 — voice recording: wideband by
                default, with a compatibility switch and a length
                limit, both local to this device (the phone has its
                own matching toggles). */}
            <CardLabel>Voice messages</CardLabel>
            <SettingRow
              title="Voice compatibility mode"
              subtitle="Record voice messages in the older format (AMR-NB) for carriers that reject wideband audio. Off records in wideband (AMR-WB), which sounds clearer."
              control={
                <SwitchControl
                  checked={voiceCompatMode}
                  label="Voice compatibility mode"
                  onToggle={() => onVoiceCompatModeChange(!voiceCompatMode)}
                />
              }
            />
            <SettingRow
              title="Limit voice message length"
              subtitle="Stop voice recordings at the MMS size limit (about 2½ minutes). Off records without a limit — a clip over the limit can't be sent."
              control={
                <SwitchControl
                  checked={voiceLimitLength}
                  label="Limit voice message length"
                  onToggle={() => onVoiceLimitLengthChange(!voiceLimitLength)}
                />
              }
            />
          </div>
        ) : section === "encryption" ? (
          <>
            <p className="settings-group-note">
              These are your phone&apos;s encryption settings, synced
              from the hub — tapping one changes it on your phone too.
              They only control what your phone sends; they don&apos;t
              change what you receive.
            </p>
            <div className="settings-card">
              <SettingRow
                title="Find Relay contacts automatically"
                subtitle="Your phone probes new contacts to see if they have Relay, so chats can encrypt automatically. This is your phone's toggle — this desktop doesn't probe."
                control={
                  <SwitchControl
                    checked={encryptionSettings.autoDiscoverRelayContacts}
                    label="Find Relay contacts automatically"
                    onToggle={() =>
                      onToggleEncryptionSetting("auto_discover_relay_contacts")
                    }
                  />
                }
              />
              <SettingRow
                title="Typing indicators"
                subtitle="Let your contacts see when you're typing. Off stops your phone sending them."
                control={
                  <SwitchControl
                    checked={encryptionSettings.typingIndicators}
                    label="Typing indicators"
                    onToggle={() =>
                      onToggleEncryptionSetting("typing_indicators")
                    }
                  />
                }
              />
              <SettingRow
                title="Presence indicators"
                subtitle="Let your contacts see when you're viewing a thread. Off stops your phone sending them."
                control={
                  <SwitchControl
                    checked={encryptionSettings.presenceIndicators}
                    label="Presence indicators"
                    onToggle={() =>
                      onToggleEncryptionSetting("presence_indicators")
                    }
                  />
                }
              />
              <SettingRow
                title="Read receipts"
                subtitle="Let your contacts see when you've read their messages. Off stops your phone sending receipts — you'll still see theirs."
                control={
                  <SwitchControl
                    checked={encryptionSettings.readReceipts}
                    label="Read receipts"
                    onToggle={() =>
                      onToggleEncryptionSetting("read_receipts")
                    }
                  />
                }
              />
            </div>
          </>
        ) : section === "notifications" ? (
          <>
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
          </>
        ) : section === "backup" ? (
          <BackupSection onBackupRestored={onBackupRestored} />
        ) : section === "about" ? (
          <div className="settings-card">
            <SettingRow title="Relay Desktop" subtitle="Version 1.0.0" />
            <SettingRow title="License" subtitle="Proprietary — © 2026 Relay. All rights reserved." />
            <SettingRow
              title="Privacy"
              subtitle="No ads, no trackers, no analytics, no Google services"
            />
            {/* Support: a tappable row (the other About rows are
                display-only) — opens the mail app with a message to
                the support address. No chevron: it leaves the app
                instead of opening a sub-screen. */}
            <button
              type="button"
              className="settings-row settings-nav-row"
              onClick={openSupportEmail}
              aria-label={`Email support at ${SUPPORT_EMAIL}`}
            >
              <span className="settings-row-text">
                <span className="settings-row-title">Support</span>
                <span className="settings-row-subtitle">{SUPPORT_EMAIL}</span>
              </span>
            </button>
          </div>
        ) : section === "advanced" ? (
          <>
            <CallAudioSection />
            <TestCallAudioSection />
            <ErrorLogSection />
          </>
        ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Call audio devices: the same mic/speaker store the call popup's
 * device picker uses, so a pick in either place shows in the other.
 * The pick is UI-only for now — nothing routes audio yet — but it
 * already persists, so the choice survives to the live-audio round.
 * Outside the desktop app there are no devices to list and both
 * rows offer only "System default".
 */
function CallAudioSection() {
  const { devices, loading } = useAudioDevices();
  const selection = useCallDeviceSelection();
  return (
    <section className="settings-group">
      <div className="settings-card">
        <CardLabel>Audio devices</CardLabel>
        <SelectRow
          title="Microphone"
          subtitle={
            loading
              ? "Loading devices…"
              : !isTauri()
                ? "Audio devices are listed in the desktop app."
                : undefined
          }
          value={selection.micId}
          options={audioDeviceOptions(devices.inputs, selection.micId)}
          onChange={setSelectedMic}
        />
        <SelectRow
          title="Speakers"
          value={selection.speakerId}
          options={audioDeviceOptions(
            devices.outputs,
            selection.speakerId,
          )}
          onChange={setSelectedSpeaker}
        />
      </div>
    </section>
  );
}

/**
 * Test call audio: a speaker beep and a live mic level meter, so
 * the user can tell which PC device is which for calls. Both
 * tests use the mic/speaker picked in the section above (the same
 * store the call popup's picker uses) — the pick at press time,
 * and a pick changed mid-test restarts the meter on the new mic.
 * Leaving the section stops a running mic test (the mic is
 * released); a test that dies by itself (unplugged device) shows
 * the reason instead of a frozen meter. Outside the desktop app
 * the buttons are disabled — there is no bridge to test through.
 */
function TestCallAudioSection() {
  const { devices } = useAudioDevices();
  const selection = useCallDeviceSelection();
  const [speakerPlaying, setSpeakerPlaying] = useState(false);
  const [speakerError, setSpeakerError] = useState<string | null>(null);
  const [micTesting, setMicTesting] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);
  // Mirrors `micTesting` for the async restart below — state alone
  // would go stale inside the stop/start sequence.
  const micTestingRef = useRef(false);
  const speakerTimerRef = useRef<number | null>(null);

  const setTesting = (value: boolean) => {
    micTestingRef.current = value;
    setMicTesting(value);
  };

  // Subscribe to the meter events once, on mount. Leaving the
  // section unsubscribes and stops a running test (the mic is
  // released); the stop is a no-op when no test is running.
  useEffect(() => {
    let cancelled = false;
    const unlistens: (() => void)[] = [];
    void onMicTestLevel((level) => {
      if (!cancelled) setMicLevel(level);
    }).then((unlisten) => {
      if (cancelled) unlisten();
      else unlistens.push(unlisten);
    });
    void onMicTestEnded((reason) => {
      if (cancelled) return;
      setTesting(false);
      setMicLevel(0);
      setMicError(reason);
    }).then((unlisten) => {
      if (cancelled) unlisten();
      else unlistens.push(unlisten);
    });
    return () => {
      cancelled = true;
      for (const unlisten of unlistens) unlisten();
      void stopMicTest();
    };
  }, []);

  // Clear the speaker re-enable timer on unmount.
  useEffect(() => {
    return () => {
      if (speakerTimerRef.current !== null) {
        window.clearTimeout(speakerTimerRef.current);
      }
    };
  }, []);

  // The mic pick changed mid-test — restart the meter on the new
  // mic, so the bar always shows the picked device. The ref guard
  // keeps a Stop pressed during the restart from leaving a test
  // running with the button showing "Test microphone".
  useEffect(() => {
    if (!micTesting) return;
    let cancelled = false;
    void (async () => {
      await stopMicTest();
      if (cancelled || !micTestingRef.current) return;
      try {
        await startMicTest(selection.micId);
      } catch (error) {
        if (cancelled || !micTestingRef.current) return;
        setTesting(false);
        setMicLevel(0);
        setMicError(testErrorMessage(error));
      }
    })();
    return () => {
      cancelled = true;
    };
    // Only the pick restarts the test — `micTesting` flipping true
    // on Start must not trigger a second start.
  }, [selection.micId]);

  const playSpeakerTest = () => {
    setSpeakerError(null);
    setSpeakerPlaying(true);
    void testSpeaker(selection.speakerId)
      .then(() => {
        // The invoke resolves once the beep STARTS playing — the
        // button re-enables shortly after the beep ends.
        speakerTimerRef.current = window.setTimeout(
          () => setSpeakerPlaying(false),
          SPEAKER_TEST_BEEP_MS + 200,
        );
      })
      .catch((error: unknown) => {
        setSpeakerPlaying(false);
        setSpeakerError(testErrorMessage(error));
      });
  };

  const startMic = () => {
    setMicError(null);
    setMicLevel(0);
    void startMicTest(selection.micId)
      .then(() => setTesting(true))
      .catch((error: unknown) => {
        setMicError(testErrorMessage(error));
      });
  };

  const stopMic = () => {
    setTesting(false);
    setMicLevel(0);
    void stopMicTest();
  };

  const speakerLabel = testDeviceLabel(devices.outputs, selection.speakerId);
  const micLabel = testDeviceLabel(devices.inputs, selection.micId);
  const inApp = isTauri();

  return (
    <section className="settings-group">
      <div className="settings-card">
        <CardLabel>Test call audio</CardLabel>
        <p className="settings-group-note">
          Tests use the microphone and speakers picked above.
        </p>
        <div className="settings-row">
          <div className="settings-row-text">
            <span className="settings-row-title">Speakers</span>
            <span className="settings-row-subtitle">
              Plays a short beep on {speakerLabel}.
            </span>
          </div>
          <button
            type="button"
            className="audio-test-button"
            onClick={playSpeakerTest}
            disabled={!inApp || speakerPlaying}
          >
            {speakerPlaying ? "Playing…" : "Test speaker"}
          </button>
        </div>
        {speakerError !== null && (
          <p className="audio-test-error">{speakerError}</p>
        )}
        <div className="settings-row">
          <div className="settings-row-text">
            <span className="settings-row-title">Microphone</span>
            <span className="settings-row-subtitle">
              {micTesting
                ? `Talk — the bar shows your level on ${micLabel}.`
                : `Shows a live level meter for ${micLabel}.`}
            </span>
          </div>
          <button
            type="button"
            className="audio-test-button"
            onClick={micTesting ? stopMic : startMic}
            disabled={!inApp}
          >
            {micTesting ? "Stop" : "Test microphone"}
          </button>
        </div>
        {micTesting && (
          <div className="settings-row audio-test-meter-row">
            <div
              className="audio-test-meter"
              role="meter"
              aria-label="Microphone level"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(micLevel * 100)}
            >
              <div
                className="audio-test-meter-fill"
                style={{ width: `${Math.round(micLevel * 100)}%` }}
              />
            </div>
            <span className="audio-test-meter-label">
              {micLevelLabel(micLevel)}
            </span>
          </div>
        )}
        {micError !== null && (
          <p className="audio-test-error">{micError}</p>
        )}
      </div>
    </section>
  );
}

/**
 * A Tauri invoke rejection as a displayable sentence: Rust
 * `Err(String)` arrives as a plain string, a bridge failure as an
 * Error, anything else as the fallback.
 */
function testErrorMessage(error: unknown): string {
  if (typeof error === "string" && error.length > 0) return error;
  if (error instanceof Error && error.message.length > 0)
    return error.message;
  return "Something went wrong — please try again.";
}

/**
 * Error log: a permanent, user-facing troubleshooting aid. The log
 * lives in a file on this computer only — nothing is sent anywhere.
 * If the app crashes or misbehaves, the user copies it here and sends
 * it to us. The toggle stops the logging; the section stays visible
 * so it can be turned back on. Copy and Clear are the whole point of
 * the section — a log the user can't send us is no help.
 */
function ErrorLogSection() {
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
      {/* No <h3> here: the sub-screen header already says "Advanced". */}
      <div className="settings-card">
        <SettingRow
          title="Error log"
          subtitle="If the app crashes or misbehaves, copy this log and send it to us. Stays on this computer — nothing is sent anywhere."
          control={
            <SwitchControl
              checked={logEnabled}
              label="Error log"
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
                  ? "No errors logged yet."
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

/**
 * Settings → Backup (round 50): encrypted export + restore of
 * messages (.smsbk) and notes (.notebk) in the phone's exact file
 * formats, so a backup made on one device restores on the other.
 * The passphrase is never stored or logged — it only exists in this
 * component's state for the one operation, then is cleared.
 *
 * Restored rows stay on this computer only (they are never pushed to
 * the phone), and Re-sync / forget-the-phone removes them — the
 * backup file is the archive, so keep it. See `src/lib/backup.ts`
 * for the restore semantics in full.
 */
function BackupSection({
  onBackupRestored,
}: {
  onBackupRestored?: () => void;
}) {
  const [prompt, setPrompt] = useState<{
    kind: "sms" | "notes";
    mode: "export" | "restore";
    filePath?: string;
  } | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const closePrompt = () => {
    setPrompt(null);
    setPassphrase("");
    setConfirmPassphrase("");
  };

  const runExport = async (kind: "sms" | "notes", pw: string) => {
    const label = kind === "sms" ? "messages" : "notes";
    setBusy(`Exporting ${label}…`);
    setError(null);
    setResult(null);
    try {
      const stamp = new Date().toISOString().slice(0, 10);
      const ext = kind === "sms" ? "smsbk" : "notebk";
      const path = await save({
        defaultPath: `relay-${label}-${stamp}.${ext}`,
        filters: [{ name: `Relay ${label} backup`, extensions: [ext] }],
      });
      if (path === null) return; // Cancelled — nothing to do.
      if (kind === "sms") {
        const res = await exportSmsBackup(path, pw);
        const skippedNote =
          res.skippedMessages > 0
            ? ` (${res.skippedMessages} unconfirmed sends skipped — the phone syncs them as real messages)`
            : "";
        setResult(
          `Exported ${res.conversations} conversations and ${res.messages} messages${skippedNote}.`,
        );
      } else {
        const res = await exportNotesBackup(path, pw);
        setResult(
          `Exported ${res.notes} notes, ${res.messages} entries and ${res.attachments} attachments.`,
        );
      }
    } catch (err) {
      setError(userFacingBackupError(err));
    } finally {
      setBusy(null);
    }
  };

  const runRestore = async (kind: "sms" | "notes", filePath: string, pw: string) => {
    const label = kind === "sms" ? "messages" : "notes";
    setBusy(`Restoring ${label}…`);
    setError(null);
    setResult(null);
    try {
      if (kind === "sms") {
        const res = await restoreSmsBackup(filePath, pw);
        const already = res.conversationsReused + res.messagesSkipped;
        const alreadyNote =
          already > 0 ? ` (${already} already here)` : "";
        const attachmentsNote =
          res.messagesWithoutAttachments > 0
            ? ` ${res.messagesWithoutAttachments} of them arrived without attachments — .smsbk carries no attachment bytes.`
            : "";
        const foreignNote = res.foreignIds
          ? " This backup came from another phone, so its conversations stay separate and local-only."
          : "";
        setResult(
          `Restored ${res.conversationsCreated} new conversations and ${res.messagesImported} messages${alreadyNote}.${attachmentsNote}${foreignNote}`,
        );
      } else {
        const res = await restoreNotesBackup(filePath, pw);
        const already = res.notesReused + res.messagesSkipped;
        const alreadyNote =
          already > 0 ? ` (${already} already here)` : "";
        setResult(
          `Restored ${res.notesCreated} new notes, ${res.messagesImported} entries and ${res.attachmentsImported} attachments${alreadyNote}.`,
        );
      }
      onBackupRestored?.();
    } catch (err) {
      setError(userFacingBackupError(err));
    } finally {
      setBusy(null);
    }
  };

  const startExport = (kind: "sms" | "notes") => {
    setPrompt({ kind, mode: "export" });
  };

  const startRestore = async (kind: "sms" | "notes") => {
    const ext = kind === "sms" ? "smsbk" : "notebk";
    const label = kind === "sms" ? "messages" : "notes";
    const file = await open({
      multiple: false,
      filters: [{ name: `Relay ${label} backup`, extensions: [ext] }],
    });
    if (typeof file === "string") {
      setPrompt({ kind, mode: "restore", filePath: file });
    }
  };

  const confirmPrompt = () => {
    if (prompt === null) return;
    const pw = passphrase;
    const current = prompt;
    closePrompt();
    if (current.mode === "export") {
      void runExport(current.kind, pw);
    } else if (current.filePath !== undefined) {
      void runRestore(current.kind, current.filePath, pw);
    }
  };

  const passphraseMismatch =
    prompt !== null &&
    prompt.mode === "export" &&
    confirmPassphrase.length > 0 &&
    passphrase !== confirmPassphrase;
  const confirmDisabled =
    prompt === null ||
    passphrase.length === 0 ||
    (prompt.mode === "export" && passphrase !== confirmPassphrase);

  return (
    <section className="settings-group">
      <p className="settings-group-note">
        Backups use the same encrypted files as your phone (.smsbk and
        .notebk) — a backup made here restores on the phone, and vice
        versa. Restored items stay on this computer only and are never
        pushed to the phone; Re-sync or forgetting the phone removes
        them, so keep the backup file.
      </p>
      <div className="settings-card">
        <CardLabel>Messages</CardLabel>
        <button
          type="button"
          className="settings-row settings-nav-row"
          onClick={() => startExport("sms")}
          disabled={busy !== null}
          aria-label="Export messages to a .smsbk backup file"
        >
          <span className="settings-row-text">
            <span className="settings-row-title">Export messages</span>
            <span className="settings-row-subtitle">
              Save all conversations as an encrypted .smsbk file
            </span>
          </span>
        </button>
        <button
          type="button"
          className="settings-row settings-nav-row"
          onClick={() => void startRestore("sms")}
          disabled={busy !== null}
          aria-label="Restore messages from a .smsbk backup file"
        >
          <span className="settings-row-text">
            <span className="settings-row-title">Restore messages</span>
            <span className="settings-row-subtitle">
              Import conversations from an encrypted .smsbk file
            </span>
          </span>
        </button>
        <CardLabel>Notes</CardLabel>
        <button
          type="button"
          className="settings-row settings-nav-row"
          onClick={() => startExport("notes")}
          disabled={busy !== null}
          aria-label="Export notes to a .notebk backup file"
        >
          <span className="settings-row-text">
            <span className="settings-row-title">Export notes</span>
            <span className="settings-row-subtitle">
              Save all notes as an encrypted .notebk file
            </span>
          </span>
        </button>
        <button
          type="button"
          className="settings-row settings-nav-row"
          onClick={() => void startRestore("notes")}
          disabled={busy !== null}
          aria-label="Restore notes from a .notebk backup file"
        >
          <span className="settings-row-text">
            <span className="settings-row-title">Restore notes</span>
            <span className="settings-row-subtitle">
              Import notes from an encrypted .notebk file
            </span>
          </span>
        </button>
      </div>
      {busy !== null && (
        <p className="settings-group-note" role="status">
          {busy}
        </p>
      )}
      {result !== null && (
        <p className="settings-group-note" role="status">
          {result}
        </p>
      )}
      {error !== null && (
        <p className="settings-group-note settings-error-note" role="alert">
          {error}
        </p>
      )}
      {prompt !== null && (
        <Dialog
          title={
            prompt.mode === "export"
              ? `Export ${prompt.kind === "sms" ? "messages" : "notes"}`
              : `Restore ${prompt.kind === "sms" ? "messages" : "notes"}`
          }
          confirmLabel={prompt.mode === "export" ? "Export" : "Restore"}
          confirmDisabled={confirmDisabled}
          onConfirm={confirmPrompt}
          onClose={closePrompt}
        >
          <p className="dialog-body">
            {prompt.mode === "export"
              ? "Choose a passphrase for this backup. You will need it to restore — it is never stored anywhere."
              : "Enter the passphrase this backup was exported with."}
          </p>
          <label className="settings-dialog-label">
            Passphrase
            <input
              className="settings-text-input"
              type="password"
              value={passphrase}
              autoComplete="off"
              autoFocus
              aria-label="Backup passphrase"
              onChange={(e) => setPassphrase(e.currentTarget.value)}
            />
          </label>
          {prompt.mode === "export" && (
            <label className="settings-dialog-label">
              Confirm passphrase
              <input
                className="settings-text-input"
                type="password"
                value={confirmPassphrase}
                autoComplete="off"
                aria-label="Confirm backup passphrase"
                onChange={(e) => setConfirmPassphrase(e.currentTarget.value)}
              />
            </label>
          )}
          {passphraseMismatch && (
            <p className="dialog-body settings-error-note">
              The passphrases do not match.
            </p>
          )}
        </Dialog>
      )}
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
  icon,
}: {
  title: string;
  subtitle?: string;
  control?: React.ReactNode;
  icon?: React.ReactNode;
}) {
  return (
    <div className="settings-row">
      {icon && (
        <span
          style={{
            display: "flex",
            flexShrink: 0,
            color: "var(--on-surface-variant)",
          }}
        >
          {icon}
        </span>
      )}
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
  autoConnectSuppressed,
  onUserDisconnect,
  contactsAvailable,
  contactsError,
  onRetryContacts,
  onResync,
  onForget,
}: {
  connection: ConnectionStatus;
  onConnectionChange: (status: ConnectionStatus) => void;
  autoConnectSuppressed: boolean;
  onUserDisconnect: () => void;
  contactsAvailable: boolean;
  contactsError: { code: string; message: string } | null;
  onRetryContacts: () => void;
  onResync: () => void;
  onForget: () => void;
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
  // Known phones: hubs this computer has connected to before, from
  // the backend's last-known store — reachable at their saved address
  // even when they are not on this network. Loaded when the section
  // opens, refreshed after a scan (a sighting updates the store) and
  // after a connect (a win records the address).
  const [knownHubs, setKnownHubs] = useState<KnownHub[]>([]);
  // The hub id a Known-phones Connect is dialling (for the row's
  // "Connecting…" state — the discovered-phone rows use the host).
  const [connectingHubId, setConnectingHubId] = useState<string | null>(null);
  // Remove a known phone (round 59): the hub awaiting the remove
  // confirmation, and a failure to forget it. A phone reinstall
  // mints a new hub id, so the stale entry can never connect again —
  // the trash icon per row (like mobile's linked-devices remove) is
  // how those rows go away. Local only: the entry + its pinned
  // fingerprint are deleted on this computer; the phone is untouched.
  const [hubToRemove, setHubToRemove] = useState<KnownHub | null>(null);
  const [removeHubError, setRemoveHubError] = useState<string | null>(null);
  // Manual address entry: host + port, for a phone whose saved
  // address changed (or a first-time remote connect with no stored
  // hub). The port stays a string in state — it is parsed on Connect.
  const [manualHost, setManualHost] = useState("");
  const [manualPort, setManualPort] = useState("");
  const [manualConnecting, setManualConnecting] = useState(false);
  // Re-sync asks once before wiping: the first tap arms the confirm,
  // the second wipes the cache and re-prompts for the sync mode.
  const [resyncArmed, setResyncArmed] = useState(false);
  // Forget asks once too: the first tap arms the confirm, the second
  // disconnects, deletes the hub's pin, and wipes the cache.
  const [forgetArmed, setForgetArmed] = useState(false);

  // Auto-link: while the pairing QR is open and the device isn't
  // connected, the section links itself — no "Find your phone" tap,
  // no "Connect" tap. The manual section below stays for the QR-closed
  // case (re-connecting an already-paired phone). After a deliberate
  // disconnect the loop stays off too (see `autoConnectSuppressed` in
  // the props above): without that, opening this section would undo
  // the disconnect on its own, since the QR starts open.
  const autoLinkActive =
    available &&
    qrOpen &&
    connection.state !== "connected" &&
    !autoConnectSuppressed;
  const [autoLink, setAutoLink] = useState<AutoLinkViewState>(() =>
    initialAutoLinkState(),
  );
  // The loop reads the live connection through this ref so it doesn't
  // restart on every connecting/failed flicker from the backend.
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  // True once the loop started a connect attempt: the backend's retry
  // task then runs forever until disconnect(), so stopping the loop
  // without success must disconnect — but only for attempts the loop
  // itself started, never a manual one.
  const autoLinkStartedRef = useRef(false);
  const lastTriedHubRef = useRef<string | null>(null);
  const failedCyclesRef = useRef(0);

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

  // Known phones, loaded when the section opens. A failure leaves
  // the last list standing (an empty store is an empty list, not an
  // error). The store holds every hub ever seen; the list shows only
  // known phones — connected to before, or the linked phone.
  const loadKnownPhones = async (): Promise<KnownHub[]> => {
    const hubs = await listKnownHubs();
    const linkedHubId = loadCacheHubId();
    return hubs.filter((hub) => isKnownPhone(hub, linkedHubId));
  };
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    loadKnownPhones()
      .then((value) => {
        if (!cancelled) setKnownHubs(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [available]);

  // A connect win records the address in the store, so the list is
  // reloaded on connect — only on connect, not on every
  // connecting/failed flicker of the retry loop.
  useEffect(() => {
    if (!available || connection.state !== "connected") return;
    let cancelled = false;
    loadKnownPhones()
      .then((value) => {
        if (!cancelled) setKnownHubs(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [available, connection.state]);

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

  // The auto-link loop: scan, try each phone found in turn, and keep
  // cycling with backoff until one accepts. The backend retries each
  // phone's auth in the background too, so one connect attempt per
  // phone is enough — the "connection-state" event flips `connection`
  // to connected once the phone registers this device (scan + the
  // confirm tap on the phone). Unknown-device is a wait state, not an
  // error; anything else is shown in the section and retried.
  useEffect(() => {
    if (!autoLinkActive) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      });
    // Park while a first connect attempt is still in flight (the
    // backend waits up to 20 s for it to resolve): switching phones
    // would abort that attempt's retry task.
    const waitForNotConnecting = async () => {
      const deadline = Date.now() + AUTO_LINK_MAX_WAIT_MS;
      while (
        !cancelled &&
        connectionRef.current.state === "connecting" &&
        Date.now() < deadline
      ) {
        await sleep(1000);
      }
    };
    // Read through a helper so TypeScript doesn't narrow the ref's
    // state from the loop condition across awaits — the value changes
    // under us via the connection-state event.
    const isConnected = () => connectionRef.current.state === "connected";
    const run = async () => {
      // A manual attempt already in flight when the QR opens: wait for
      // it to resolve first, so the loop never claims (or disconnects)
      // a connection it didn't start.
      if (connectionRef.current.state === "connecting") {
        setAutoLink((s) => ({ ...s, phase: "connecting" }));
        await waitForNotConnecting();
        if (cancelled) return;
      }
      while (!cancelled && !isConnected()) {
        setAutoLink((s) => ({
          ...s,
          phase: "scanning",
          noPhonesFound: false,
          waitDetail: undefined,
        }));
        let phones: DiscoveredPhone[];
        try {
          phones = await scanForPhones(AUTO_LINK_SCAN_TIMEOUT_SECS);
        } catch (err) {
          if (cancelled) return;
          setAutoLink((s) => ({
            ...s,
            phase: "error",
            waitOnly: false,
            errors: [`Scan failed — ${errorMessage(err)}`],
          }));
          failedCyclesRef.current += 1;
          await sleep(nextCycleDelayMs(failedCyclesRef.current));
          continue;
        }
        if (cancelled) return;
        if (phones.length === 0) {
          setAutoLink((s) => ({
            ...s,
            phase: "scanning",
            noPhonesFound: true,
          }));
          failedCyclesRef.current += 1;
          await sleep(nextCycleDelayMs(failedCyclesRef.current));
          continue;
        }
        const ordered = orderPhonesForCycle(phones, lastTriedHubRef.current);
        // The linked hub, for the retry-task skip below: the
        // auto-connect watch starts a task for it at startup, before
        // this section opens, and the loop must not abort it.
        const linkedHubId = loadCacheHubId();
        let sawWait = false;
        let lastWaitError: string | undefined;
        let cycleErrors: string[] = [];
        let parked = false;
        for (const phone of ordered) {
          if (cancelled) return;
          if (isConnected()) break;
          if (
            hasLiveRetryTask(
              phone.hub_id,
              lastTriedHubRef.current,
              linkedHubId,
              connectionRef.current.state,
            )
          ) {
            // A backend retry task is already running for this phone
            // (the loop's own from an earlier cycle, or the
            // auto-connect watch's) — re-dialling would abort it and
            // reset its backoff and re-discovery counters, so let it
            // run. Fold the live outcome into this cycle's result
            // instead, and give the next phone its turn.
            const live = connectionRef.current;
            if (live.state === "connecting") {
              setAutoLink((s) => ({
                ...s,
                phase: "connecting",
                phoneName: phone.name,
              }));
            } else if (
              live.state === "failed" &&
              classifyConnectFailure(live.error) === "wait"
            ) {
              sawWait = true;
              lastWaitError = live.error;
            } else if (live.state === "failed") {
              cycleErrors = addErrorLine(
                cycleErrors,
                live.error ?? "Couldn't connect.",
              );
            }
            continue;
          }
          setAutoLink((s) => ({
            ...s,
            phase: "connecting",
            phoneName: phone.name,
          }));
          let status: ConnectionStatus;
          try {
            status = await connectToPhone(
              phone.host,
              phone.port,
              phone.hub_id,
              phone.tunnel_ip,
            );
          } catch (err) {
            // The command itself failed (no bridge, backend error) —
            // shown, and the next phone still gets its turn.
            cycleErrors = addErrorLine(cycleErrors, errorMessage(err));
            continue;
          }
          if (cancelled) return;
          autoLinkStartedRef.current = true;
          lastTriedHubRef.current = phone.hub_id;
          onConnectionChange(status);
          if (status.state === "connected") break;
          if (status.state === "connecting") {
            // First attempt still in flight after the backend's wait:
            // the background task owns this phone now — park until it
            // resolves instead of trying another phone.
            parked = true;
            await waitForNotConnecting();
            break;
          }
          if (classifyConnectFailure(status.error) === "wait") {
            sawWait = true;
            lastWaitError = status.error;
          } else {
            cycleErrors = addErrorLine(
              cycleErrors,
              status.error ?? "Couldn't connect.",
            );
          }
        }
        if (cancelled) return;
        if (isConnected()) break;
        if (parked) {
          // The parked attempt resolved while we waited: fold its
          // outcome into this cycle's result.
          const live = connectionRef.current;
          if (live.state === "failed") {
            if (classifyConnectFailure(live.error) === "wait") {
              sawWait = true;
              lastWaitError = live.error;
            } else {
              cycleErrors = addErrorLine(
                cycleErrors,
                live.error ?? "Couldn't connect.",
              );
            }
          }
        }
        if (cycleErrors.length > 0) {
          setAutoLink((s) => ({
            ...s,
            phase: "error",
            waitOnly: false,
            errors: cycleErrors,
          }));
        } else if (sawWait) {
          setAutoLink((s) => ({
            ...s,
            phase: "waiting",
            waitOnly: true,
            waitDetail: lastWaitError,
          }));
        } else {
          setAutoLink((s) => ({ ...s, phase: "scanning" }));
        }
        failedCyclesRef.current += 1;
        await sleep(nextCycleDelayMs(failedCyclesRef.current));
      }
    };
    void run();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (connectionRef.current.state === "connected") {
        // The link is done — close the QR. Only this path closes it,
        // so a user who re-opens the QR while connected keeps it open.
        setQrOpen(false);
      } else if (autoLinkStartedRef.current) {
        // The loop started a retry task that would otherwise hammer
        // the phone forever — stop it. A manual attempt is never
        // touched: the loop only sets this flag for its own connect
        // calls, and it waits out any manual attempt in flight first.
        autoLinkStartedRef.current = false;
        void disconnectFromPhone().catch(() => {});
      }
      failedCyclesRef.current = 0;
      lastTriedHubRef.current = null;
      setAutoLink(initialAutoLinkState());
    };
    // The loop reads the live connection through connectionRef, so it
    // must NOT restart on every connecting/failed flicker — only when
    // the active flag itself flips.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoLinkActive]);

  const handleScan = async () => {
    setScanning(true);
    setScanError(null);
    setActionError(null);
    try {
      const found = await scanForPhones(5);
      setPhones(found);
      setScanDone(true);
      // A sighting refreshes the last-known store — reload so the
      // Known phones list shows the fresh addresses.
      loadKnownPhones()
        .then(setKnownHubs)
        .catch(() => {});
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
      const status = await connectToPhone(
        phone.host,
        phone.port,
        phone.hub_id,
        phone.tunnel_ip,
      );
      onConnectionChange(status);
    } catch (err) {
      // The command itself failed (no bridge, backend error) — report it
      // as a failed connection rather than swallowing it.
      onConnectionChange({ state: "failed", error: errorMessage(err) });
    } finally {
      setConnectingHost(null);
    }
  };

  // Connect to a known phone at its saved address — the remote case:
  // no LAN host is passed, so the backend dials the stored address
  // alone. Only offered when a saved address exists.
  const handleKnownConnect = async (hub: KnownHub) => {
    const tunnelIp = hub.tunnel_ip ?? null;
    if (!tunnelIp) return;
    setConnectingHubId(hub.hub_id);
    setActionError(null);
    try {
      const status = await connectToPhone(
        "",
        DEFAULT_HUB_PORT,
        hub.hub_id,
        tunnelIp,
      );
      onConnectionChange(status);
    } catch (err) {
      onConnectionChange({ state: "failed", error: errorMessage(err) });
    } finally {
      setConnectingHubId(null);
    }
  };

  // Remove a known phone (round 59): the confirm dialog's Remove.
  // Forgets the hub on this computer only — entry + pinned
  // fingerprint — then reloads the list. A failure leaves the row
  // standing and shows the error under the list.
  const confirmRemoveHub = async () => {
    const hub = hubToRemove;
    if (!hub) return;
    setHubToRemove(null);
    setRemoveHubError(null);
    try {
      await forgetKnownHub(hub.hub_id);
      setKnownHubs(await loadKnownPhones());
    } catch (err) {
      setRemoveHubError(
        `Couldn't remove ${hub.name}: ${errorMessage(err)}`,
      );
    }
  };

  // Connect to an address typed by hand — for a phone whose saved
  // address changed, or a first-time remote connect with no stored
  // hub. The port defaults to the hub port when left blank. When
  // exactly one phone is known, its hub id rides along (the TLS pin
  // is keyed by it); otherwise the hub is learned from `auth_ok` and
  // the backend stores the address under it on success.
  const handleManualConnect = async () => {
    const host = manualHost.trim();
    if (!host) {
      setActionError("Enter an address to connect to.");
      return;
    }
    const portText = manualPort.trim();
    const port =
      portText === "" ? DEFAULT_HUB_PORT : Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setActionError("The port must be a number between 1 and 65535.");
      return;
    }
    const hubId = knownHubs.length === 1 ? knownHubs[0].hub_id : "";
    setManualConnecting(true);
    setActionError(null);
    try {
      const status = await connectToPhone("", port, hubId, host);
      onConnectionChange(status);
    } catch (err) {
      onConnectionChange({ state: "failed", error: errorMessage(err) });
    } finally {
      setManualConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    setActionError(null);
    try {
      await disconnectFromPhone();
      onConnectionChange({ state: "disconnected" });
      // Deliberate: App suppresses the background watch (and this
      // section's auto-link loop) until a manual reconnect or a
      // restart. Only this button sets it — the loop's own cleanup
      // disconnect must not.
      onUserDisconnect();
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
    // on disk IO). Restored note attachments go too — their rows
    // went with the wipe.
    if (connection.hub_id) {
      void deleteHubAttachments(connection.hub_id).catch(() => {});
      void deleteHubAvatars(connection.hub_id).catch(() => {});
    }
    void deleteRestoredAttachments().catch(() => {});
    onResync();
  };

  const handleForget = async () => {
    if (!forgetArmed) {
      setForgetArmed(true);
      return;
    }
    setForgetArmed(false);
    const hubId = connection.hub_id;
    if (!hubId) return;
    setActionError(null);
    try {
      // The backend disconnects and deletes this hub's pin first — if
      // that fails the link stays live and the cache must not wipe.
      await forgetPhone(hubId);
    } catch (err) {
      setActionError(errorMessage(err));
      return;
    }
    // The hub's cached files go with its rows (same split as Re-sync).
    void deleteHubAttachments(hubId).catch(() => {});
    void deleteHubAvatars(hubId).catch(() => {});
    void deleteRestoredAttachments().catch(() => {});
    onForget();
    onConnectionChange({ state: "disconnected" });
  };

  const busy =
    scanning ||
    connectingHost !== null ||
    connectingHubId !== null ||
    manualConnecting ||
    connection.state === "connecting";

  // A connect started from this section (scan result, known phone,
  // manual address) — the only thing that gates the Connect buttons.
  // `busy` also covers a scan and the background watch's connecting
  // state, and those must not lock the user out: the manual address
  // exists for exactly when the scan can't find the phone, and the
  // backend's connect stops any in-flight task first, so starting
  // one from here supersedes the watch's attempt safely. The manual
  // text inputs are never disabled — typing is harmless while a scan
  // or connect runs, and the values are only read on Connect.
  const connectBusy =
    connectingHost !== null ||
    connectingHubId !== null ||
    manualConnecting;

  return (
    <section className="settings-group">
      {/* No <h3> here: the sub-screen header already says "Linked devices". */}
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
              subtitle={
                // During the auto-link wait the backend flips between
                // connecting and failed(unknown_device) on every
                // retry — hold the calm wait line here instead of
                // flickering. The failure detail stays visible in the
                // auto-link status area below, not hidden.
                autoLinkActive &&
                autoLink.waitOnly &&
                connection.state !== "connected"
                  ? "Waiting for the scan…"
                  : connectionStatusText(connection)
              }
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
            <SettingRow
              title="End-to-end encrypted"
              subtitle="Sync between your devices uses TLS with a pinned certificate and Ed25519 device keys."
              icon={<LockIcon size={20} />}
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
            {connection.state === "connected" && (
              <SettingRow
                title="Forget this phone"
                subtitle={
                  forgetArmed
                    ? "This disconnects, removes the link, and clears the messages stored on this computer. Nothing is deleted from your phone."
                    : "Disconnects and removes this phone, so you can link a different one."
                }
                control={
                  forgetArmed ? (
                    <span className="link-resync-confirm">
                      <button
                        type="button"
                        className="link-text-button link-destructive"
                        onClick={handleForget}
                      >
                        Forget
                      </button>
                      <button
                        type="button"
                        className="link-text-button"
                        onClick={() => setForgetArmed(false)}
                      >
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="link-text-button"
                      onClick={handleForget}
                    >
                      Forget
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
              {autoLinkActive ? (
                <div className="link-auto-status" role="status">
                  <p className="link-auto-line">
                    {autoLinkStatusLine(autoLink)}
                  </p>
                  {autoLink.phase === "waiting" && (
                    <>
                      <p className="link-note">
                        Scan the code above on your phone, then confirm
                        the pairing there — this connects on its own
                        once that&apos;s done.
                      </p>
                      {autoLink.waitDetail && (
                        <p className="link-note">{autoLink.waitDetail}</p>
                      )}
                    </>
                  )}
                  {autoLink.errors.length > 0 && (
                    <ul className="link-auto-errors">
                      {autoLink.errors.map((line, idx) => (
                        <li
                          key={`${line}::${idx}`}
                          className="link-error-text"
                        >
                          {line}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : (
                <>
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
                            disabled={connectBusy}
                          >
                            <span className="link-phone-text">
                              <span className="link-phone-name">
                                {phone.name}
                              </span>
                              <span className="link-phone-host">
                                {phone.host}
                              </span>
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
                      {knownHubs.length > 0
                        ? "No phone found on this network — the saved address below can still reach it."
                        : "No phone found — make sure Relay is open on your phone and both are on the same Wi-Fi."}
                    </p>
                  )}
                </>
              )}
            </div>
            {knownHubs.length > 0 && (
              <div className="settings-row settings-row-stack">
                <div className="settings-row-text">
                  <span className="settings-row-title">Known phones</span>
                  <span className="settings-row-subtitle">
                    Phones this computer has connected to before — reachable
                    at their saved address even when they aren&apos;t on this
                    network.
                  </span>
                </div>
                <div className="link-phone-list">
                  {knownHubs.map((hub) => {
                    const address = hub.tunnel_ip ?? hub.lan_host ?? null;
                    const isCurrent =
                      connection.state === "connected" &&
                      connection.hub_id === hub.hub_id;
                    const rowBusy =
                      connectingHubId === hub.hub_id ||
                      connection.state === "connecting";
                    return (
                      <div
                        key={hub.hub_id}
                        className="link-phone-row-wrap"
                      >
                        <button
                          type="button"
                          className="link-phone-row"
                          onClick={() => handleKnownConnect(hub)}
                          disabled={connectBusy || !hub.tunnel_ip}
                        >
                          <span className="link-phone-text">
                            <span className="link-phone-name">{hub.name}</span>
                            <span className="link-phone-host">
                              {address ?? "No saved address"}
                              {hub.last_seen > 0 &&
                                ` · Last seen ${formatLastSeen(hub.last_seen)}`}
                            </span>
                          </span>
                          <span className="link-phone-action">
                            {isCurrent
                              ? "Connected"
                              : rowBusy
                                ? "Connecting…"
                                : hub.tunnel_ip
                                  ? "Connect"
                                  : ""}
                          </span>
                        </button>
                        {/* Round 59 — remove this known phone: a
                            reinstall mints a new hub id, so a stale
                            entry can never connect again. A button,
                            not a row tap (the row itself connects).
                            Disabled for the connected phone and
                            while its connect is in flight — removing
                            the live hub would strand the session. */}
                        <button
                          type="button"
                          className="icon-button link-phone-remove"
                          aria-label={`Remove ${hub.name}`}
                          title={`Remove ${hub.name}`}
                          disabled={isCurrent || rowBusy}
                          onClick={() => {
                            setRemoveHubError(null);
                            setHubToRemove(hub);
                          }}
                        >
                          <TrashIcon size={18} />
                        </button>
                      </div>
                    );
                  })}
                </div>
                {removeHubError && (
                  <p className="link-note link-error-text" role="alert">
                    {removeHubError}
                  </p>
                )}
                {hubToRemove && (
                  <Dialog
                    title={`Remove ${hubToRemove.name}?`}
                    body="This forgets the phone on this computer — its saved address and paired certificate are deleted, so it leaves the Known phones list. The phone itself is untouched, and you can pair it again any time."
                    confirmLabel="Remove"
                    destructive
                    onConfirm={() => void confirmRemoveHub()}
                    onClose={() => setHubToRemove(null)}
                  />
                )}
              </div>
            )}
            <div className="settings-row settings-row-stack">
              <div className="settings-row-text">
                <span className="settings-row-title">Connect to an address</span>
                <span className="settings-row-subtitle">
                  For a phone whose saved address changed, or a first
                  connection when no phone is on this network.
                </span>
              </div>
              <div className="link-manual-row">
                <input
                  className="settings-text-input link-manual-host"
                  type="text"
                  value={manualHost}
                  placeholder="Address, e.g. 10.6.0.2"
                  aria-label="Address to connect to"
                  onChange={(e) => setManualHost(e.currentTarget.value)}
                />
                <input
                  className="settings-text-input link-manual-port"
                  type="text"
                  inputMode="numeric"
                  value={manualPort}
                  placeholder="47831"
                  aria-label="Port"
                  onChange={(e) => setManualPort(e.currentTarget.value)}
                />
                <button
                  type="button"
                  className="link-scan-button"
                  onClick={() => handleManualConnect()}
                  disabled={connectBusy || manualHost.trim() === ""}
                >
                  {manualConnecting ? "Connecting…" : "Connect"}
                </button>
              </div>
              <p className="link-note">
                The address is saved when the connection succeeds.
              </p>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
