import { useState } from "react";

interface SettingsViewProps {
  dark: boolean;
  onToggleTheme: () => void;
  onBack: () => void;
}

/**
 * Settings in the grouped style of the mobile app. Placeholder rows for
 * the scaffold — the toggles that work today are theme and notifications
 * (local only); linked devices, pairing, and the license screen arrive in
 * later phases.
 */
export function SettingsView({ dark, onToggleTheme, onBack }: SettingsViewProps) {
  const [notifications, setNotifications] = useState(true);

  return (
    <div className="settings-view">
      <header className="settings-header">
        <button type="button" className="icon-button" onClick={onBack} aria-label="Back to chats">
          ←
        </button>
        <h2>Settings</h2>
      </header>

      <div className="settings-body">
        <section className="settings-group">
          <h3>Appearance</h3>
          <div className="settings-card">
            <SettingRow
              title="Dark theme"
              subtitle={dark ? "Dark surfaces" : "Light surfaces"}
              control={
                <button
                  type="button"
                  className={`switch${dark ? " on" : ""}`}
                  role="switch"
                  aria-checked={dark}
                  aria-label="Dark theme"
                  onClick={onToggleTheme}
                >
                  <span className="switch-knob" />
                </button>
              }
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
