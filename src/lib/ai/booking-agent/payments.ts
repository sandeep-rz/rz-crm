import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  engineSendBookingMessage,
  engineSendText,
} from '@/lib/flows/meta-send';
import { PmsProviderError } from '@/lib/integrations/pms/provider';
import { resolveWhatsAppConnection } from '@/lib/whatsapp/connection-resolver';
import type { InteractivePaymentPayload } from '@/lib/whatsapp/interactive';
import {
  cancelPaymentRequest,
  listPaymentConfigurations,
  MetaApiError,
} from '@/lib/whatsapp/meta-api';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { loadAiConfig } from '../config';
import {
  stayButton,
  withButtons,
  type BookingMessage,
  type StayChoice,
} from './cards';
import { bookedMessage } from './confirmation';
import {
  loadBookingPms,
  type BookingPms,
  type Quote,
  type QuoteInput,
} from './pms';

export interface PaymentGuest {
  name: string;
  email: string;
}
/** Kept with the payment, so later messages can name the stay. */
export interface PaymentChoice {
  stay: StayChoice;
  /** Room name as the guest saw it. */
  room: string;
  /** Dates as the guest saw them. */
  dates: string;
  pay: 'advance' | 'full';
  /** Rupees. */
  amount: number;
  total: number;
}
export interface PaymentRequestInput {
  propertyId: number;
  quoteInput: QuoteInput;
  quote: Quote;
  choice: PaymentChoice;
  guest: PaymentGuest;
  body: (expiresAt: string) => string;
}
export type PaymentOutcome =
  | { kind: 'ready'; message: InteractivePaymentPayload }
  | { kind: 'already_sent' | 'busy' | 'unavailable' };

/** What the agent can do about paying inside one WhatsApp chat. */
export interface PaymentDesk {
  /** The host chose a WhatsApp payment configuration for this property. */
  accepts(propertyId: number): Promise<boolean>;
  /** Details the guest already gave for an earlier payment in this chat. */
  lastGuest(): Promise<PaymentGuest | null>;
  request(input: PaymentRequestInput): Promise<PaymentOutcome>;
  /** The latest payment in this chat, read back from the host's gateway. */
  check(): Promise<PaymentUpdate | null>;
}
export interface PaymentUpdate {
  text: string;
  message?: BookingMessage;
}

type Status =
  'pending' | 'replaced' | 'expired' | 'booked' | 'cancelled' | 'not_confirmed';
interface PaymentRow {
  id: string;
  account_id: string;
  conversation_id: string;
  contact_id: string;
  user_id: string;
  reference: string;
  status: Status;
  choice: PaymentChoice;
  guest: PaymentGuest;
  expires_at: string;
  paid_at: string | null;
  next_check_at: string | null;
  created_at: string;
}
const TABLE = 'booking_payments';
const COLUMNS =
  'id,account_id,conversation_id,contact_id,user_id,reference,status,choice,guest,expires_at,paid_at,next_check_at,created_at';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const inFuture = (ms: number) => new Date(Date.now() + ms).toISOString();

