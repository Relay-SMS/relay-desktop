/**
 * Mock conversations and messages for the scaffold shell. All names,
 * numbers and texts are fictional placeholders so the three panes can be
 * seen and clicked through before phone sync lands; the sync phase
 * replaces this module with reads from the local SQLite cache (see
 * `db.ts`). Phone numbers are fictional 555 numbers.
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
    phoneNumber: "(555) 014-8821",
    lastMessage: "Perfect, see you at seven!",
    lastMessageAt: now - 12 * minute,
    unread: 2,
  },
  {
    id: "jordan",
    title: "Jordan Lee",
    isGroup: false,
    participants: ["Jordan Lee"],
    phoneNumber: "(555) 017-4309",
    lastMessage: "Have you seen the very first YouTube video? https://www.youtube.com/watch?v=jNQXAC9IVRw",
    lastMessageAt: now - 30 * minute,
    unread: 0,
  },
  {
    id: "delivery",
    title: "Parcel Delivery",
    isGroup: false,
    participants: ["Parcel Delivery"],
    phoneNumber: "77212",
    isContact: false,
    lastMessage: "Your package is out for delivery and will arrive today by 8 PM.",
    lastMessageAt: now - 5 * hour,
    unread: 1,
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
    id: "deals",
    title: "Daily Deals",
    isGroup: false,
    participants: ["Daily Deals"],
    phoneNumber: "DEALS",
    isContact: false,
    lastMessage: "FLASH SALE: 50% off everything, today only! Shop now. Reply STOP to opt out.",
    lastMessageAt: now - 1 * day - 1 * hour,
    unread: 3,
  },
  {
    id: "dentist",
    title: "Riverside Dentist",
    isGroup: false,
    participants: ["Riverside Dentist"],
    phoneNumber: "(555) 011-7780",
    lastMessage: "Reminder: your appointment is Thursday at 10:00 AM. Reply C to confirm.",
    lastMessageAt: now - 3 * day,
    unread: 0,
  },
  {
    id: "bank",
    title: "Bank Alerts",
    isGroup: false,
    participants: ["Bank Alerts"],
    phoneNumber: "87263",
    isContact: false,
    lastMessage: "Your verification code is 482913. Never share this code.",
    lastMessageAt: now - 4 * day,
    unread: 0,
  },
  {
    id: "roofing",
    title: "Maria — Roofing Pros",
    isGroup: false,
    participants: ["Maria — Roofing Pros"],
    phoneNumber: "(555) 019-3345",
    isContact: false,
    lastMessage:
      "Hi, it's Maria with Roofing Pros. We're doing no-cost roof inspections in your area this week. Interested in a free estimate?",
    lastMessageAt: now - 2 * day,
    unread: 1,
  },
  {
    id: "unknown",
    title: "Unknown",
    isGroup: false,
    participants: ["Unknown"],
    isContact: false,
    lastMessage: "Hello? Is anyone there?",
    lastMessageAt: now - 6 * day,
    unread: 0,
  },
  {
    id: "sam",
    title: "Sam Rivera",
    isGroup: false,
    participants: ["Sam Rivera"],
    phoneNumber: "(555) 013-9024",
    lastMessage: "The tickets are booked!",
    lastMessageAt: now - 12 * day,
    unread: 0,
  },
  {
    id: "bookclub",
    title: "Book Club",
    isGroup: true,
    participants: ["Priya", "Tom", "June"],
    lastMessage: "June: I looked up the author — fascinating life https://en.wikipedia.org/wiki/Jane_Austen",
    lastMessageAt: now - 21 * day + 45 * minute,
    unread: 0,
  },
  {
    id: "pharmacy",
    title: "Pharmacy",
    isGroup: false,
    participants: ["Pharmacy"],
    phoneNumber: "(555) 016-2217",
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
    // Link preview demo (YouTube oEmbed path): the first YouTube video,
    // stable since 2005.
    message(
      "m24",
      "jordan",
      "Have you seen the very first YouTube video? https://www.youtube.com/watch?v=jNQXAC9IVRw",
      false,
      now - 30 * minute,
    ),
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
  delivery: [
    message("m19", "delivery", "Your order has shipped! Your tracking number is 1Z8842W903.", false, now - 1 * day),
    message("m20", "delivery", "Your package is out for delivery and will arrive today by 8 PM.", false, now - 5 * hour),
  ],
  deals: [
    message("m21", "deals", "FLASH SALE: 50% off everything, today only! Shop now. Reply STOP to opt out.", false, now - 1 * day - 1 * hour),
  ],
  roofing: [
    message("m22", "roofing", "Hi, it's Maria with Roofing Pros. We're doing no-cost roof inspections in your area this week. Interested in a free estimate?", false, now - 2 * day),
  ],
  unknown: [
    message("m23", "unknown", "Hello? Is anyone there?", false, now - 6 * day),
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
    // Link preview demo (generic Open Graph path): a stable Wikipedia
    // article with a title, description and image.
    message(
      "m25",
      "bookclub",
      "I looked up the author — fascinating life https://en.wikipedia.org/wiki/Jane_Austen",
      false,
      now - 21 * day + 45 * minute,
      "read",
      "June",
    ),
  ],
  pharmacy: [
    message("m18", "pharmacy", "Your prescription is ready for pickup.", false, now - 40 * day),
  ],
};
