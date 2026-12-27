/**
 * Starter flow templates.
 *
 * Pre-canned flows users can clone with one click instead of
 * building from scratch. Each template is a plain JS object describing
 * the same shape `/api/flows` PUT accepts — name, trigger config,
 * entry_node_id, fallback_policy, nodes[] — keyed by a stable
 * `slug`.
 *
 * The clone path (`/api/flows` POST with `template_slug`) creates a
 * NEW flow_row + flow_nodes rows for the user. `node_key`s are kept
 * verbatim (they're stable strings, not UUIDs, so cloning never
 * needs to rewrite edge references).
 *
 * Choosing a single static module over a DB-backed gallery for v1
 * because: (a) the set is small and changes with code releases, not
 * data; (b) keeps templates portable across self-hosted instances
 * without migrations; (c) editing in source is the lowest-friction
 * way to add the next template.
 */

import type {
  CollectInputNodeConfig,
  ConditionNodeConfig,
  FlowFallbackPolicy,
  HandoffNodeConfig,
  KeywordTriggerConfig,
  SendButtonsNodeConfig,
  SendListNodeConfig,
  SendMessageNodeConfig,
  StartNodeConfig,
} from './types';
import { getT } from '@/lib/i18n/translate';

export type FlowTemplateNodeType =
  | 'start'
  | 'send_message'
  | 'send_buttons'
  | 'send_list'
  | 'collect_input'
  | 'condition'
  | 'set_tag'
  | 'handoff'
  | 'end';

export interface FlowTemplateNode {
  node_key: string;
  node_type: FlowTemplateNodeType;
  config:
    | StartNodeConfig
    | SendMessageNodeConfig
    | SendButtonsNodeConfig
    | SendListNodeConfig
    | CollectInputNodeConfig
    | ConditionNodeConfig
    | HandoffNodeConfig
    | Record<string, unknown>;
}

export interface FlowTemplate {
  slug: string;
  name: string;
  description: string;
  /** Used by the gallery to surface a relevant icon. lucide-react name. */
  icon: 'MessageSquare' | 'HelpCircle' | 'UserPlus';
  trigger_type: 'keyword' | 'first_inbound_message' | 'manual';
  trigger_config: KeywordTriggerConfig | Record<string, unknown>;
  entry_node_id: string;
  /** Database defaults apply when left out. */
  fallback_policy?: Partial<FlowFallbackPolicy>;
  nodes: FlowTemplateNode[];
}

const t = getT('StarterFlows');

/** Comma-separated keyword list from the catalogue → trimmed array. */
function keywords(key: string): string[] {
  return t(key)
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
}

// ============================================================
// 1. Welcome menu — the example from the owner's brief
// ============================================================
const WELCOME_MENU: FlowTemplate = {
  slug: 'welcome_menu',
  name: t('welcome_menu.name'),
  description: t('welcome_menu.description'),
  icon: 'MessageSquare',
  trigger_type: 'keyword',
  trigger_config: {
    keywords: keywords('welcome_menu.keywords'),
    match_type: 'contains',
  },
  entry_node_id: 'start',
  nodes: [
    {
      node_key: 'start',
      node_type: 'start',
      config: { next_node_key: 'welcome' },
    },
    {
      node_key: 'welcome',
      node_type: 'send_buttons',
      config: {
        text: t('welcome_menu.text'),
        footer_text: t('welcome_menu.footer'),
        buttons: [
          {
            reply_id: 'existing',
            title: t('welcome_menu.existingButton'),
            next_node_key: 'existing_handoff',
          },
          {
            reply_id: 'new',
            title: t('welcome_menu.newButton'),
            next_node_key: 'new_handoff',
          },
        ],
      } as SendButtonsNodeConfig,
    },
    {
      node_key: 'existing_handoff',
      node_type: 'handoff',
      config: {
        note: t('welcome_menu.existingNote'),
      } as HandoffNodeConfig,
    },
    {
      node_key: 'new_handoff',
      node_type: 'handoff',
      config: {
        note: t('welcome_menu.newNote'),
      } as HandoffNodeConfig,
    },
  ],
};

