/**
 * The Settings landing: the sections shown as tappable rows, in order.
 *
 * This mirrors the mobile Settings landing, minus the four sections
 * that have no genuine desktop content yet — Security & Privacy (the
 * mobile section is all phone-side: app lock, vault, panic code,
 * emergency mode, smishing detection; desktop has per-conversation
 * Block in the detail pane but no lock, no blocked-list manager and no
 * permissions to show), Backup (the phone holds the messages; desktop
 * has only a disposable local cache and a print-to-PDF transcript,
 * neither of which is a backup), App language (the desktop UI is
 * English-only with no i18n infrastructure — a picker would be fake),
 * and Help (no desktop help content exists; the mobile recipes all
 * describe phone gestures and phone-only features). A section joins
 * this list only when it has real content behind it — never add a row
 * for a section with nothing in it.
 *
 * Pure module — covered by `tests/settingsSections.test.ts`.
 */

export type SettingsSectionId =
  | "linked-devices"
  | "appearance"
  | "sending"
  | "notifications"
  | "advanced"
  | "about";

export interface SettingsSection {
  id: SettingsSectionId;
  title: string;
}

/** The landing rows, in display order. */
export const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: "linked-devices", title: "Linked devices" },
  { id: "appearance", title: "Appearance" },
  { id: "sending", title: "Sending" },
  { id: "notifications", title: "Notifications" },
  { id: "advanced", title: "Advanced" },
  { id: "about", title: "About" },
];

/** The landing title for a section (also the sub-screen header). */
export function settingsSectionTitle(id: SettingsSectionId): string {
  return SETTINGS_SECTIONS.find((section) => section.id === id)?.title ?? id;
}
