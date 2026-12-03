/**
 * Invite friends + support contact: the exact strings the Settings
 * screen shares and shows. The invite text is shared with mobile
 * (same wording, same link) — keep them in sync.
 *
 * Pure module — covered by `tests/invite.test.ts`.
 */

/** The invite message copied to the clipboard from Settings →
 * "Invite your friends" (mobile shares this same text). */
export const INVITE_TEXT =
  "Join me on Relay for private SMS messaging across your devices. https://getrelaysms.com/download/";

/** The Relay support address, shown on Settings → About → Support. */
export const SUPPORT_EMAIL = "support@getrelaysms.com";

/** mailto: link for the support address — the opener hands it to the
 * system's default mail app. */
export const SUPPORT_MAILTO = `mailto:${SUPPORT_EMAIL}`;
