import { normalizePhone } from '@/lib/whatsapp/phone-utils';

/**
 * Live WhatsApp booking-agent allowlist.
 *
 * Empty phone list = booking agent stays playground-only. A listed
 * guest can use the booking agent even when the account auto-reply
 * switch is off, so one tester can try it without turning the bot on
 * for every other guest.
 *
 * `AI_BOOKING_AGENT_LIVE_PHONES` — comma-separated WhatsApp numbers.
 * A 10-digit national number matches the stored E.164 digits form.
 *
 * `AI_BOOKING_AGENT_LIVE_ACCOUNT_IDS` — optional comma-separated
 * workspace ids. When set, the phone must also belong to one of those
 * workspaces.
 */
export function isBookingAgentLiveTarget(args: {
  accountId: string;
  phone: string | null | undefined;
}): boolean {
  const phones = listedValues(process.env.AI_BOOKING_AGENT_LIVE_PHONES).map(
    normalizePhone
  );
  if (phones.length === 0) return false;

  const contact = normalizePhone(args.phone ?? '');
  if (
    !contact ||
    !phones.some((allowed) => phonesMatchAllowlist(contact, allowed))
  )
    return false;

  const accounts = listedValues(process.env.AI_BOOKING_AGENT_LIVE_ACCOUNT_IDS);
  if (accounts.length === 0) return true;
  return accounts.includes(args.accountId);
}

function listedValues(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function phonesMatchAllowlist(contact: string, allowed: string): boolean {
  if (!allowed) return false;
  if (contact === allowed) return true;
  const shorter = contact.length < allowed.length ? contact : allowed;
  const longer = contact.length < allowed.length ? allowed : contact;
  return shorter.length >= 10 && longer.endsWith(shorter);
}
