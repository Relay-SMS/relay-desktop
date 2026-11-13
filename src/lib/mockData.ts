/**
 * Mock conversations and messages for the scaffold shell. All names and
 * texts are fictional placeholders so the three panes can be seen and
 * clicked through before phone sync lands; the sync phase replaces this
 * module with reads from the local SQLite cache (see `db.ts`).
 */
import type { Conversation, Message } from "./types";

const now = Date.now();
const minute = 60 * 1000;
const hour = 60 * minute;
const day = 24 * hour;

export const MOCK_CONVERSATIONS: Conversation[] = [
  {
    id: "maya",
    title: "Maya Chen",
    isGroup: false,
    participants: ["Maya Chen"],
    lastMessage: "Perfect, see you at seven!",
    lastMessageAt: now - 12 * minute,
    unread: 2,
  },
  {
    id: "jordan",
    title: "Jordan Lee",
    isGroup: false,
    participants: ["Jordan Lee"],
    lastMessage: "Sent you the photos from the hike",
    lastMessageAt: now - 2 * hour,
    unread: 0,
  },
  {
    id: "family",
    title: "Family",
    isGroup: true,
    participants: ["Mom", "Dad", "Alex"],
    lastMessage: "Mom: Sunday dinner is at 6, don't be late",
    lastMessageAt: now - 1 * day - 3 * hour,
    unread: 1,
  },
  {
    id: "dentist",
    title: "Riverside Dentist",
    isGroup: false,
    participants: ["Riverside Dentist"],
    lastMessage: "Reminder: your appointment is Thursday at 10:00 AM. Reply C to confirm.",
    lastMessageAt: now - 3 * day,
    unread: 0,
  },
  {
    id: "bank",
    title: "Bank Alerts",
    isGroup: false,
    participants: ["Bank Alerts"],
    lastMessage: "Your verification code is 482913. Never share this code.",
    lastMessageAt: now - 4 * day,
    unread: 0,
  },
  {
    id: "sam",
    title: "Sam Rivera",
    isGroup: false,
    participants: ["Sam Rivera"],
    lastMessage: "The tickets are booked!",
    lastMessageAt: now - 12 * day,
    unread: 0,
  },
  {
    id: "bookclub",
    title: "Book Club",
    isGroup: true,
    participants: ["Priya", "Tom", "June"],
    lastMessage: "June: I finished chapter 9 and I have thoughts",
    lastMessageAt: now - 21 * day,
    unread: 0,
  },
  {
    id: "pharmacy",
    title: "Pharmacy",
    isGroup: false,
    participants: ["Pharmacy"],
    lastMessage: "Your prescription is ready for pickup.",
    lastMessageAt: now - 40 * day,
    unread: 0,
  },
];

function message(
  id: string,
  conversationId: string,
  body: string,
  isOutgoing: boolean,
  timestamp: number,
  status: Message["status"] = "read",
  senderName?: string,
): Message {
  return { id, conversationId, body, isOutgoing, timestamp, status, senderName };
}

export const MOCK_MESSAGES: Record<string, Message[]> = {
  maya: [
    message("m1", "maya", "Are we still on for dinner tonight?", false, now - 58 * minute),
    message("m2", "maya", "Yes! I booked us a table for seven.", true, now - 45 * minute),
    message("m3", "maya", "Perfect, see you at seven!", false, now - 12 * minute),
  ],
  jordan: [
    message("m4", "jordan", "The trail was unreal today", false, now - 3 * hour),
    message("m5", "jordan", "Sent you the photos from the hike", false, now - 2 * hour),
    message("m6", "jordan", "Those views! We have to go back in the fall.", true, now - 90 * minute),
  ],
  family: [
    message("m7", "family", "Sunday dinner is at 6, don't be late", false, now - 1 * day - 3 * hour, "read", "Mom"),
    message("m8", "family", "I'll bring dessert", true, now - 1 * day - 2 * hour),
    message("m9", "family", "I'll pick up the wine on my way", false, now - 1 * day - 1 * hour, "read", "Dad"),
  ],
  dentist: [
    message("m10", "dentist", "Reminder: your appointment is Thursday at 10:00 AM. Reply C to confirm.", false, now - 3 * day),
    message("m11", "dentist", "C", true, now - 3 * day + 5 * minute, "delivered"),
  ],
  bank: [
    message("m12", "bank", "Your verification code is 482913. Never share this code.", false, now - 4 * day),
  ],
  sam: [
    message("m13", "sam", "Did you get the concert tickets?", false, now - 12 * day - 1 * hour),
    message("m14", "sam", "The tickets are booked!", false, now - 12 * day),
    message("m15", "sam", "Amazing, can't wait!", true, now - 12 * day + 10 * minute),
  ],
  bookclub: [
    message("m16", "bookclub", "I finished chapter 9 and I have thoughts", false, now - 21 * day, "read", "June"),
    message("m17", "bookclub", "No spoilers until Thursday!", true, now - 21 * day + 30 * minute),
  ],
  pharmacy: [
    message("m18", "pharmacy", "Your prescription is ready for pickup.", false, now - 40 * day),
  ],
};
