import { parseGeneration } from '../generate';
import { generateWithTools, type AiToolRound } from '../providers/tools';
import type { AiConfig, AiUsage, ChatMessage, GenerateResult } from '../types';
import type { PaymentDesk } from './payments';
import type { BookingPms } from './pms';
import { changingPrompt, stablePrompt } from './prompt';
import { BOOKING_TOOLS, runBookingTool } from './tools';

/** Search, quote, and room for one mistake. More means the model is stuck. */
const MAX_ROUNDS = 5;

/**
 * Answer one guest message. Quotes and payment links are written by our code, so the
 * model cannot change an amount. Any other amount or link it writes must already appear in
 * the tool results, room facts or our earlier messages; otherwise a person takes over.
 */
export async function runBookingAgent(args: {
  config: AiConfig;
  pms: BookingPms;
  messages: ChatMessage[];
  knowledge: string[];
  /** Only in a real chat. Without it, guests pay on the website. */
  desk?: PaymentDesk;
  generate?: typeof generateWithTools;
}): Promise<GenerateResult> {
  const { config, messages, generate = generateWithTools } = args;
  // Picking rooms, then showing them, needs the same prices twice in one turn.
  const searches = new Map<string, ReturnType<BookingPms['search']>>();
  const pms: BookingPms = {
    ...args.pms,
    search: (input) => {
      const key = JSON.stringify(input);
      const result = searches.get(key) ?? args.pms.search(input);
      searches.set(key, result);
      return result;
    },
  };
  const stable = stablePrompt(pms.rooms, config.systemPrompt);
  const changing = changingPrompt(args.knowledge);
  const sources = [
    ...pms.rooms.map((room) => room.facts),
    ...args.knowledge,
    config.systemPrompt ?? '',
    ...messages.filter((m) => m.role === 'assistant').map((m) => m.content),
  ];
  const rounds: AiToolRound[] = [];
  let usage: AiUsage | null = null;
  let correction = '';
  const questions = new Set<string>();
  const forHost = () =>
    questions.size > 0 ? { hostQuestion: [...questions].join(' ') } : {};
  const handoff = (text = ''): GenerateResult => ({
    text,
    handoff: true,
    usage,
  });

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const step = await generate({
      config,
      stablePrompt: stable,
      changingPrompt: changing + correction,
      messages,
      rounds,
      tools: BOOKING_TOOLS,
    });
    usage = addUsage(usage, step.usage);

    if (step.calls.length === 0) {
      const reply = parseGeneration(step.text, usage);
      if (reply.handoff) return handoff();
      const unknown = unsupportedClaims(reply.text, sources);
      if (unknown.length === 0) return { ...reply, ...forHost() };
      if (correction) return handoff();
      correction = `\n\nYour last draft was not sent: it contained ${unknown.join(', ')}, which no tool returned. Use only amounts and links from tools, or leave them out.`;
      // Claude rejects its earlier thinking once the prompt before it changes.
      for (const past of rounds) delete past.raw;
      continue;
    }

    const outcomes = await Promise.all(
      step.calls.map((call) => runBookingTool(pms, messages, call, args.desk))
    );
    for (const outcome of outcomes)
      if ('hostQuestion' in outcome && outcome.hostQuestion)
        questions.add(outcome.hostQuestion);
    const final = outcomes.find((o) => 'reply' in o);
    if (final && 'reply' in final)
      return final.handoff
        ? handoff(final.reply)
        : {
            text: final.reply,
            handoff: false,
            usage,
            ...forHost(),
            ...(final.message ? { message: final.message } : {}),
            ...(final.fallback ? { fallback: final.fallback } : {}),
          };
    const results = outcomes.map((o) => ('result' in o ? o.result : ''));
    sources.push(...results);
    rounds.push({ text: step.text, calls: step.calls, results, raw: step.raw });
  }
  return handoff();
}

/** Amounts and links in a reply that nothing we gave the model supports. */
export function unsupportedClaims(text: string, sources: string[]): string[] {
  const all = sources.join('\n');
  const known = new Set((all.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map(toNumber));
  const amounts = [
    ...text.matchAll(
      /(?:₹|\brs\.?|\binr)\s*(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s*(?:₹|\/-|\brs\b|\binr\b|\brupees?\b|रुपये|रुपए)/gi
    ),
  ];
  return [
    ...amounts
      .filter((m) => !known.has(toNumber(m[1] ?? m[2])))
      .map((m) => m[0].trim()),
    ...(text.match(/(?:https?:\/\/|www\.)\S+/gi) ?? []).filter(
      (url) => !all.includes(url.replace(/[).,!?*]+$/, ''))
    ),
  ];
}
const toNumber = (value: string) => Number(value.replace(/,/g, ''));

function addUsage(a: AiUsage | null, b: AiUsage | null): AiUsage | null {
  if (!a || !b) return a ?? b;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}
