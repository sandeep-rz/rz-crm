import { MetaApiError } from '@/lib/whatsapp/meta-api';
import type { Guests } from './pms';
import { money, showGuests } from './tools';

/** What a guest reads in the chat once the booking exists. */
export function bookedMessage(booking: {
  title: string;
  rooms: string[];
  dates: string;
  guests: Guests;
  /** Rupees. */
  paid: number;
  total: number;
  url: string | null;
}): string {
  const balance = Math.round((booking.total - booking.paid) * 100) / 100;
  return [
    booking.title,
    [
      ...booking.rooms.map((name) => `*${name}*`),
      booking.dates,
      showGuests(booking.guests),
      booking.paid > 0 && `Paid: ${money(booking.paid)}`,
      balance > 0 && `Balance: ${money(balance)}`,
    ]
      .filter(Boolean)
      .join('\n'),
    booking.url && `See your booking: ${booking.url}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * WhatsApp refused the message, or the connection to it broke. After a broken connection the
 * message may still have arrived, but a confirmation twice is better than none.
 */
export const shouldSendAgain = (err: unknown) =>
  err instanceof MetaApiError ||
  (err instanceof TypeError && err.message === 'fetch failed');
