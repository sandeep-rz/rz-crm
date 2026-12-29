import type { SupabaseClient } from '@supabase/supabase-js';
import { engineSendText } from '@/lib/flows/meta-send';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { bookedMessage } from './confirmation';
import { loadBookingPms, type WebsiteBooking } from './pms';
import { showDate } from './tools';

interface LinkRow {
  conversation_id: string;
  pms_property_id: string;
  account_id: string;
  contact_id: string;
  user_id: string;
  created_at: string;
  confirmed_reservation_id: string | null;
  next_check_at: string;
}
const TABLE = 'booking_links';
const COLUMNS =
  'conversation_id,pms_property_id,account_id,contact_id,user_id,created_at,confirmed_reservation_id,next_check_at';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Same limit as the trigger in migration 123. */
const LINK_LIFE = 3 * DAY;
const inFuture = (ms: number) => new Date(Date.now() + ms).toISOString();

/** Remember the chat when `text` carries a website booking link. Never throws. */
export async function rememberBookingLink(
  db: SupabaseClient,
  chat: {
    accountId: string;
    conversationId: string;
    contactId: string;
    userId: string;
  },
  text: string
): Promise<void> {
  const propertyId = /https:\/\/\S+\/properties\/(\d+)\/checkout\?/.exec(
    text
  )?.[1];
  if (!propertyId) return;
  try {
    const { data: property, error } = await db
      .from('pms_properties')
      .select('id')
      .eq('account_id', chat.accountId)
      .eq('external_property_id', propertyId)
      .eq('status', 'active')
      .maybeSingle();
    if (error) throw error;
    if (!property) return;
    const { data: known, error: knownError } = await db
      .from(TABLE)
      .select('created_at')
      .eq('conversation_id', chat.conversationId)
      .eq('pms_property_id', property.id)
      .maybeSingle();
    if (knownError) throw knownError;
    // Asking for the link again must not hide a booking made with the first one.
    if (known && Date.now() - Date.parse(known.created_at) < LINK_LIFE) return;
    const { error: saveError } = await db.from(TABLE).upsert(
      {
        conversation_id: chat.conversationId,
        pms_property_id: property.id,
        account_id: chat.accountId,
        contact_id: chat.contactId,
        user_id: chat.userId,
        created_at: new Date().toISOString(),
      },
      { onConflict: 'conversation_id,pms_property_id' }
    );
    if (saveError) throw saveError;
  } catch (err) {
    console.error('[booking link] chat was not remembered:', err);
  }
}

/** Confirms website bookings in the chat that got the link. */
export async function checkDueBookingLinks(
  db: SupabaseClient,
  deadline: number
): Promise<void> {
  const { data, error } = await db
    .from(TABLE)
    .select(COLUMNS)
    .lte('next_check_at', new Date().toISOString())
    .order('next_check_at')
    .limit(10);
  if (error) throw error;
  for (const row of (data ?? []) as LinkRow[]) {
    if (Date.now() > deadline) break;
    // One worker takes it. If that worker dies, it is tried again in 3 minutes.
    const { data: mine } = await update(db, row, {
      next_check_at: inFuture(3 * MINUTE),
    })
      .eq('next_check_at', row.next_check_at)
      .select('conversation_id');
    if (!mine?.length) continue;
    try {
      await confirm(db, row);
    } catch (err) {
      console.error('[booking link] check failed:', err);
    }
  }
}

async function confirm(db: SupabaseClient, row: LinkRow): Promise<void> {
  const stop = () => save(db, row, { next_check_at: null });
  if (Date.now() - Date.parse(row.created_at) > LINK_LIFE) return stop();
  const [contact, property, lastInbound, pms] = await Promise.all([
    db.from('contacts').select('phone').eq('id', row.contact_id).maybeSingle(),
    db
      .from('pms_properties')
      .select('external_property_id')
      .eq('id', row.pms_property_id)
      .maybeSingle(),
    db
      .from('messages')
      .select('created_at')
      .eq('conversation_id', row.conversation_id)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1),
    loadBookingPms(db, row.account_id),
  ]);
  const failed = contact.error || property.error || lastInbound.error;
  if (failed) throw failed;
  const phone = normalizePhone(contact.data?.phone ?? '');
  const heardAt = lastInbound.data?.[0]?.created_at;
  // WhatsApp takes a normal message only within 24 hours. The guest still has the email.
  if (
    !pms ||
    !phone ||
    !property.data ||
    !heardAt ||
    Date.now() - Date.parse(heardAt) > DAY
  )
    return stop();

  const booking = await pms.findBooking({
    property_id: Number(property.data.external_property_id),
    phone,
    since: new Date(row.created_at).toISOString(),
  });
  // Somebody else's booking, or one the guest already knows about.
  if (!booking || booking.reservation_id === row.confirmed_reservation_id)
    return stop();

  const told = await toldByHost(db, row, booking);
  if (told === 'wait')
    return save(db, row, { next_check_at: inFuture(MINUTE) });
  // Saved before sending, so a crash can never confirm twice.
  await save(db, row, {
    confirmed_reservation_id: booking.reservation_id,
    next_check_at: null,
  });
  if (told) return;
  try {
    await engineSendText({
      accountId: row.account_id,
      userId: row.user_id,
      conversationId: row.conversation_id,
      contactId: row.contact_id,
      text: websiteBookedMessage(booking),
      aiGenerated: true,
    });
  } catch (err) {
    // Refused for sure, so sending again cannot repeat a message.
    if (!(err instanceof MetaApiError)) throw err;
    console.warn('[booking link] confirmation was refused:', err.message);
    await save(db, row, {
      confirmed_reservation_id: row.confirmed_reservation_id,
      next_check_at: inFuture(5 * MINUTE),
    });
  }
}

