import { useMemo } from "react";
import { formatTime } from "../lib/dateGroups";
import { formatPhoneNumberForDisplay } from "../lib/phoneFormat";
import type { Conversation, Message, SyncAttachment } from "../lib/types";
import { formatBytes, syncAttachmentLabel } from "./SyncAttachmentView";

/**
 * PDF export: the selected conversation as a clean black-on-white
 * transcript for window.print(). App renders this into a print-only
 * root outside .app (theme.css hides .app in @media print and shows
 * this instead); the system print dialog's "Print to File (PDF)"
 * saves it. Tauri docs: window.print() works on all platforms.
 *
 * One row per message, oldest first, grouped by day: sender + time,
 * body, attachments as labeled lines, reactions. Explicit colors,
 * not theme vars — this root sits outside .app[data-theme].
 */

interface ExportPrintViewProps {
  conversation: Conversation;
  /** Oldest first — App sorts the snapshot before handing it over. */
  messages: Message[];
  resolveContactName?: (address: string) => string | null;
}

function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function formatDayHeader(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** One line per attachment: photos and videos are placeholders (the
 * bytes stay in the app); audio keeps the thread's own label; files
 * keep their name and size. */
function attachmentLabel(attachment: SyncAttachment): string {
  const mime = attachment.mimeType;
  if (mime === "image/gif") return "[GIF]";
  if (mime.startsWith("image/")) return "[Photo]";
  if (mime.startsWith("video/")) return "[Video]";
  if (mime.startsWith("audio/")) return `[${syncAttachmentLabel(attachment)}]`;
  const name = attachment.fileName ?? "File";
  return `[File: ${name} (${formatBytes(attachment.sizeBytes)})]`;
}

export function ExportPrintView({
  conversation,
  messages,
  resolveContactName,
}: ExportPrintViewProps) {
  const days = useMemo(() => {
    const byDay = new Map<string, { header: string; items: Message[] }>();
    for (const message of messages) {
      const key = dayKey(message.timestamp);
      let day = byDay.get(key);
      if (!day) {
        day = { header: formatDayHeader(message.timestamp), items: [] };
        byDay.set(key, day);
      }
      day.items.push(message);
    }
    return [...byDay.values()];
  }, [messages]);

  const exportedAt = useMemo(() => {
    const now = new Date();
    return `${formatDayHeader(now.getTime())} at ${formatTime(now)}`;
  }, []);

  const senderFor = (message: Message): string => {
    if (message.isOutgoing) return "You";
    if (conversation.isGroup) {
      return (
        message.senderName ??
        (message.address
          ? (resolveContactName?.(message.address) ??
            formatPhoneNumberForDisplay(message.address))
          : conversation.title)
      );
    }
    return conversation.title;
  };

  // The header's second line: the member list for a group (names,
  // formatted numbers for unnamed members); the formatted number
  // for a NAMED 1:1. An unnamed 1:1 has no second line — the title
  // IS the number already.
  const sub = conversation.isGroup
    ? `${conversation.participants.length} members: ${conversation.participants
        .map(
          (address) =>
            resolveContactName?.(address) ??
            formatPhoneNumberForDisplay(address),
        )
        .join(", ")}`
    : (conversation.displayName ?? "") !== "" ||
        (conversation.customName ?? "") !== ""
      ? conversation.phoneNumber !== undefined
        ? formatPhoneNumberForDisplay(conversation.phoneNumber)
        : ""
      : "";

  return (
    <div className="export-print" aria-hidden="true">
      <h1 className="export-print-title">{conversation.title}</h1>
      {sub !== "" && <p className="export-print-sub">{sub}</p>}
      <p className="export-print-meta">Exported from Relay · {exportedAt}</p>

      {messages.length === 0 && (
        <p className="export-print-empty">
          No messages in this conversation yet.
        </p>
      )}

      {days.map((day) => (
        <section key={day.header}>
          <h2 className="export-print-day">{day.header}</h2>
          {day.items.map((message) => {
            // A sticker row carries the emoji (in `title`), not body text.
            const local = message.attachment;
            const body =
              message.body !== ""
                ? message.body
                : local?.kind === "sticker"
                  ? (local.title ?? "")
                  : "";
            const labels = (message.syncAttachments ?? []).map(
              attachmentLabel,
            );
            if (local?.kind === "gif") labels.push("[GIF]");
            if (local?.kind === "photo") labels.push("[Photo]");
            if (local?.kind === "file") {
              labels.push(`[File: ${local.title ?? "File"}]`);
            }
            return (
              <div className="export-print-message" key={message.id}>
                <div className="export-print-sender">
                  {senderFor(message)}{" "}
                  <span className="export-print-time">
                    {formatTime(new Date(message.timestamp))}
                  </span>
                </div>
                {message.replyTo && (
                  <div className="export-print-quote">
                    Reply to {message.replyTo.sender}:{" "}
                    {truncate(message.replyTo.body, 200)}
                  </div>
                )}
                {body !== "" && <p className="export-print-body">{body}</p>}
                {labels.map((label, index) => (
                  <div className="export-print-attachment" key={index}>
                    {label}
                  </div>
                ))}
                {message.reaction && (
                  <div className="export-print-reaction">
                    Reacted {message.reaction}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
