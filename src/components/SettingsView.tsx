import { CATEGORY_LABELS, CATEGORY_ORDER, type MessageCategory } from "../lib/categories";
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
        <section className="settings-group">
          <h3>Linked devices</h3>
          <div className="settings-card">
            <SettingRow
              title="This device"
              subtitle="Pairing is managed from the hub phone — open Linked devices in the mobile app's Settings to link or remove devices."
            />
          </div>
        </section>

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
          </div>
        </section>
      </div>
    </div>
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
