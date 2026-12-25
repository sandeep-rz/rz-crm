import type { ContentType, SenderType } from '@/types';

/**
 * Formatting for inbound customer-message push alerts. Kept free of
 * React and browser globals so the rules stay unit-testable in Node.
 */

/** Body text is cut to roughly this many characters. */
export const BODY_MAX_CHARS = 120;

/** The subset of `Message` the formatter needs. */
export interface NotifiableMessage {
  id: string;
  conversation_id: string;
  sender_type: SenderType;
  content_type: ContentType;
  content_text?: string | null;
}

export interface NotificationLabels {
  /** Title when the contact has no resolvable name. */
  fallbackTitle: string;
  image: string;
  audio: string;
  video: string;
  document: string;
  location: string;
  template: string;
}

export const DEFAULT_NOTIFICATION_LABELS: NotificationLabels = {
  fallbackTitle: 'New message',
  image: '📷 Photo',
  audio: '🎤 Voice message',
  video: '🎬 Video',
  document: '📄 Document',
  location: '📍 Location',
  template: '📋 Template',
};

export interface NotificationContent {
  title: string;
  body: string;
}

export function truncateBody(text: string, max = BODY_MAX_CHARS): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  const hard = collapsed.slice(0, max);
  const lastSpace = hard.lastIndexOf(' ');
  const cut = lastSpace > max * 0.6 ? hard.slice(0, lastSpace) : hard;
  return `${cut.trimEnd()}…`;
}

/**
 * Title = contact name (or a generic fallback); body = the text, or a
 * media descriptor with the caption appended when there is one.
 */
export function buildNotificationContent(
  msg: NotifiableMessage,
  contactName?: string | null,
  labels: NotificationLabels = DEFAULT_NOTIFICATION_LABELS
): NotificationContent {
  const title = contactName?.trim() || labels.fallbackTitle;
  const text = msg.content_text?.trim() ?? '';

  let body: string;
  switch (msg.content_type) {
    case 'image':
    case 'audio':
    case 'video':
    case 'document':
    case 'location':
    case 'template': {
      const label = labels[msg.content_type];
      body = text ? `${label} · ${text}` : label;
      break;
    }
    default:
      body = text;
  }

  return { title, body: truncateBody(body) };
}

/**
 * Display name for the notification title, in the order the inbox uses:
 * saved name, then WhatsApp username, then phone. Null when none exist.
 */
export function pickContactDisplayName(
  contact:
    | {
        name?: string | null;
        wa_username?: string | null;
        phone?: string | null;
      }
    | null
    | undefined
): string | null {
  if (!contact) return null;
  if (contact.name?.trim()) return contact.name.trim();
  if (contact.wa_username?.trim()) return `@${contact.wa_username.trim()}`;
  if (contact.phone?.trim()) return contact.phone.trim();
  return null;
}
