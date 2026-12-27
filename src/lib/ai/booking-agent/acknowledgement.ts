import { isOnlyPhrases, plainWords } from '@/lib/whatsapp/plain-words';
import type { ChatMessage } from '../types';

// Words that can also mean yes, so they count as an answer after a question.
const OKAY =
  'ok,okay,okey,okie,k,alright,fine,cool,great,nice,perfect,good,awesome,noted,got it,sounds good,hm,acha,accha,achha,theek,thik,theek hai,thik hai,theek h,thik h,ठीक है,अच्छा,ओके'.split(
    ','
  );
const THANKS =
  'thanks,thank you,thankyou,thank u,thanku,thnx,thx,tnx,ty,tysm,dhanyavad,dhanyawad,shukriya,धन्यवाद,शुक्रिया,bye,good night'.split(
    ','
  );
const EXTRAS = 'so much,very much,a lot,sir,madam,maam,ji,bro,bhai'.split(',');

function kind(text: string): 'okay' | 'thanks' | null {
  if (/[?？❓👋]/u.test(text)) return null;
  // Only emojis. Folded hands mean thanks, a thumbs up can mean yes.
  if (!plainWords(text)) return /^[🙏\s]+$/u.test(text) ? 'thanks' : 'okay';
  if (isOnlyPhrases(text, EXTRAS)) return null;
  if (isOnlyPhrases(text, [...THANKS, ...EXTRAS])) return 'thanks';
  return isOnlyPhrases(text, [...OKAY, ...THANKS, ...EXTRAS]) ? 'okay' : null;
}

/**
 * True when the guest only wrote something like "ok", "thanks" or 👍 and
 * nobody is waiting for an answer. Looks at everything since our last
 * message, so a question sent just before "thanks" is still answered.
 */
export function needsNoReply(messages: ChatMessage[]): boolean {
  const last = messages.findLastIndex((m) => m.role === 'assistant');
  const kinds = messages.slice(last + 1).map((m) => kind(m.content));
  if (kinds.length === 0 || kinds.includes(null)) return false;
  const asked = last >= 0 && messages[last].content.includes('?');
  return !asked || !kinds.includes('okay');
}
