import { useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { openExternalUrl } from "../lib/externalOpen";
import { diag, formatErrorForLog } from "../lib/diag";
import type { AvatarSource } from "../lib/types";
import {
  carrierDisplayName,
  segmentBubbleText,
  type MapsProvider,
  type SmartSpan,
} from "../lib/smartActions";
import { openMapsDirections } from "../lib/mapPreview";
import { saveCalendarEvent } from "../lib/calendarEvent";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import { startOutgoingCall, type CallParty } from "../lib/calls";
import {
  CalendarIcon,
  MailIcon,
  MapIcon,
  PackageIcon,
  PhoneIcon,
} from "./icons";

/**
 * A message body with its smart actions (round 53): phone numbers,
 * email addresses, physical addresses, dates/times, tracking
 * numbers — and plain URLs, which the desktop never linkified
 * before (the body used to render as raw text). Each detection is
 * an underlined tappable span; plain text renders as-is.
 *
 * Actions, per kind:
 * - phone: dial via the linked phone — the same `onCall` the
 *   thread header's phone button uses (the engine's `dialCall`:
 *   `dial_request` over Wi-Fi, HFP fallback), so a tapped number
 *   behaves exactly like calling the thread. No confirm dialog:
 *   the call popup itself is the cancel path, like the header
 *   button. Without `onCall` (never in the real app) the store
 *   half runs, like the header's fallback.
 * - email: `mailto:` via the external-open command (the default
 *   mail app — the opener plugin's xdg-open inherits the AppImage
 *   environment and the mail app never appears, round 57).
 * - address: the user's maps provider (`openMapsDirections` —
 *   directions, System default tries the OS `geo:` handler, else
 *   OpenStreetMap directions on the web).
 * - datetime: an `.ics` file saved + opened in the default
 *   calendar app (`saveCalendarEvent` — no Google service, no
 *   dialog; the calendar app is the confirmation). A failure shows
 *   one inline line under the text; the span stays tappable.
 * - tracking: the carrier's tracking page in the browser. Relay
 *   never queries carriers itself — user-initiated only.
 * - url: the browser, like the link preview card's tap.
 *
 * Every span stops propagation: the bubble's own click opens the
 * bubble menu, and the span tap must win (same rule as the OTP
 * pill). The calendar title is the message body, trimmed to one
 * line — "Dinner at Maria's tomorrow at 7pm" reads as an event
 * title, and the calendar app lets the user edit it.
 */
export function BubbleText({
  body,
  mapsProvider,
  onCall,
  avatarFor,
  resolveContactName,
}: {
  body: string;
  mapsProvider: MapsProvider;
  onCall?: (party: CallParty) => void;
  /** Resolve an address to its avatar (the call popup's photo). */
  avatarFor?: (address: string) => AvatarSource | null;
  /** Resolve an address to its contact name (the call popup's title). */
  resolveContactName?: (address: string) => string | null;
}) {
  const segments = useMemo(() => segmentBubbleText(body), [body]);
  const [actionError, setActionError] = useState<string | null>(null);

  const dial = (span: SmartSpan) => {
    const dialNumber = span.dialNumber ?? span.text;
    // A tapped number has no thread of its own — `conversationId`
    // is null, the same "no thread yet" the call notification
    // routes use — but a contact's name and photo still resolve,
    // so calling a known number shows who it is.
    const party: CallParty = {
      conversationId: null,
      displayName:
        resolveContactName?.(dialNumber) ??
        formatPhoneNumberForDisplay(dialNumber),
      phoneNumber: dialNumber,
      avatar: avatarFor?.(dialNumber) ?? null,
    };
    if (onCall) onCall(party);
    else startOutgoingCall(party);
  };

  const handleSpan = (span: SmartSpan) => {
    setActionError(null);
    switch (span.kind) {
      case "url":
        if (span.url !== undefined) {
          void openUrl(span.url).catch(() => undefined);
        }
        return;
      case "email":
        // Round 57 — via the external-open command, not the opener
        // plugin: the plugin's xdg-open inherits the AppImage
        // environment and the mail app never appears. A failure is
        // logged (message only — never the address) and shown inline,
        // like the calendar failure below — the old
        // `.catch(() => undefined)` swallowed it entirely.
        void openExternalUrl(`mailto:${span.text}`).catch((err: unknown) => {
          diag("error", `send email failed: ${formatErrorForLog(err)}`);
          setActionError("Couldn't open email.");
        });
        return;
      case "phone":
        dial(span);
        return;
      case "address":
        void openMapsDirections(mapsProvider, span.text).catch(() =>
          setActionError("Couldn't open Maps."),
        );
        return;
      case "tracking":
        if (span.url !== undefined) {
          void openUrl(span.url).catch(() => undefined);
        }
        return;
      case "datetime": {
        if (span.date === undefined) return;
        const title = body.replace(/\s+/g, " ").trim().slice(0, 120);
        void saveCalendarEvent({
          title: title.length > 0 ? title : span.text,
          detectedText: span.text,
          start: span.date,
          hasTime: span.hasTime ?? false,
        }).catch(() =>
          setActionError("Couldn't save the calendar event."),
        );
        return;
      }
    }
  };

  const actionLabel = (span: SmartSpan): string => {
    switch (span.kind) {
      case "url":
        return `Open link: ${span.url ?? span.text}`;
      case "email":
        return `Send email to ${span.text}`;
      case "phone":
        return `Call ${formatPhoneNumberForDisplay(span.dialNumber ?? span.text)}`;
      case "address":
        return `Open ${span.text} in Maps`;
      case "tracking":
        // Round 56 — the pill names the carrier ("Track UPS package").
        // A span without one (older data) keeps the plain label.
        return span.carrier === undefined
          ? `Track package ${span.text}`
          : `Track ${carrierDisplayName(span.carrier)} package ${span.text}`;
      case "datetime":
        return `Add ${span.text} to calendar`;
    }
  };

  // Round 55 — the smart-action pills under the text: the OTP pill's
  // style exactly (bordered capsule, icon on the left, label text).
  // One pill per detected action, URLs excluded (a URL keeps its
  // underlined link, it gets no pill); the same entity twice in one
  // body gets one pill.
  const pillLabel = (span: SmartSpan): string | null => {
    switch (span.kind) {
      case "phone":
        return "Call";
      case "email":
        return "Send email";
      case "address":
        return "Get directions";
      case "datetime":
        return "Add to calendar";
      case "tracking":
        // Round 56 — the pill names the carrier ("Track UPS package").
        return span.carrier === undefined
          ? "Track package"
          : `Track ${carrierDisplayName(span.carrier)} package`;
      case "url":
        return null;
    }
  };

  const pillIcon = (span: SmartSpan): React.ReactNode => {
    switch (span.kind) {
      case "phone":
        return <PhoneIcon size={14} />;
      case "email":
        return <MailIcon size={14} />;
      case "address":
        return <MapIcon size={14} />;
      case "datetime":
        return <CalendarIcon size={14} />;
      case "tracking":
        return <PackageIcon size={14} />;
      case "url":
        return null;
    }
  };

  const pills = useMemo(() => {
    const seen = new Set<string>();
    return segments.flatMap((segment) => {
      if (segment.kind === "text" || segment.span.kind === "url") return [];
      const key = `${segment.span.kind}:${segment.text}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [segment.span];
    });
  }, [segments]);

  return (
    <div className="bubble-body">
      {segments.map((segment, i) =>
        segment.kind === "text" ? (
          <span key={i}>{segment.text}</span>
        ) : (
          <button
            key={i}
            type="button"
            // Round 55 — plain URLs keep their underline; smart-action
            // spans read as plain text (the pill below carries the
            // action). The span tap stays as a quiet secondary path.
            className={
              segment.span.kind === "url"
                ? "bubble-smart-link"
                : "bubble-smart-action"
            }
            onClick={(e) => {
              e.stopPropagation();
              handleSpan(segment.span);
            }}
            aria-label={actionLabel(segment.span)}
            title={actionLabel(segment.span)}
          >
            {segment.text}
          </button>
        ),
      )}
      {pills.length > 0 && (
        <div className="smart-action-pills">
          {pills.map((span, i) => (
            <button
              key={i}
              type="button"
              className="smart-action-pill"
              onClick={(e) => {
                e.stopPropagation();
                handleSpan(span);
              }}
              aria-label={actionLabel(span)}
              title={actionLabel(span)}
            >
              {pillIcon(span)}
              <span>{pillLabel(span)}</span>
            </button>
          ))}
        </div>
      )}
      {actionError !== null && (
        <span className="bubble-smart-error" role="status">
          {actionError}
        </span>
      )}
    </div>
  );
}