export function createPaymentDesk(
  db: SupabaseClient,
  pms: BookingPms,
  chat: {
    accountId: string;
    conversationId: string;
    contactId: string;
    userId: string;
    /** The guest's WhatsApp number, with its country code. */
    phone: string;
  }
): PaymentDesk {
  const phone = normalizePhone(chat.phone);
  const configurationFor = async (propertyId: number) => {
    const { data, error } = await db
      .from('pms_properties')
      .select('whatsapp_payment_config')
      .eq('account_id', chat.accountId)
      .eq('external_property_id', String(propertyId))
      .eq('status', 'active')
      .limit(1);
    if (error) throw error;
    return (data?.[0]?.whatsapp_payment_config as string | null) ?? null;
  };
  const latest = async () => {
    const { data, error } = await db
      .from(TABLE)
      .select(COLUMNS)
      .eq('account_id', chat.accountId)
      .eq('conversation_id', chat.conversationId)
      .order('created_at', { ascending: false })
      .limit(1);
    if (error) throw error;
    return (data?.[0] as PaymentRow | undefined) ?? null;
  };

  return {
    accepts: async (propertyId) => {
      try {
        return !!phone && !!(await configurationFor(propertyId));
      } catch (err) {
        console.error('[booking payment] setting could not be read:', err);
        return false;
      }
    },
    lastGuest: async () => (await latest())?.guest ?? null,
    check: async () => {
      const row = await latest();
      if (!row || Date.now() - Date.parse(row.created_at) > DAY) return null;
      return (await resolvePayment(db, pms, row)) ?? currentState(db, row);
    },

    request: async (input) => {
      const { quote, choice } = input;
      const connection = await resolveWhatsAppConnection(db, {
        accountId: chat.accountId,
        conversationId: chat.conversationId,
      });
      const configuration = await configurationFor(input.propertyId);
      if (
        !configuration ||
        !connection.wabaId ||
        !(await isUsable(configuration, quote, {
          wabaId: connection.wabaId,
          accessToken: connection.accessToken,
        }))
      )
        return { kind: 'unavailable' };

      const open = await latest();
      if (open?.status === 'pending') {
        if (open.paid_at) return { kind: 'busy' };
        const payable = Date.parse(open.expires_at) > Date.now();
        if (payable && sameChoice(open.choice, choice))
          return { kind: 'already_sent' };
        if (payable) {
          const text = 'The earlier payment request is cancelled.';
          try {
            const { messageId } = await cancelPaymentRequest({
              phoneNumberId: connection.phoneNumberId,
              accessToken: connection.accessToken,
              to: phone,
              bodyText: text,
              reference: open.reference,
            });
            await db.from('messages').insert({
              conversation_id: chat.conversationId,
              sender_type: 'bot',
              content_type: 'text',
              content_text: text,
              message_id: messageId,
              status: 'sent',
              ai_generated: true,
            });
          } catch (err) {
            // Meta refuses when it is paid or being paid: never open a second one.
            if (err instanceof MetaApiError) return { kind: 'busy' };
            throw err;
          }
        }
        // Its time is over, but the money may have arrived without WhatsApp telling us.
        else if ((await pms.readPayment(open.id)).status !== 'expired')
          return { kind: 'busy' };
        await closeUnpaid(db, open.reference);
      }

      const started = await pms.startPayment({
        ...input.quoteInput,
        request_id: randomUUID(),
        pay: choice.pay,
        total: choice.total,
        amount: choice.amount,
        guest: { ...input.guest, phone: `+${phone}` },
      });
      const { city, postal_code } = started.seller;
      if (started.status !== 'pending' || !city || !postal_code)
        return { kind: 'unavailable' };

      const { error } = await db.from(TABLE).insert({
        id: started.id,
        account_id: chat.accountId,
        conversation_id: chat.conversationId,
        contact_id: chat.contactId,
        user_id: chat.userId,
        reference: started.reference,
        choice,
        guest: input.guest,
        expires_at: started.expires_at,
        next_check_at: inFuture(3 * MINUTE),
      });
      // Another tap opened one a moment ago.
      if (error?.code === '23505') return { kind: 'already_sent' };
      if (error) throw error;
      return {
        kind: 'ready',
        message: {
          kind: 'payment',
          body: input.body(started.expires_at),
          payment: {
            configuration,
            reference: started.reference,
            item: `${choice.pay === 'advance' ? 'Advance' : 'Full payment'} for your stay`,
            amountPaise: started.amount_paise,
            expiresAt: started.expires_at,
            seller: { name: started.seller.name, city, postal_code },
          },
        },
      };
    },
  };
}

/** Money must land in the account the PMS reads, or the booking is never confirmed. */
async function isUsable(
  name: string,
  quote: Quote,
  waba: { wabaId: string; accessToken: string }
): Promise<boolean> {
  try {
    const found = (await listPaymentConfigurations(waba)).find(
      (row) => row.name === name
    );
    const expected = quote.whatsapp_payment?.merchant_id;
    const usable =
      !!found?.active &&
      found.provider === 'razorpay' &&
      (!expected || !found.merchantId || found.merchantId === expected);
    if (!usable)
      console.warn(
        `[booking payment] WhatsApp configuration "${name}" is not active or is linked to another Razorpay account; sending the website link.`
      );
    return usable;
  } catch (err) {
    console.warn('[booking payment] configurations could not be read:', err);
    return false;
  }
}

const sameChoice = (a: PaymentChoice, b: PaymentChoice) =>
  a.pay === b.pay &&
  a.amount === b.amount &&
  stayButton('choose', a.stay)?.id === stayButton('choose', b.stay)?.id;

/** The request never reached the guest, or its pay button is gone. */
export async function closeUnpaid(db: SupabaseClient, reference: string) {
  const { error } = await db
    .from(TABLE)
    .update({ status: 'replaced', next_check_at: null })
    .eq('reference', reference)
    .eq('status', 'pending');
  if (error) throw error;
}

/**
 * Ask the PMS, and record the answer once. Returns what the guest should be told, or null
 * while the payment is open or when the guest was already told.
 */
