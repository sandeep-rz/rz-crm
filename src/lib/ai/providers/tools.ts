import {
  AiError,
  type AiConfig,
  type AiUsage,
  type ChatMessage,
} from '../types';
import {
  MAX_OUTPUT_TOKENS,
  aiRequestTimeoutMs,
  anthropicLimits,
  openAiLimits,
} from '../defaults';
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
} from './shared';
import { OPENAI_URL } from './openai';
import { postOpenAiCompatible } from './openai-compatible';
import {
  ANTHROPIC_URL,
  ANTHROPIC_VERSION,
  normalizeForAnthropic,
} from './anthropic';

/** A function the model may call. `parameters` is a JSON Schema object. */
export interface AiTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface AiToolCall {
  id: string;
  name: string;
  /** Null when the model sent arguments that are not a JSON object. */
  args: Record<string, unknown> | null;
}
/** One completed round: what the model asked for and what each tool returned. */
export interface AiToolRound {
  text: string;
  calls: AiToolCall[];
  /** Same order as `calls`. */
  results: string[];
  /** See `ToolReply.raw`. */
  raw?: unknown[];
}
export interface ToolReply {
  text: string;
  calls: AiToolCall[];
  usage: AiUsage | null;
  /** Anthropic's reply as sent, so its thinking can go back unchanged with the results. */
  raw?: unknown[];
}

interface ToolArgs {
  config: AiConfig;
  /** Same for every message of an account, so providers can cache it. */
  stablePrompt: string;
  /** Changes between messages (date, retrieved excerpts). Sent last. */
  changingPrompt: string;
  messages: ChatMessage[];
  rounds: AiToolRound[];
  tools: AiTool[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function parseArgs(raw: unknown): Record<string, unknown> | null {
  if (isObject(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Ask the account's model for its next step: text, tool calls, or both. */
export async function generateWithTools(args: ToolArgs): Promise<ToolReply> {
  const reply =
    args.config.provider === 'anthropic'
      ? await anthropicStep(args)
      : await openAiStep(args);
  if (!reply.text && reply.calls.length === 0)
    throw new AiError('The AI provider returned an empty response.', {
      code: 'empty_response',
    });
  return reply;
}

async function openAiStep(args: ToolArgs): Promise<ToolReply> {
  const { config } = args;
  const timeoutMs = aiRequestTimeoutMs();
  const body = {
    model: config.model,
    messages: [
      {
        role: 'system',
        content: `${args.stablePrompt}\n\n${args.changingPrompt}`,
      },
      ...mergeConsecutive(args.messages),
      ...args.rounds.flatMap((round) => [
        {
          role: 'assistant',
          content: round.text || null,
          tool_calls: round.calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: {
              name: call.name,
              arguments: JSON.stringify(call.args ?? {}),
            },
          })),
        },
        ...round.calls.map((call, i) => ({
          role: 'tool',
          tool_call_id: call.id,
          content: round.results[i],
        })),
      ]),
    ],
    tools: args.tools.map((tool) => ({ type: 'function', function: tool })),
  };

  let res: Response;
  if (config.provider === 'openai_compatible') {
    res = await postOpenAiCompatible(
      { apiKey: config.apiKey, baseUrl: config.baseUrl, timeoutMs },
      { ...body, max_tokens: MAX_OUTPUT_TOKENS }
    );
  } else {
    res = await post(
      OPENAI_URL,
      { Authorization: `Bearer ${config.apiKey}` },
      { ...body, ...openAiLimits(config.model, true) },
      timeoutMs,
      'OpenAI'
    );
  }

  const data = (await res.json().catch(() => null)) as {
    choices?: {
      message?: {
        content?: unknown;
        tool_calls?: {
          id?: string;
          function?: { name?: string; arguments?: unknown };
        }[];
      };
    }[];
    usage?: Record<string, unknown>;
  } | null;
  const message = data?.choices?.[0]?.message;
  return {
    text: typeof message?.content === 'string' ? message.content.trim() : '',
    calls: (message?.tool_calls ?? []).map((call, i) => ({
      id: call.id || `call_${args.rounds.length}_${i}`,
      name: call.function?.name ?? '',
      args: parseArgs(call.function?.arguments),
    })),
    usage: normalizeUsage({
      prompt: data?.usage?.prompt_tokens,
      completion: data?.usage?.completion_tokens,
      total: data?.usage?.total_tokens,
    }),
  };
}

async function anthropicStep(args: ToolArgs): Promise<ToolReply> {
  const { config } = args;
  const res = await post(
    ANTHROPIC_URL,
    { 'x-api-key': config.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
    {
      model: config.model,
      ...anthropicLimits(config.model),
      system: [
        {
          type: 'text',
          text: args.stablePrompt,
          // Guests often take more than the default 5 minutes to answer.
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
        { type: 'text', text: args.changingPrompt },
      ],
      tools: args.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      })),
      messages: [
        ...normalizeForAnthropic(args.messages),
        ...args.rounds.flatMap((round) => [
          {
            role: 'assistant',
            content: round.raw ?? [
              ...(round.text ? [{ type: 'text', text: round.text }] : []),
              ...round.calls.map((call) => ({
                type: 'tool_use',
                id: call.id,
                name: call.name,
                input: call.args ?? {},
              })),
            ],
          },
          {
            role: 'user',
            content: round.calls.map((call, i) => ({
              type: 'tool_result',
              tool_use_id: call.id,
              content: round.results[i],
            })),
          },
        ]),
      ],
    },
    aiRequestTimeoutMs(),
    'Anthropic'
  );
  const data = (await res.json().catch(() => null)) as {
    content?: {
      type?: string;
      text?: string;
      id?: string;
      name?: string;
      input?: unknown;
    }[];
    usage?: Record<string, unknown>;
  } | null;
  const blocks = data?.content ?? [];
  return {
    raw: blocks,
    text: blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('')
      .trim(),
    calls: blocks
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({
        id: b.id ?? '',
        name: b.name ?? '',
        args: parseArgs(b.input),
      })),
    usage: normalizeUsage({
      prompt:
        Number(data?.usage?.input_tokens ?? 0) +
        Number(data?.usage?.cache_read_input_tokens ?? 0) +
        Number(data?.usage?.cache_creation_input_tokens ?? 0),
      completion: data?.usage?.output_tokens,
    }),
  };
}

async function post(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  provider: string
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw toNetworkError(err);
  }
  if (!res.ok) throw await providerHttpError(provider, res);
  return res;
}
