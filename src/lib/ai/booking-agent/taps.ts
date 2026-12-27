import type { ChatMessage, GenerateResult } from '../types';
import { roomDetails, stayButton, withButtons, type BookingTap } from './cards';
import type { BookingPms } from './pms';
import { runBookingTool } from './tools';

/** Answer a button tap with live data and no AI call. */
export async function answerTap(
  pms: BookingPms,
  history: ChatMessage[],
  tap: BookingTap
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
    return say(text, withButtons(text, [stayButton('choose', tap)]));
  }

  const outcome = await runBookingTool(pms, history, {
    id: 'tap',
    name: tap.action === 'book' ? 'send_booking_link' : 'show_quote',
    args: {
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
  });
  if ('result' in outcome)
    return say(
      `Sorry, *${room.name}* is no longer available like this. Shall I look for other rooms or dates?`
    );
  return {
    text: outcome.reply,
    handoff: outcome.handoff ?? false,
    usage: null,
    ...(outcome.message ? { message: outcome.message } : {}),
  };
}