export async function resolvePayment(
  db: SupabaseClient,
  pms: Pick<BookingPms, 'readPayment'>,
  row: PaymentRow
): Promise<PaymentUpdate | null> {
  if (['booked', 'cancelled', 'not_confirmed'].includes(row.status))
    return null;
  const state = await pms.readPayment(row.id);
  const paidFor = row.paid_at ? Date.now() - Date.parse(row.paid_at) : 0;
  if (
    state.status === 'pending' ||
    // WhatsApp saw the money, so give the gateway time before giving up.
    (state.status === 'expired' && row.paid_at && paidFor < 10 * MINUTE)
  ) {
    await checkLater(db, row);
    return null;
  }
  const missing = state.status === 'expired' && !!row.paid_at;
  const status: Status = missing ? 'not_confirmed' : state.status;
  const { data: claimed, error } = await db
    .from(TABLE)
    .update({ status, next_check_at: null })
    .eq('id', row.id)
    // An expired or replaced payment can still turn out to be paid.
    .in(
      'status',
      status === 'expired' ? ['pending'] : ['pending', 'expired', 'replaced']
    )
    .select('id');
  if (error) throw error;
  if (!claimed?.length || status === 'cancelled') return null;

  const { room, dates, amount, stay } = row.choice;
  if (status === 'booked')
    return {
      text: bookedMessage({
        title: '✅ Payment received. Your booking is confirmed!',
        rooms: [room],
        dates,
        guests: stay,
        paid: amount,
        total: row.choice.total,
        url: state.booking_url,
      }),
    };
  if (status === 'expired') {
    const text = `The time to pay for *${room}* has ended, so it is not booked. Would you like to try again?`;
    return {
      text,
      message: withButtons(text, [stayButton('choose', stay, 'Try again')]),
    };
  }

  await callHost(
    db,
    row,
    missing
      ? `WhatsApp reported a payment of ₹${amount} (${row.reference}) for ${room}, but it was not found in your Razorpay account. The booking was not made. Check which account the WhatsApp payment configuration is linked to.`
      : state.refund_by === 'bank'
        ? `The guest tried to pay ₹${amount} (${row.reference}) for ${room}, but the room was no longer available. The money was not collected and goes back on its own.`
        : `The guest paid ₹${amount} (${row.reference}) for ${room}, but the booking could not be made. Refund it from your Razorpay account.`
  );
  return {
    text: missing
      ? `We are still confirming your payment for *${room}*, so it is not booked yet. The host has been told and will reply here.`
      : `Sorry, *${room}* could not be booked, because it was no longer available when your payment came in. ${
          state.refund_by === 'bank'
            ? 'The payment was not collected, and your bank will release the money.'
            : 'The host has been told and will return your money.'
        }`,
  };
}

/** For a guest who asks again after the answer was already given. */
async function currentState(
  db: SupabaseClient,
  row: PaymentRow
): Promise<PaymentUpdate> {
  const { data } = await db
    .from(TABLE)
    .select('status')
    .eq('id', row.id)
    .maybeSingle();
  const { room } = row.choice;
  const texts: Record<Status, string> = {
    pending: `Your payment for *${room}* has not reached us yet. It can take a minute, and I will message you here as soon as it does.`,
    booked: `Your payment is received and *${room}* is booked.`,
    cancelled: `The booking for *${room}* was cancelled.`,
    not_confirmed: `*${room}* is not booked. The host has been told and will reply here.`,
    expired: `The time to pay for *${room}* has ended, so it is not booked.`,
    replaced: `The last payment request for *${room}* was cancelled, so it is not booked.`,
  };
  return { text: texts[(data?.status as Status) ?? row.status] };
}

async function checkLater(db: SupabaseClient, row: PaymentRow) {
  const old = Date.now() - Date.parse(row.created_at) > DAY;
  const { error } = await db
    .from(TABLE)
    .update({
      next_check_at: old
        ? null
        : inFuture(
            row.paid_at
              ? MINUTE
              : Date.parse(row.expires_at) > Date.now()
                ? 3 * MINUTE
                : 5 * MINUTE
          ),
    })
    .eq('id', row.id)
    .in('status', ['pending', 'expired', 'replaced']);
  if (error) throw error;
}

/** Stop the AI in this chat and leave the host a note, like any other handoff. */
async function callHost(db: SupabaseClient, row: PaymentRow, note: string) {
  const config = await loadAiConfig(db, row.account_id).catch(() => null);
  const { error } = await db
    .from('conversations')
    .update({ ai_autoreply_disabled: true, ai_handoff_summary: `⚠️ ${note}` })
    .eq('id', row.conversation_id)
    .eq('account_id', row.account_id);
  if (error) console.error('[booking payment] host was not told:', error);
  if (config?.handoffAgentId)
    await db
      .from('conversations')
      .update({ assigned_agent_id: config.handoffAgentId })
      .eq('id', row.conversation_id)
      .eq('account_id', row.account_id)
      .is('assigned_agent_id', null);
}

