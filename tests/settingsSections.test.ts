/**
 * node:test for the Settings landing sections in
 * `src/lib/settingsSections.ts` (pure list — the landing UI and the
 * sub-screen navigation live in SettingsView and are device-verified).
 * Run with plain node (no test framework in package.json):
 *
 *   node --test tests/settingsSections.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  SETTINGS_SECTIONS,
  settingsSectionTitle,
  type SettingsSectionId,
} from "../src/lib/settingsSections.ts";

/** The landing order, matching the mobile Settings landing minus the
 * three sections with no genuine desktop content (Security & Privacy,
 * App language, Help — see settingsSections.ts). Backup joined the
 * list in round 50. Encryption joined in GAP 12-desktop (the phone's
 * synced Encryption toggles). */
const EXPECTED_ORDER: SettingsSectionId[] = [
  "linked-devices",
  "appearance",
  "sending",
  "encryption",
  "notifications",
  "backup",
  "advanced",
  "about",
];

const EXPECTED_TITLES: Record<SettingsSectionId, string> = {
  "linked-devices": "Linked devices",
  appearance: "Appearance",
  sending: "Sending",
  encryption: "Encryption",
  notifications: "Notifications",
  backup: "Backup",
  advanced: "Advanced",
  about: "About",
};

describe("SETTINGS_SECTIONS", () => {
  test("lists the sections in landing order", () => {
    assert.deepEqual(
      SETTINGS_SECTIONS.map((section) => section.id),
      EXPECTED_ORDER,
    );
  });

  test("every section has the expected title", () => {
    for (const section of SETTINGS_SECTIONS) {
      assert.equal(section.title, EXPECTED_TITLES[section.id]);
    }
  });

  test("ids are unique and every title is non-empty", () => {
    const ids = SETTINGS_SECTIONS.map((section) => section.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const section of SETTINGS_SECTIONS) {
      assert.ok(section.title.length > 0, section.id);
    }
  });

  test("omits the sections with no genuine desktop content", () => {
    const ids = SETTINGS_SECTIONS.map((section) => section.id);
    for (const omitted of [
      "security",
      "language",
      "help",
    ]) {
      assert.ok(!ids.includes(omitted as SettingsSectionId), omitted);
    }
  });
});

describe("settingsSectionTitle", () => {
  test("returns the landing title for every section", () => {
    for (const id of EXPECTED_ORDER) {
      assert.equal(settingsSectionTitle(id), EXPECTED_TITLES[id]);
    }
  });
});
