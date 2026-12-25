export const CONTACT_BLOCKED_CODE = 'contact_blocked';
export const CONTACT_BLOCKED_MESSAGE =
  'This contact is blocked and cannot receive messages, broadcasts, or automations.';

export function isContactBlocked(
  contact: { blocked_at?: string | null } | null | undefined
): boolean {
  return Boolean(contact?.blocked_at);
}