/** Check one payment and message the guest. Never throws: it is tried again later. */
async function settle(db: SupabaseClient, row: PaymentRow): Promise<void> {
  try {
    const pms = await loadBookingPms(db, row.account_id);
    if (!pms) return await checkLater(db, row);
    const update = await resolvePayment(db, pms, row);
    if (!update) return;
    try {
      await tellGuest(row, update);
    } catch (err) {
      // Refused for sure, so telling the guest again cannot repeat a message.
      if (!(err instanceof MetaApiError)) throw err;
      console.warn('[booking payment] update was refused:', err.message);
      if (Date.now() - Date.parse(row.created_at) < DAY)
        await db
          .from(TABLE)
          .update({ status: row.status, next_check_at: inFuture(5 * MINUTE) })
          .eq('id', row.id);
    }
  } catch (err) {
    console.error(
      '[booking payment] check failed:',
      row.reference,
      err instanceof PmsProviderError ? err.code : err
    );
    await checkLater(db, row).catch(() => undefined);
  }
}

async function tellGuest(row: PaymentRow, update: PaymentUpdate) {
  const target = {
    accountId: row.account_id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    contactId: row.contact_id,
    text: update.text,
  };
  if (update.message)
    await engineSendBookingMessage({ ...target, payload: update.message });
  else await engineSendText({ ...target, aiGenerated: true });
}

/** `statuses[]` entry with `type: "payment"`. */
export interface PaymentStatus {
  status: string;
  payment?: {
    reference_id?: string;
    transaction?: { status?: string };
  };
}

/** WhatsApp only says that something happened. The PMS decides what is true. */
export async function handlePaymentStatus(
  db: SupabaseClient,
  phoneNumberId: string | undefined,
  status: PaymentStatus
): Promise<void> {
  const reference = status.payment?.reference_id;
  if (!reference || !phoneNumberId) return;
  const [payment, connection] = await Promise.all([
    db.from(TABLE).select(COLUMNS).eq('reference', reference).maybeSingle(),
    db
      .from('whatsapp_config')
      .select('account_id')
      .eq('phone_number_id', phoneNumberId)
      .maybeSingle(),
  ]);
  if (payment.error || connection.error) throw new Error('status_write_failed');
  const row = payment.data as PaymentRow | null;
  // The host may take other payments with the same number.
  if (!row || row.account_id !== connection.data?.account_id) return;

  const transaction = status.payment?.transaction?.status;
  if (status.status === 'captured' || transaction === 'success') {
    const paid_at = row.paid_at ?? new Date().toISOString();
    const { error } = await db
      .from(TABLE)
      .update({ paid_at, next_check_at: inFuture(MINUTE) })
      .eq('id', row.id)
      .in('status', ['pending', 'expired', 'replaced']);
    if (error) throw new Error('status_write_failed');
    await settle(db, { ...row, paid_at });
    return;
  }
  if (transaction !== 'failed') return;
  const { data: first, error } = await db
    .from(TABLE)
    .update({ failure_told_at: new Date().toISOString() })
    .eq('id', row.id)
    .eq('status', 'pending')
    .is('failure_told_at', null)
    .select('id');
  if (error) throw new Error('status_write_failed');
  if (!first?.length) return;
  try {
    await tellGuest(row, {
      text: `The payment for *${row.choice.room}* did not go through. You can tap *Review and pay* above to try again.`,
    });
  } catch (err) {
    console.warn('[booking payment] failure notice was not sent:', err);
  }
}

/** Finds payments whose WhatsApp update never came, and tells guests whose time ran out. */
export async function checkDuePayments(
  db: SupabaseClient,
  deadline: number
): Promise<number> {
  const { data, error } = await db
    .from(TABLE)
    .select(COLUMNS)
    .lte('next_check_at', new Date().toISOString())
    .order('next_check_at')
    .limit(10);
  if (error) throw error;
  let checked = 0;
  for (const row of (data ?? []) as PaymentRow[]) {
    if (Date.now() > deadline) break;
    const { data: mine } = await db
      .from(TABLE)
      .update({ next_check_at: inFuture(3 * MINUTE) })
      .eq('id', row.id)
      .eq('next_check_at', row.next_check_at)
      .select('id');
    if (!mine?.length) continue;
    await settle(db, row);
    checked++;
  }
  return checked;
}