// ============================================================
// 2. FAQ bot — list-message answers, fully automated
// ============================================================
const FAQ_BOT: FlowTemplate = {
  slug: 'faq_bot',
  name: t('faq_bot.name'),
  description: t('faq_bot.description'),
  icon: 'HelpCircle',
  trigger_type: 'keyword',
  trigger_config: {
    keywords: keywords('faq_bot.keywords'),
    match_type: 'contains',
  },
  entry_node_id: 'start',
  nodes: [
    {
      node_key: 'start',
      node_type: 'start',
      config: { next_node_key: 'topics' },
    },
    {
      node_key: 'topics',
      node_type: 'send_list',
      config: {
        text: t('faq_bot.text'),
        button_label: t('faq_bot.buttonLabel'),
        sections: [
          {
            title: t('faq_bot.commonSection'),
            rows: [
              {
                reply_id: 'hours',
                title: t('faq_bot.hoursRow'),
                next_node_key: 'answer_hours',
              },
              {
                reply_id: 'pricing',
                title: t('faq_bot.pricingRow'),
                next_node_key: 'answer_pricing',
              },
              {
                reply_id: 'refunds',
                title: t('faq_bot.refundsRow'),
                next_node_key: 'answer_refunds',
              },
            ],
          },
          {
            title: t('faq_bot.otherSection'),
            rows: [
              {
                reply_id: 'human',
                title: t('faq_bot.humanRow'),
                next_node_key: 'human_handoff',
              },
            ],
          },
        ],
      } as SendListNodeConfig,
    },
    {
      node_key: 'answer_hours',
      node_type: 'send_message',
      config: {
        text: t('faq_bot.hoursAnswer'),
        next_node_key: 'end',
      } as SendMessageNodeConfig,
    },
    {
      node_key: 'answer_pricing',
      node_type: 'send_message',
      config: {
        text: t('faq_bot.pricingAnswer'),
        next_node_key: 'end',
      } as SendMessageNodeConfig,
    },
    {
      node_key: 'answer_refunds',
      node_type: 'send_message',
      config: {
        text: t('faq_bot.refundsAnswer'),
        next_node_key: 'end',
      } as SendMessageNodeConfig,
    },
    {
      node_key: 'human_handoff',
      node_type: 'handoff',
      config: {
        note: t('faq_bot.humanNote'),
      } as HandoffNodeConfig,
    },
    {
      node_key: 'end',
      node_type: 'end',
      config: {},
    },
  ],
};

// ============================================================
// 3. Lead capture — collect_input chain, ends in a handoff
// ============================================================
const LEAD_CAPTURE: FlowTemplate = {
  slug: 'lead_capture',
  name: t('lead_capture.name'),
  description: t('lead_capture.description'),
  icon: 'UserPlus',
  trigger_type: 'first_inbound_message',
  trigger_config: {},
  entry_node_id: 'start',
  nodes: [
    {
      node_key: 'start',
      node_type: 'start',
      config: { next_node_key: 'intro' },
    },
    {
      node_key: 'intro',
      node_type: 'send_message',
      config: {
        text: t('lead_capture.intro'),
        next_node_key: 'ask_name',
      } as SendMessageNodeConfig,
    },
    {
      node_key: 'ask_name',
      node_type: 'collect_input',
      config: {
        prompt_text: t('lead_capture.askName'),
        var_key: 'name',
        next_node_key: 'ask_email',
      } as CollectInputNodeConfig,
    },
    {
      node_key: 'ask_email',
      node_type: 'collect_input',
      config: {
        prompt_text: t('lead_capture.askEmail', { name: '{{vars.name}}' }),
        var_key: 'email',
        next_node_key: 'ask_company',
      } as CollectInputNodeConfig,
    },
    {
      node_key: 'ask_company',
      node_type: 'collect_input',
      config: {
        prompt_text: t('lead_capture.askCompany'),
        var_key: 'company',
        next_node_key: 'handoff',
      } as CollectInputNodeConfig,
    },
    {
      node_key: 'handoff',
      node_type: 'handoff',
      config: {
        note: t('lead_capture.handoffNote', {
          name: '{{vars.name}}',
          email: '{{vars.email}}',
          company: '{{vars.company}}',
        }),
      } as HandoffNodeConfig,
    },
  ],
};

