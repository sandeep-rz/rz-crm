import type { ChatMessage, GenerateResult } from '../types';
import {
  photosMessage,
  roomDetails,
  roomRules,
  stayButton,
  withButtons,
  type BookingTap,
} from './cards';
import type { PaymentDesk } from './payments';
import type { BookingPms } from './pms';
import { runBookingTool } from './tools';

/** Answer a button tap with live data and no AI call. */
export async function answerTap(
  pms: BookingPms,
  history: ChatMessage[],
  tap: BookingTap,
  desk?: PaymentDesk
): Promise<GenerateResult> {
  const say = (text: string, message?: GenerateResult['message']) => ({
    text,
    handoff: false,
    usage: null,
    ...(message ? { message } : {}),
  });
  if (tap.action === 'change')
    return say(
      'Sure. What would you like to change: the dates, the number of guests or the room?'
    );

  const room = pms.rooms.find((r) => r.id === tap.roomId);
  if (!room)
    return say(
      'Sorry, this room cannot be booked online right now. Shall I look for another one?'
    );
  if (tap.action === 'details') {
    const text = roomDetails(room);
    return say(
      text,
      withButtons(
        text,
        [
          stayButton('choose', tap),
          photosMessage(room, tap) ? stayButton('photos', tap) : null,
          stayButton('rules', tap),
        ],
        room.image
      )
    );
  }
  if (tap.action === 'rules') {
    const text = roomRules(room);
    return say(text, withButtons(text, [stayButton('choose', tap)]));
  }
  if (tap.action === 'photos') {
    const sorry = `Sorry, I can't show more photos of *${room.name}* here right now.`;
    const message = photosMessage(room, tap);
    if (!message) return say(sorry);
    return {
      ...say(`I sent the guest photos of *${room.name}*.`, message),
      fallback: sorry,
    };
  }

  const pay =
    tap.action === 'advance' || tap.action === 'full' ? tap.action : null;
  const call = {
    id: 'tap',
    name: pay || tap.action === 'book' ? 'send_booking_link' : 'show_quote',
    args: {
      ...(pay ? { pay } : {}),
      check_in: tap.check_in,
      check_out: tap.check_out,
      rooms: [
        {
          room: room.ref,
          adults: tap.adults,
          children: tap.children,
          infants: tap.infants,
          pets: tap.pets,
        },
      ],
      ...(tap.offer ? { offer: tap.offer } : {}),
    },
  };
  const outcome = await runBookingTool(pms, history, call, desk);
  if ('result' in outcome)
    return say(
      `Sorry, *${room.name}* is no longer available like this. Shall I look for other rooms or dates?`
    );
  return {
    text: outcome.reply,
    handoff: outcome.handoff ?? false,
    usage: null,
    ...(outcome.message ? { message: outcome.message } : {}),
    ...(outcome.fallback ? { fallback: outcome.fallback } : {}),
  };
}
