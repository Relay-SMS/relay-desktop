import { useState } from "react";
import type { ThemePreference } from "../lib/types";
import { ArrowBackIcon } from "./icons";

interface SettingsViewProps {
  theme: ThemePreference;
  onThemeChange: (theme: ThemePreference) => void;
  onBack: () => void;
}

/**
 * Settings in the grouped style of the mobile app. Placeholder rows for
 * the scaffold — the toggles that work today are theme and notifications
 * (local only); linked devices, pairing, and the license screen arrive in
 * later phases.
 */
export function SettingsView({ theme, onThemeChange, onBack }: SettingsViewProps) {
  const [notifications, setNotifications] = useState(true);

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
          <h3>Appearance</h3>
          <div className="settings-card">
            <ThemeOption
              label="Light"
              subtitle="Light surfaces"
              selected={theme === "light"}
              onSelect={() => onThemeChange("light")}
            />
            <ThemeOption
              label="Dark"
              subtitle="Dark surfaces"
              selected={theme === "dark"}
              onSelect={() => onThemeChange("dark")}
            />
            <ThemeOption
              label="System"
              subtitle="Follows your computer"
              selected={theme === "system"}
              onSelect={() => onThemeChange("system")}
            />
          </div>
        </section>

        <section className="settings-group">
          <h3>Notifications</h3>
          <div className="settings-card">
            <SettingRow
              title="Desktop notifications"
              subtitle="Show a notification for new messages"
              control={
                <button
                  type="button"
                  className={`switch${notifications ? " on" : ""}`}
                  role="switch"
                  aria-checked={notifications}
                  aria-label="Desktop notifications"
                  onClick={() => setNotifications((v) => !v)}
                >
                  <span className="switch-knob" />
                </button>
              }
            />
          </div>
        </section>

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

function ThemeOption({
  label,
  subtitle,
  selected,
  onSelect,
}: {
  label: string;
  subtitle: string;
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
        <span className="settings-row-subtitle">{subtitle}</span>
      </span>
      <span className={`radio-circle${selected ? " selected" : ""}`} aria-hidden="true" />
    </button>
  );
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