// ============================================================
// 4. Booking welcome — a greeting menu in front of the booking agent
// ============================================================
const BOOKING_WELCOME: FlowTemplate = {
  slug: 'booking_welcome',
  name: t('booking_welcome.name'),
  description: t('booking_welcome.description'),
  icon: 'MessageSquare',
  trigger_type: 'keyword',
  trigger_config: {
    keywords: [
      ...keywords('booking_welcome.keywords'),
      // A button tapped after the menu has ended brings the menu back.
      t('booking_welcome.bookButton'),
      t('booking_welcome.myBookingButton'),
      t('booking_welcome.hostButton'),
    ],
    match_type: 'whole_message',
    skip_when_with_host: true,
  },
  entry_node_id: 'start',
  // A guest who types instead of tapping goes on to the booking agent.
  fallback_policy: {
    on_unknown_reply: 'ignore',
    max_reprompts: 0,
    on_timeout_hours: 24,
    on_exhaust: 'end',
  },
  nodes: [
    {
      node_key: 'start',
      node_type: 'start',
      config: { next_node_key: 'welcome' },
    },
    {
      node_key: 'welcome',
      node_type: 'send_buttons',
      config: {
        text: t('booking_welcome.text'),
        buttons: [
          {
            reply_id: 'book_stay',
            title: t('booking_welcome.bookButton'),
            next_node_key: 'ask_dates',
          },
          {
            reply_id: 'my_booking',
            title: t('booking_welcome.myBookingButton'),
            next_node_key: 'my_booking_reply',
          },
          {
            reply_id: 'talk_to_host',
            title: t('booking_welcome.hostButton'),
            next_node_key: 'host_reply',
          },
        ],
      } as SendButtonsNodeConfig,
    },
    {
      node_key: 'ask_dates',
      node_type: 'send_message',
      config: {
        text: t('booking_welcome.askDates'),
        next_node_key: 'done',
      } as SendMessageNodeConfig,
    },
    { node_key: 'done', node_type: 'end', config: {} },
    {
      node_key: 'my_booking_reply',
      node_type: 'send_message',
      config: {
        text: t('booking_welcome.myBookingReply'),
        next_node_key: 'my_booking_handoff',
      } as SendMessageNodeConfig,
    },
    {
      node_key: 'my_booking_handoff',
      node_type: 'handoff',
      config: { note: t('booking_welcome.myBookingNote') } as HandoffNodeConfig,
    },
    {
      node_key: 'host_reply',
      node_type: 'send_message',
      config: {
        text: t('booking_welcome.hostReply'),
        next_node_key: 'host_handoff',
      } as SendMessageNodeConfig,
    },
    {
      node_key: 'host_handoff',
      node_type: 'handoff',
      config: { note: t('booking_welcome.hostNote') } as HandoffNodeConfig,
    },
  ],
};

// ============================================================
// Registry
// ============================================================

const TEMPLATES: Record<string, FlowTemplate> = {
  booking_welcome: BOOKING_WELCOME,
  welcome_menu: WELCOME_MENU,
  faq_bot: FAQ_BOT,
  lead_capture: LEAD_CAPTURE,
};

export function getFlowTemplate(slug: string): FlowTemplate | null {
  return TEMPLATES[slug] ?? null;
}

export function listFlowTemplates(): FlowTemplate[] {
  return Object.values(TEMPLATES);
}