/** Whether the host's own automation already messaged this chat about the booking. */
async function toldByHost(
  db: SupabaseClient,
  row: LinkRow,
  booking: WebsiteBooking
): Promise<boolean | 'wait'> {
  const id = booking.reservation_id;
  const [events, reservations] = await Promise.all([
    db
      .from('pms_webhook_events')
      .select('status,retryable,created_at')
      .eq('account_id', row.account_id)
      .eq('pms_property_id', row.pms_property_id)
      .eq('event_type', 'reservation.confirmed')
      .eq('external_resource_id', id)
      .order('created_at', { ascending: false })
      .limit(1),
    db
      .from('pms_reservations')
      .select('id')
      .eq('account_id', row.account_id)
      .in('external_reservation_id', [id, `rz-parent:${id}`]),
  ]);
  if (events.error || reservations.error)
    throw events.error ?? reservations.error;
  const event = events.data?.[0];
  if (!event) return false;
  if (
    event.status === 'received' ||
    event.status === 'processing' ||
    // A short problem. The automation still runs after the next try.
    (event.status === 'failed' &&
      event.retryable &&
      Date.now() - Date.parse(event.created_at) < 10 * MINUTE)
  )
    return 'wait';
  if (!reservations.data?.length) return false;

  const { data: jobs, error } = await db
    .from('automation_trigger_jobs')
    .select('status,retryable')
    .eq('account_id', row.account_id)
    .eq('trigger_type', 'reservation_confirmed')
    .in(
      'pms_reservation_id',
      reservations.data.map((r) => r.id)
    );
  if (error) throw error;
  if (!jobs?.length) return false;
  if (
    jobs.some(
      (job) =>
        job.status === 'scheduled' ||
        job.status === 'processing' ||
        (job.status === 'failed' && job.retryable)
    )
  )
    return 'wait';
  // An automation may only add a tag or wait a day, so look for a real message.
  const { data: sent, error: sentError } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', row.conversation_id)
    .eq('sender_type', 'bot')
    .eq('ai_generated', false)
    .gte('created_at', event.created_at)
    .limit(1);
  if (sentError) throw sentError;
  return !!sent?.length;
}

function websiteBookedMessage(booking: WebsiteBooking): string {
  const sum = (key: 'adults' | 'children' | 'infants' | 'pets') =>
    booking.rooms.reduce((total, room) => total + (room[key] ?? 0), 0);
  return bookedMessage({
    title: '✅ Your booking is confirmed!',
    rooms: booking.rooms.map((room) => room.name),
    dates: `${showDate(booking.check_in)} to ${showDate(booking.check_out)}`,
    guests: {
      adults: sum('adults'),
      children: sum('children'),
      infants: sum('infants'),
      pets: sum('pets'),
    },
    paid: booking.paid,
    total: booking.total,
    url: booking.booking_url,
  });
}

const update = (db: SupabaseClient, row: LinkRow, patch: Partial<LinkPatch>) =>
  db
    .from(TABLE)
    .update(patch)
    .eq('conversation_id', row.conversation_id)
    .eq('pms_property_id', row.pms_property_id);
type LinkPatch = {
  next_check_at: string | null;
  confirmed_reservation_id: string | null;
};
async function save(
  db: SupabaseClient,
  row: LinkRow,
  patch: Partial<LinkPatch>
): Promise<void> {
  const { error } = await update(db, row, patch);
  if (error) throw error;
}
