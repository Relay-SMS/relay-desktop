import { useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { AvatarSource } from "../lib/types";
import {
  segmentBubbleText,
  type MapsProvider,
  type SmartSpan,
} from "../lib/smartActions";
import { openMapsAddress } from "../lib/mapPreview";
import { saveCalendarEvent } from "../lib/calendarEvent";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import { startOutgoingCall, type CallParty } from "../lib/calls";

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
 * - email: `mailto:` via the opener (the default mail app).
 * - address: the user's maps provider (`openMapsAddress` — System
 *   default tries the OS `geo:` handler, else OpenStreetMap web).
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
        void openUrl(`mailto:${span.text}`).catch(() => undefined);
        return;
      case "phone":
        dial(span);
        return;
      case "address":
        void openMapsAddress(mapsProvider, span.text).catch(() =>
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
        return `Track package ${span.text}`;
      case "datetime":
        return `Add ${span.text} to calendar`;
    }
  };

  return (
    <div className="bubble-body">
      {segments.map((segment, i) =>
        segment.kind === "text" ? (
          <span key={i}>{segment.text}</span>
        ) : (
          <button
            key={i}
            type="button"
            className="bubble-smart-link"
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
      {actionError !== null && (
        <span className="bubble-smart-error" role="status">
          {actionError}
        </span>
      )}
    </div>
  );
}
