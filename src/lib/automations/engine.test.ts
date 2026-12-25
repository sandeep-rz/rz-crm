import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Shared mock state for the service-role client. Lives in a hoisted block
// so the vi.mock factory below can close over it.
const h = vi.hoisted(() => ({
  state: {
    workspaceTimezone: 'Asia/Kolkata' as string | null,
    timezoneLookupError: false,
    accountFilters: [] as [string, string, unknown][][],
    owned: null as { id: string; blocked_at?: string | null } | null,
    ownedCustomField: null as { id: string } | null,
    ownedPipeline: null as { id: string } | null,
    ownedStage: null as { id: string } | null,
    membership: null as { user_id: string } | null,
    roundRobinAssignee: null as string | null,
    ownedConversation: null as { id: string } | null,
    ownedTag: null as { id: string } | null,
    completedWaitIds: [] as string[],
    retrySafety: null as Record<string, unknown> | null,
    completionRpcError: null as { message: string } | null,
    rpcCalls: [] as { name: string; args: unknown }[],
    metaSendCalls: [] as Record<string, unknown>[],
    scopedSteps: false,
    stepQueries: [] as [string, string, unknown][][],
    stepQueryFilters: [] as [string, string, unknown][],
    automations: [] as Record<string, unknown>[],
    steps: [] as Record<string, unknown>[],
    fromCalls: [] as string[],
    updateCalls: [] as {
      table: string;
      filters: [string, string, unknown][];
    }[],
    upsertCalls: [] as { table: string; payload: unknown }[],
    insertCalls: [] as { table: string; payload: unknown }[],
    logInserts: [] as Record<string, unknown>[],
    logUpdates: [] as Record<string, unknown>[],
    whatsappConnection: {
      id: 'connection-primary',
      account_id: 'acct-1',
      user_id: 'u1',
      display_name: 'Main',
      is_primary: true,
      phone_number_id: 'pn-1',
      waba_id: 'waba-1',
      access_token: 'encrypted-token',
      status: 'connected',
    } as Record<string, unknown> | null,
  },
}));

vi.mock('./admin-client', () => {
  const { state } = h;

  function resolve(ops: {
    table: string;
    type: string;
    payload?: unknown;
    filters: [string, string, unknown][];
  }) {
    const { table, type } = ops;
    if (table === 'contacts') {
      if (type === 'update') {
        state.updateCalls.push({ table, filters: ops.filters });
        return { data: null, error: null };
      }
      // ownership guard / condition read
      return { data: state.owned, error: null };
    }
    if (table === 'conversations' && type === 'update') {
      state.updateCalls.push({ table, filters: ops.filters });
      return { data: null, error: null };
    }
    if (table === 'conversations')
      return { data: state.ownedConversation, error: null };
    if (table === 'pipelines')
      return { data: state.ownedPipeline, error: null };
    if (table === 'pipeline_stages')
      return { data: state.ownedStage, error: null };
    if (table === 'account_members')
      return { data: state.membership, error: null };
    if (table === 'accounts') {
      state.accountFilters.push(ops.filters);
      return {
        data: {
          default_currency: 'INR',
          default_timezone: state.workspaceTimezone,
        },
        error: state.timezoneLookupError ? { message: 'lookup failed' } : null,
      };
    }
    if (table === 'deals' && type === 'insert') {
      state.insertCalls.push({ table, payload: ops.payload });
      return { data: null, error: null };
    }
    if (table === 'tags') return { data: state.ownedTag, error: null };
    if (table === 'contact_tags' && type === 'insert') {
      state.insertCalls.push({ table, payload: ops.payload });
      return { data: { id: 'contact-tag-1' }, error: null };
    }
    if (table === 'custom_fields') {
      // account-scoped ownership lookup for a custom field definition
      return { data: state.ownedCustomField, error: null };
    }
    if (table === 'contact_custom_values') {
      if (type === 'upsert') {
        state.upsertCalls.push({ table, payload: ops.payload });
        return { data: null, error: null };
      }
      return { data: null, error: null };
    }
    if (table === 'automations') {
      const byId = ops.filters.some(
        ([kind, key]) => kind === 'eq' && key === 'id'
      );
      return {
        data: byId ? (state.automations[0] ?? null) : state.automations,
        error: null,
      };
    }
    if (table === 'whatsapp_config') {
      return {
        data: state.whatsappConnection,
        error: null,
      };
    }
    if (table === 'automation_logs') {
      if (type === 'insert') {
        state.logInserts.push(ops.payload as Record<string, unknown>);
        return { data: { id: 'log1' }, error: null };
      }
      if (type === 'update') {
        state.logUpdates.push(ops.payload as Record<string, unknown>);
        return { data: null, error: null };
      }
      return {
        data: {
          steps_executed: [],
          status: 'success',
          completed_wait_continuation_ids: state.completedWaitIds,
          retry_safety: state.retrySafety,
        },
        error: null,
      };
    }
    if (table === 'automation_steps') {
      const lookup = ops.filters.find(
        ([kind, key]) => kind === 'eq' && key === 'id'
      );
      if (lookup)
        return {
          data: state.steps.find((row) => row.id === lookup[2]) ?? null,
          error: null,
        };
      state.stepQueryFilters = [...ops.filters];
      state.stepQueries.push([...ops.filters]);
      const rows = state.scopedSteps
        ? state.steps.filter((row) =>
            ops.filters.every(([kind, key, value]) =>
              kind === 'gte'
                ? Number(row[key]) >= Number(value)
                : kind === 'is'
                  ? row[key] == null
                  : row[key] === value
            )
          )
        : state.steps;
      return { data: rows, error: null };
    }
    if (table === 'automation_pending_executions' && type === 'insert') {
      state.insertCalls.push({ table, payload: ops.payload });
      return { data: null, error: null };
    }
    if (table === 'automation_pending_executions' && type === 'update') {
      state.updateCalls.push({ table, filters: ops.filters });
      return { data: null, error: null };
    }
    return { data: null, error: null };
  }

  function builder(table: string) {
    const ops = {
      table,
      type: 'select',
      payload: undefined as unknown,
      filters: [] as [string, string, unknown][],
    };
    const b: Record<string, unknown> = {
      select: () => b,
      insert: (p: unknown) => ((ops.type = 'insert'), (ops.payload = p), b),
      update: (p: unknown) => ((ops.type = 'update'), (ops.payload = p), b),
      delete: () => ((ops.type = 'delete'), b),
      upsert: (p: unknown) => ((ops.type = 'upsert'), (ops.payload = p), b),
      eq: (k: string, v: unknown) => (ops.filters.push(['eq', k, v]), b),
      gte: (k: string, v: unknown) => (ops.filters.push(['gte', k, v]), b),
      is: (k: string, v: unknown) => (ops.filters.push(['is', k, v]), b),
      order: () => b,
      limit: () => {
        if (table === 'whatsapp_config') {
          const result = resolve(ops) as { data: unknown; error: unknown };
          return Promise.resolve({
            data: result.data ? [result.data] : [],
            error: result.error,
          });
        }
        return b;
      },
      single: () => Promise.resolve(resolve(ops)),
      maybeSingle: () => Promise.resolve(resolve(ops)),
      then: (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) =>
        Promise.resolve(resolve(ops)).then(onF, onR),
    };
    return b;
  }

  return {
    supabaseAdmin: () => ({
      from: (t: string) => {
        state.fromCalls.push(t);
        return builder(t);
      },
      rpc: (name: string, args: unknown) => {
        state.rpcCalls.push({ name, args });
        if (name === 'record_automation_retry_safety')
          return { data: true, error: null };
        if (name === 'complete_automation_wait_continuation') {
          return Promise.resolve({
            data: state.completionRpcError ? null : true,
            error: state.completionRpcError,
          });
        }
        return Promise.resolve({
          data:
            name === 'claim_automation_round_robin_assignee'
              ? state.roundRobinAssignee
              : null,
          error: null,
        });
      },
    }),
  };
});

vi.mock('./meta-send', () => ({
  engineSendText: vi.fn(async (args: Record<string, unknown>) => {
    h.state.metaSendCalls.push(args);
    return { whatsapp_message_id: 'm1' };
  }),
  engineSendTemplate: vi.fn(async (args: Record<string, unknown>) => {
    h.state.metaSendCalls.push(args);
    return { whatsapp_message_id: 'm1' };
  }),
  engineSendInteractive: vi.fn(async () => ({ whatsapp_message_id: 'm1' })),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => value,
}));

import {
  resumePendingExecution,
  runAutomationsForTrigger,
  triggerMatches,
} from './engine';
import type { Automation, KeywordMatchTriggerConfig } from '@/types';

const ACCOUNT = 'acct-1';

beforeEach(() => {
  h.state.workspaceTimezone = 'Asia/Kolkata';
  h.state.timezoneLookupError = false;
  h.state.accountFilters = [];
  h.state.owned = null;
  h.state.ownedCustomField = null;
  h.state.ownedPipeline = null;
  h.state.ownedStage = null;
  h.state.membership = null;
  h.state.roundRobinAssignee = null;
  h.state.ownedConversation = null;
  h.state.ownedTag = null;
  h.state.completedWaitIds = [];
  h.state.retrySafety = null;
  h.state.completionRpcError = null;
  h.state.rpcCalls = [];
  h.state.metaSendCalls = [];
  h.state.stepQueryFilters = [];
  h.state.scopedSteps = false;
  h.state.stepQueries = [];
  h.state.automations = [];
  h.state.steps = [];
  h.state.fromCalls = [];
  h.state.updateCalls = [];
  h.state.upsertCalls = [];
  h.state.insertCalls = [];
  h.state.logInserts = [];
  h.state.logUpdates = [];
  h.state.whatsappConnection = {
    id: 'connection-primary',
    account_id: ACCOUNT,
    user_id: 'u1',
    display_name: 'Main',
    is_primary: true,
    phone_number_id: 'pn-1',
    waba_id: 'waba-1',
    access_token: 'encrypted-token',
    status: 'connected',
  };
});

describe('runAutomationsForTrigger — tenant isolation', () => {
  it('refuses to dispatch when the contact is not in the account (GHSA-63cv-2c49-m5v3)', async () => {
    // Ownership lookup returns nothing — the contact belongs to another tenant.
    h.state.owned = null;
    // If the guard failed, this automation would run an update_contact_field step.
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'victim-contact-uuid',
      context: { message_text: 'manual trigger' },
    });

    // Bailed at the guard: never fetched automations, never wrote a contact.
    expect(h.state.fromCalls).toContain('contacts');
    expect(h.state.fromCalls).not.toContain('automations');
    expect(h.state.updateCalls).toHaveLength(0);
  });

  it('refuses to dispatch when the contact is blocked', async () => {
    h.state.owned = { id: 'c1', blocked_at: '2026-12-25T00:00:00.000Z' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: { message_text: 'manual trigger' },
    });

    expect(h.state.fromCalls).toContain('contacts');
    expect(h.state.fromCalls).not.toContain('automations');
    expect(h.state.updateCalls).toHaveLength(0);
  });

  it('proceeds past the guard when the contact belongs to the account', async () => {
    h.state.owned = { id: 'c1' };
    h.state.automations = []; // no matching automations; just prove we got past the guard

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });

    expect(h.state.fromCalls).toContain('automations');
  });

  it('refuses a caller-supplied conversation_id from another account (GHSA-m4fx-g6pr-hrw8)', async () => {
    // POST /api/automations/engine copies `body.context` verbatim into
    // the run, so this id is attacker-controlled. The contact is the
    // caller's own — only the conversation is foreign, which is exactly
    // what made this a cross-tenant message-injection primitive.
    h.state.owned = { id: 'c1' };
    h.state.ownedConversation = null; // not in this account
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: { conversation_id: 'victim-conversation-uuid' },
    });

    expect(h.state.fromCalls).toContain('conversations');
    expect(h.state.fromCalls).not.toContain('automations');
    expect(h.state.updateCalls).toHaveLength(0);
  });

  it('proceeds when the conversation belongs to the account', async () => {
    h.state.owned = { id: 'c1' };
    h.state.ownedConversation = { id: 'conv-1' };
    h.state.automations = [];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: { conversation_id: 'conv-1' },
    });

    expect(h.state.fromCalls).toContain('automations');
  });

  it("scopes the update_contact_field write to the automation's account", async () => {
    h.state.owned = { id: 'c1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });

    expect(h.state.updateCalls).toHaveLength(1);
    const filters = h.state.updateCalls[0].filters;
    expect(filters).toContainEqual(['eq', 'id', 'c1']);
    expect(filters).toContainEqual(['eq', 'account_id', ACCOUNT]);
  });

  it('executes a CRM-only automation without resolving WhatsApp', async () => {
    h.state.owned = { id: 'c1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });

    expect(h.state.updateCalls).toHaveLength(1);
    expect(h.state.fromCalls).not.toContain('whatsapp_config');
  });
});

describe('automation_logs — status is seeded pessimistically (issue #409)', () => {
  it("writes the log row as 'failed' before any step runs", async () => {
    h.state.owned = { id: 'c1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });

    // The insert happens before execution, so a run killed mid-flight must
    // not leave behind a row that claims it succeeded.
    expect(h.state.logInserts).toHaveLength(1);
    expect(h.state.logInserts[0]).toMatchObject({
      status: 'failed',
      steps_executed: [],
    });
  });

  it("still promotes the log to 'success' once the steps complete", async () => {
    h.state.owned = { id: 'c1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [updateStep()];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });

    // The seed is only a floor — the outermost scope still writes the real
    // verdict, so a completed run reports success as it always did.
    const withStatus = h.state.logUpdates.filter((u) => 'status' in u);
    expect(withStatus.at(-1)).toMatchObject({ status: 'success' });
  });
});

describe('Wait continuation replay safety', () => {
  const pending = (overrides: Record<string, unknown> = {}) => ({
    id: 'pending-1',
    automation_id: 'a1',
    account_id: ACCOUNT,
    user_id: 'u1',
    contact_id: 'c1',
    log_id: 'log1',
    parent_step_id: null,
    branch: null,
    next_step_position: 1,
    context: { vars: { source: 'wait-context' } },
    ...overrides,
  });

  function configure(step: Record<string, unknown>) {
    h.state.owned = { id: 'c1' };
    h.state.automations = [
      {
        id: 'a1',
        account_id: ACCOUNT,
        user_id: 'u1',
        trigger_type: 'tag_added',
        trigger_config: { tag_id: 'different-tag' },
        is_active: true,
        whatsapp_config_id: null,
      },
    ];
    h.state.steps = [step];
  }

  it('does not replay an expired Wait segment with uncertain side-effect evidence', async () => {
    configure(updateStep());
    h.state.retrySafety = { reason: 'whatsapp_unknown' };
    await expect(
      resumePendingExecution({
        ...pending(),
        context: {
          __retry_safety: { reason: 'whatsapp_unknown', step_id: 'inside' },
        },
        attempt_count: 2,
      })
    ).rejects.toMatchObject({ code: 'unsafe_to_retry', retryable: false });
    expect(h.state.metaSendCalls).toEqual([]);
    expect(h.state.updateCalls).toEqual([]);
  });
  it('allows safe scoped continuation after an earlier pre-Wait send', async () => {
    configure(updateStep());
    h.state.retrySafety = {
      reason: 'whatsapp_accepted',
      step_id: 'before-wait',
    };
    await resumePendingExecution({ ...pending(), attempt_count: 2 });
    expect(h.state.updateCalls).toContainEqual(
      expect.objectContaining({ table: 'contacts' })
    );
    expect(h.state.metaSendCalls).toEqual([]);
  });
  it('still finalizes a completed segment without replay after lease recovery', async () => {
    configure(updateStep());
    h.state.retrySafety = { reason: 'whatsapp_accepted' };
    h.state.completedWaitIds = ['pending-1'];
    await resumePendingExecution({ ...pending(), attempt_count: 2 });
    expect(h.state.metaSendCalls).toEqual([]);
    expect(
      h.state.updateCalls.some(
        (call) => call.table === 'automation_pending_executions'
      )
    ).toBe(true);
  });

  it('executes a normal continuation once, records its stable identity, then marks it done', async () => {
    configure(updateStep());

    await resumePendingExecution(pending());

    expect(h.state.updateCalls).toContainEqual(
      expect.objectContaining({ table: 'contacts' })
    );
    expect(h.state.rpcCalls).toContainEqual({
      name: 'complete_automation_wait_continuation',
      args: {
        p_log_id: 'log1',
        p_pending_execution_id: 'pending-1',
        p_account_id: ACCOUNT,
        p_automation_id: 'a1',
      },
    });
    expect(h.state.updateCalls).toContainEqual(
      expect.objectContaining({
        table: 'automation_pending_executions',
        filters: [['eq', 'id', 'pending-1']],
      })
    );
  });

  it('does not replay actions when a stale reclaim finds the completion marker', async () => {
    configure(updateStep());
    h.state.completedWaitIds = ['pending-1'];

    await resumePendingExecution(pending());

    expect(
      h.state.updateCalls.filter((call) => call.table === 'contacts')
    ).toHaveLength(0);
    expect(
      h.state.rpcCalls.some(
        (call) => call.name === 'complete_automation_wait_continuation'
      )
    ).toBe(false);
    expect(h.state.updateCalls).toContainEqual(
      expect.objectContaining({
        table: 'automation_pending_executions',
      })
    );
  });

  it('throws when durable completion cannot be recorded so the worker can retry', async () => {
    configure(updateStep());
    h.state.completionRpcError = { message: 'database unavailable' };

    await expect(resumePendingExecution(pending())).rejects.toThrow(
      'wait continuation completion could not be recorded'
    );
    expect(
      h.state.updateCalls.filter(
        (call) => call.table === 'automation_pending_executions'
      )
    ).toHaveLength(0);
  });

  it('resumes Wait → Add Tag and records completion', async () => {
    configure({
      id: 'tag-step',
      automation_id: 'a1',
      step_type: 'add_tag',
      position: 1,
      parent_step_id: null,
      step_config: { tag_id: '20000000-0000-4000-8000-000000000001' },
    });
    h.state.ownedTag = { id: '20000000-0000-4000-8000-000000000001' };

    await resumePendingExecution(
      pending({ contact_id: '10000000-0000-4000-8000-000000000001' })
    );

    expect(h.state.insertCalls).toContainEqual({
      table: 'contact_tags',
      payload: {
        contact_id: '10000000-0000-4000-8000-000000000001',
        tag_id: '20000000-0000-4000-8000-000000000001',
      },
    });
    expect(
      h.state.rpcCalls.some(
        (call) => call.name === 'complete_automation_wait_continuation'
      )
    ).toBe(true);
  });

  it('records in-segment send evidence and refuses replay after completion persistence fails', async () => {
    configure({
      id: 'send-step',
      automation_id: 'a1',
      step_type: 'send_message',
      position: 1,
      parent_step_id: null,
      step_config: { text: 'Hello after wait' },
    });
    h.state.ownedConversation = { id: 'conversation-1' };
    h.state.completionRpcError = { message: 'database unavailable after send' };
    const { engineSendText } = await import('./meta-send');
    vi.mocked(engineSendText).mockImplementationOnce(async (input) => {
      h.state.metaSendCalls.push(input as unknown as Record<string, unknown>);
      await input.onBeforeMeta?.();
      await input.onMetaAccepted?.('inside-wait-wamid');
      return { whatsapp_message_id: 'inside-wait-wamid' };
    });
    await expect(
      resumePendingExecution(
        pending({ context: { conversation_id: 'conversation-1' } })
      )
    ).rejects.toThrow('wait continuation completion could not be recorded');
    expect(h.state.rpcCalls).toContainEqual({
      name: 'record_automation_retry_safety',
      args: {
        p_log_id: 'log1',
        p_account_id: ACCOUNT,
        p_step_id: 'send-step',
        p_safety: {
          reason: 'whatsapp_accepted',
          step_id: 'send-step',
          provider_message_id: 'inside-wait-wamid',
        },
        p_pending_execution_id: 'pending-1',
        p_pending_attempt_count: 1,
      },
    });
    await expect(
      resumePendingExecution(
        pending({
          attempt_count: 2,
          context: {
            conversation_id: 'conversation-1',
            __retry_safety: {
              reason: 'whatsapp_accepted',
              step_id: 'send-step',
              provider_message_id: 'inside-wait-wamid',
            },
          },
        })
      )
    ).rejects.toMatchObject({ code: 'unsafe_to_retry' });
    expect(h.state.metaSendCalls).toHaveLength(1);
  });

  it('resumes Wait → WhatsApp using the existing send path', async () => {
    configure({
      id: 'send-step',
      automation_id: 'a1',
      step_type: 'send_message',
      position: 1,
      parent_step_id: null,
      step_config: { text: 'Hello after wait' },
    });
    h.state.ownedConversation = { id: 'conversation-1' };

    await resumePendingExecution(
      pending({
        context: { conversation_id: 'conversation-1' },
      })
    );

    expect(h.state.metaSendCalls).toContainEqual(
      expect.objectContaining({
        accountId: ACCOUNT,
        conversationId: 'conversation-1',
        contactId: 'c1',
        text: 'Hello after wait',
      })
    );
  });

  it('resumes the saved branch and position before recording completion', async () => {
    configure({
      ...updateStep(),
      position: 3,
      parent_step_id: 'condition-1',
      branch: 'yes',
    });
    h.state.scopedSteps = true;
    h.state.steps.push({
      id: 'condition-1',
      automation_id: 'a1',
      step_type: 'condition',
      position: 0,
      parent_step_id: null,
    });

    await resumePendingExecution(
      pending({
        parent_step_id: 'condition-1',
        branch: 'yes',
        next_step_position: 3,
      })
    );

    expect(h.state.stepQueries).toContainEqual(
      expect.arrayContaining([
        ['eq', 'automation_id', 'a1'],
        ['gte', 'position', 3],
        ['eq', 'parent_step_id', 'condition-1'],
        ['eq', 'branch', 'yes'],
      ])
    );
  });
});

describe('update_contact_field — custom fields', () => {
  it('upserts contact_custom_values when the field is account-owned', async () => {
    h.state.owned = { id: 'c1' };
    h.state.ownedCustomField = { id: 'cf1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [customStep('custom:cf1', 'Premium')];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });

    // No direct contacts column write for a custom field.
    expect(h.state.updateCalls).toHaveLength(0);
    expect(h.state.upsertCalls).toHaveLength(1);
    expect(h.state.upsertCalls[0].payload).toEqual({
      contact_id: 'c1',
      custom_field_id: 'cf1',
      value: 'Premium',
    });
  });

  it('interpolates {{ vars.* }} into the custom value', async () => {
    h.state.owned = { id: 'c1' };
    h.state.ownedCustomField = { id: 'cf1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [customStep('custom:cf1', '{{ vars.source }}')];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: { vars: { source: 'WhatsApp Ad' } },
    });

    expect(h.state.upsertCalls).toHaveLength(1);
    expect((h.state.upsertCalls[0].payload as { value: string }).value).toBe(
      'WhatsApp Ad'
    );
  });

  it('refuses to write a custom field from another account', async () => {
    h.state.owned = { id: 'c1' };
    h.state.ownedCustomField = null; // account-scoped lookup finds nothing
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [customStep('custom:foreign-cf', 'x')];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });

    expect(h.state.upsertCalls).toHaveLength(0);
    expect(h.state.updateCalls).toHaveLength(0);
  });
});

describe('create_deal — service-role resource validation', () => {
  function configure() {
    h.state.owned = { id: 'c1' };
    h.state.ownedPipeline = { id: 'pipe-1' };
    h.state.ownedStage = { id: 'stage-1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      {
        id: 'deal-step',
        automation_id: 'a1',
        step_type: 'create_deal',
        position: 0,
        parent_step_id: null,
        step_config: {
          pipeline_id: 'pipe-1',
          stage_id: 'stage-1',
          title: '{{ vars.title }}',
          value: 250,
        },
      },
    ];
  }

  async function run() {
    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: { vars: { title: 'Reservation RZ-42' } },
    });
  }

  it('creates a deal only with a same-workspace contact, pipeline, and child stage', async () => {
    configure();
    await run();
    expect(h.state.insertCalls).toContainEqual({
      table: 'deals',
      payload: expect.objectContaining({
        account_id: ACCOUNT,
        contact_id: 'c1',
        pipeline_id: 'pipe-1',
        stage_id: 'stage-1',
        title: 'Reservation RZ-42',
        currency: 'INR',
      }),
    });
  });

  it.each([
    [
      'foreign or missing contact',
      () => {
        h.state.owned = null;
      },
    ],
    [
      'foreign or missing pipeline',
      () => {
        h.state.ownedPipeline = null;
      },
    ],
    [
      'missing stage or stage from another pipeline',
      () => {
        h.state.ownedStage = null;
      },
    ],
  ])('rejects %s without inserting', async (label, invalidate) => {
    configure();
    invalidate();
    await run();
    expect(h.state.insertCalls).toHaveLength(0);
    if (label !== 'foreign or missing contact') {
      expect(h.state.logUpdates).toContainEqual(
        expect.objectContaining({
          status: 'failed',
          error_message:
            'create_deal resources are not valid for this workspace',
        })
      );
    }
  });

  it('preserves PMS-triggered Create Deal behavior for valid resources', async () => {
    configure();
    h.state.automations[0].trigger_type = 'reservation_confirmed';
    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {
        reservation: {
          property_id: 'property-1',
          reservation_status: 'confirmed',
          channel: 'direct',
        } as never,
      },
    });
    expect(
      h.state.insertCalls.filter((call) => call.table === 'deals')
    ).toHaveLength(1);
  });
});

describe('assign_conversation — workspace membership', () => {
  function configure(config: Record<string, unknown>) {
    h.state.owned = { id: 'c1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      {
        id: 'assign-step',
        automation_id: 'a1',
        step_type: 'assign_conversation',
        position: 0,
        parent_step_id: null,
        step_config: config,
      },
    ];
  }

  it('rejects an explicit assignee who is not a workspace member', async () => {
    configure({ mode: 'specific', agent_id: 'foreign-agent' });
    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });
    expect(h.state.updateCalls).toHaveLength(0);
    expect(h.state.logUpdates).toContainEqual(
      expect.objectContaining({
        error_message: 'conversation assignee is not eligible',
      })
    );
  });

  it('uses the atomic round-robin assignee selected by Postgres', async () => {
    configure({ mode: 'round_robin' });
    h.state.roundRobinAssignee = 'agent-b';
    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });
    expect(h.state.updateCalls).toContainEqual(
      expect.objectContaining({
        table: 'conversations',
        filters: expect.arrayContaining([
          ['eq', 'account_id', ACCOUNT],
          ['eq', 'contact_id', 'c1'],
        ]),
      })
    );
  });
});

describe('send_webhook — SSRF guard (GHSA-8jqh-598v-rfxc)', () => {
  it('refuses a private / link-local destination and never calls fetch', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    h.state.owned = { id: 'c1' };
    h.state.automations = [automationWithUpdateStep()];
    // Aimed at the cloud metadata endpoint — the classic SSRF target.
    h.state.steps = [webhookStep('http://169.254.169.254/latest/meta-data/')];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: {},
    });

    // The automation matched and its steps were loaded (so we genuinely
    // reached the send_webhook case)...
    expect(h.state.fromCalls).toContain('automation_steps');
    // ...yet the guard blocked it before any outbound request left the box.
    expect(fetchSpy).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});

function webhookStep(url: string) {
  return {
    id: 's1',
    automation_id: 'a1',
    step_type: 'send_webhook',
    position: 0,
    parent_step_id: null,
    step_config: {
      url,
      headers: { 'Metadata-Flavor': 'Google' },
      body_template: '{}',
    },
  };
}

function automationWithUpdateStep() {
  return {
    id: 'a1',
    account_id: ACCOUNT,
    user_id: 'u1',
    trigger_type: 'new_message_received',
    trigger_config: {},
    is_active: true,
  };
}

function updateStep() {
  return {
    id: 's1',
    automation_id: 'a1',
    step_type: 'update_contact_field',
    position: 0,
    parent_step_id: null,
    step_config: { field: 'company', value: 'pwned-by-automation' },
  };
}

function customStep(field: string, value: string) {
  return {
    id: 's1',
    automation_id: 'a1',
    step_type: 'update_contact_field',
    position: 0,
    parent_step_id: null,
    step_config: { field, value },
  };
}

describe('send_template semantic-only contract', () => {
  function configure(stepConfig: Record<string, unknown>) {
    h.state.owned = { id: 'c1' };
    h.state.ownedConversation = { id: 'conversation-1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      {
        id: 'template-step',
        automation_id: 'a1',
        step_type: 'send_template',
        position: 0,
        parent_step_id: null,
        step_config: {
          template_name: 'booking_confirmation',
          language: 'en',
          ...stepConfig,
        },
      },
    ];
  }

  it.each([
    {},
    { template_id: '11111111-1111-1111-1111-111111111111', variables: {} },
    {
      template_id: '11111111-1111-1111-1111-111111111111',
      variable_mappings: [],
    },
  ])(
    'fails unsupported template formats before sending: %j',
    async (config) => {
      configure(config);
      await runAutomationsForTrigger({
        accountId: ACCOUNT,
        triggerType: 'new_message_received',
        contactId: 'c1',
        context: { conversation_id: 'conversation-1' },
      });
      expect(h.state.metaSendCalls).toEqual([]);
      expect(h.state.logUpdates).toContainEqual(
        expect.objectContaining({
          status: 'failed',
          error_message: 'invalid_input',
        })
      );
    }
  );
});

describe('triggerMatches — interactive_reply', () => {
  function automation(reply_ids: string[]): Automation {
    return {
      id: 'a1',
      account_id: ACCOUNT,
      user_id: 'u1',
      name: 'menu step',
      trigger_type: 'interactive_reply',
      trigger_config: { reply_ids },
      is_active: true,
      execution_count: 0,
      created_at: '',
      updated_at: '',
    };
  }

  it('matches when the tapped id is in reply_ids (exact)', () => {
    expect(
      triggerMatches(automation(['yes', 'no']), { interactive_reply_id: 'yes' })
    ).toBe(true);
  });

  it('does not match a different id', () => {
    expect(
      triggerMatches(automation(['yes']), { interactive_reply_id: 'maybe' })
    ).toBe(false);
  });

  it('does not match on a substring (exact only)', () => {
    expect(
      triggerMatches(automation(['yes']), {
        interactive_reply_id: 'yes_please',
      })
    ).toBe(false);
  });

  it('does not match when no reply id is present or config is empty', () => {
    expect(triggerMatches(automation(['yes']), {})).toBe(false);
    expect(
      triggerMatches(automation([]), { interactive_reply_id: 'yes' })
    ).toBe(false);
  });
});

describe('triggerMatches — tag_added', () => {
  function automation(tagId?: string): Automation {
    return {
      id: 'a1',
      account_id: ACCOUNT,
      user_id: 'u1',
      name: 'tag follow-up',
      trigger_type: 'tag_added',
      trigger_config: tagId ? { tag_id: tagId } : {},
      is_active: true,
      execution_count: 0,
      created_at: '',
      updated_at: '',
    };
  }

  it('matches only the exact tag id', () => {
    expect(triggerMatches(automation('tag-a'), { tag_id: 'tag-a' })).toBe(true);
    expect(triggerMatches(automation('tag-a'), { tag_id: 'tag-ab' })).toBe(
      false
    );
  });

  it('fails closed when the config or event tag is missing', () => {
    expect(triggerMatches(automation(), { tag_id: 'tag-a' })).toBe(false);
    expect(triggerMatches(automation('tag-a'), {})).toBe(false);
    expect(triggerMatches(automation('tag-a'), undefined)).toBe(false);
  });
});

describe('tag_added — conversation policy', () => {
  it('records a clear failed step when the contact has no conversation', async () => {
    h.state.owned = { id: 'c1' };
    h.state.automations = [
      {
        id: 'a1',
        account_id: ACCOUNT,
        user_id: 'u1',
        name: 'tag outreach',
        trigger_type: 'tag_added',
        trigger_config: { tag_id: 'tag-a' },
        is_active: true,
      },
    ];
    h.state.steps = [
      {
        id: 's1',
        automation_id: 'a1',
        step_type: 'send_message',
        position: 0,
        parent_step_id: null,
        step_config: { text: 'Hello' },
      },
    ];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'tag_added',
      contactId: 'c1',
      context: { tag_id: 'tag-a' },
    });

    expect(h.state.logUpdates).toContainEqual(
      expect.objectContaining({
        status: 'failed',
        error_message:
          'tag_added automation cannot send: contact has no existing conversation',
      })
    );
  });
});

describe('WhatsApp send execution dependency', () => {
  it('rejects a stored conversation id outside the workspace/contact boundary', async () => {
    h.state.owned = { id: 'c1' };
    h.state.ownedConversation = null;
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      {
        id: 'send-step',
        automation_id: 'a1',
        step_type: 'send_message',
        position: 0,
        parent_step_id: null,
        step_config: { text: 'Hello' },
      },
    ];
    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: { conversation_id: 'foreign-conversation' },
    });
    expect(h.state.fromCalls).toContain('conversations');
    expect(h.state.fromCalls).not.toContain('automations');
    expect(h.state.logUpdates).toHaveLength(0);
  });

  it('fails defensively before sending when no WhatsApp connection exists', async () => {
    h.state.owned = { id: 'c1' };
    h.state.whatsappConnection = null;
    h.state.automations = [
      {
        id: 'a1',
        account_id: ACCOUNT,
        user_id: 'u1',
        name: 'send without config',
        trigger_type: 'new_contact_created',
        trigger_config: {},
        is_active: true,
        whatsapp_config_id: null,
      },
    ];
    h.state.steps = [
      {
        id: 's1',
        automation_id: 'a1',
        step_type: 'send_message',
        position: 0,
        parent_step_id: null,
        step_config: { text: 'Hello' },
      },
    ];

    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_contact_created',
      contactId: 'c1',
      context: {},
    });

    expect(h.state.logUpdates).toContainEqual(
      expect.objectContaining({
        status: 'failed',
        error_message:
          'No primary WhatsApp connection is configured for this workspace',
      })
    );
  });
});

describe('triggerMatches — keyword_match', () => {
  function automation(
    cfg: Partial<KeywordMatchTriggerConfig> & { keywords: string[] }
  ): Automation {
    return {
      id: 'a1',
      account_id: ACCOUNT,
      user_id: 'u1',
      name: 'kw',
      trigger_type: 'keyword_match',
      trigger_config: { match_type: 'contains', ...cfg },
      is_active: true,
    } as unknown as Automation;
  }

  const on = (a: Automation, text: string) =>
    triggerMatches(a, { message_text: text });

  it('keeps `contains` as a raw substring test', () => {
    // Issue #409 asked for this to become word-boundary matching. It
    // deliberately did NOT change: existing automations relying on
    // substring behaviour ("cat" firing on "category") must keep working,
    // and `contains` is the builder's default. `word` is the opt-in fix.
    expect(on(automation({ keywords: ['k'] }), 'thanks')).toBe(true);
    expect(on(automation({ keywords: ['cat'] }), 'category')).toBe(true);
  });

  it('`word` matches only standalone words', () => {
    const a = automation({ keywords: ['k'], match_type: 'word' });
    expect(on(a, 'thanks')).toBe(false);
    expect(on(a, 'k')).toBe(true);
    expect(on(a, 'press k to continue')).toBe(true);
    expect(on(a, 'press K!')).toBe(true);
  });

  it('`word` respects punctuation and line edges around the keyword', () => {
    const a = automation({ keywords: ['hi'], match_type: 'word' });
    expect(on(a, 'hi')).toBe(true);
    expect(on(a, 'hi!')).toBe(true);
    expect(on(a, '(hi)')).toBe(true);
    expect(on(a, 'say hi.')).toBe(true);
    expect(on(a, 'this')).toBe(false);
    expect(on(a, 'hiya')).toBe(false);
  });

  it('`word` handles a keyword that itself carries punctuation', () => {
    // `\b` can't do this: /\bhi!\b/ demands a word char after the "!",
    // so it never matches. Hence the lookaround implementation.
    const a = automation({ keywords: ['hi!'], match_type: 'word' });
    expect(on(a, 'say hi!')).toBe(true);
    expect(on(a, 'hi! there')).toBe(true);
  });

  it('`word` treats regex metacharacters in a keyword as literal', () => {
    // Account-supplied free text — an unescaped "(" would throw.
    const a = automation({ keywords: ['c++ (beginner)'], match_type: 'word' });
    expect(on(a, 'I want the c++ (beginner) course')).toBe(true);
    expect(on(a, 'I want the cxx beginner course')).toBe(false);
    expect(() =>
      on(automation({ keywords: ['('], match_type: 'word' }), '(')
    ).not.toThrow();
  });

  it('`word` is case-insensitive unless case_sensitive is set', () => {
    expect(on(automation({ keywords: ['Hi'], match_type: 'word' }), 'hi')).toBe(
      true
    );
    expect(
      on(
        automation({
          keywords: ['Hi'],
          match_type: 'word',
          case_sensitive: true,
        }),
        'hi'
      )
    ).toBe(false);
    expect(
      on(
        automation({
          keywords: ['Hi'],
          match_type: 'word',
          case_sensitive: true,
        }),
        'Hi'
      )
    ).toBe(true);
  });

  it('`word` finds a space-delimited keyword in a non-Latin script', () => {
    // ASCII `\b` fails outright here — every character of "안녕" is a
    // non-word character to it, so /\b안녕\b/ matches nothing.
    const a = automation({ keywords: ['안녕'], match_type: 'word' });
    expect(on(a, '안녕')).toBe(true);
    expect(on(a, '저기 안녕 하세요')).toBe(true);
    // Documented limitation, not an accident: a language written without
    // spaces has no word edge inside a run of characters.
    expect(on(a, '안녕하세요')).toBe(false);
  });

  it('`exact` still requires the whole message to be the keyword', () => {
    const a = automation({ keywords: ['hi'], match_type: 'exact' });
    expect(on(a, 'hi')).toBe(true);
    expect(on(a, 'hi there')).toBe(false);
  });

  it('ignores empty keywords and empty messages in `word` mode', () => {
    expect(
      on(automation({ keywords: [''], match_type: 'word' }), 'anything')
    ).toBe(false);
    expect(on(automation({ keywords: ['hi'], match_type: 'word' }), '')).toBe(
      false
    );
  });
});

describe('nested time wait ordering', () => {
  const step = (
    id: string,
    type: string,
    position: number,
    parent: string | null = null,
    config: Record<string, unknown> = {}
  ) => ({
    id,
    automation_id: 'a1',
    step_type: type,
    position,
    parent_step_id: parent,
    branch: parent ? 'yes' : null,
    step_config: config,
  });
  const pending = (parent = 'condition-1') => ({
    id: 'pending-nested',
    automation_id: 'a1',
    account_id: ACCOUNT,
    user_id: 'u1',
    contact_id: 'c1',
    log_id: 'log1',
    parent_step_id: parent,
    branch: 'yes' as const,
    next_step_position: 1,
    context: { conversation_id: 'conv1' },
  });
  const say = (id: string, pos: number, parent: string | null = null) =>
    step(id, 'send_message', pos, parent, { text: id });
  const wait = (id: string, pos: number, parent: string | null = null) =>
    step(id, 'wait', pos, parent, { amount: 1, unit: 'minutes' });
  beforeEach(() => {
    h.state.scopedSteps = true;
    h.state.owned = { id: 'c1' };
    h.state.ownedConversation = { id: 'conv1' };
    h.state.automations = [automationWithUpdateStep()];
  });
  it('suspends enclosing scopes and sends branch then root steps only after resume', async () => {
    h.state.steps = [
      step('condition-1', 'condition', 0, null, {
        subject: 'message_content',
        value: 'hi',
      }),
      wait('wait1', 0, 'condition-1'),
      say('inside', 1, 'condition-1'),
      say('outside', 1),
    ];
    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: { message_text: 'hi', conversation_id: 'conv1' },
    });
    expect(h.state.metaSendCalls).toEqual([]);
    expect(h.state.insertCalls).toContainEqual(
      expect.objectContaining({
        table: 'automation_pending_executions',
        payload: expect.objectContaining({
          parent_step_id: 'condition-1',
          next_step_position: 1,
          parked_step_id: 'wait1',
          wait_scope_key: 'conv1||',
        }),
      })
    );
    await resumePendingExecution(pending());
    expect(h.state.metaSendCalls.map((c) => c.text)).toEqual([
      'inside',
      'outside',
    ]);
    expect(
      h.state.rpcCalls.filter(
        (c) => c.name === 'complete_automation_wait_continuation'
      )
    ).toHaveLength(1);
  });
  it('resolves an edited wait position from its stable step identity', async () => {
    h.state.steps = [
      say('before-wait', 1),
      wait('wait-moved', 2),
      say('after-wait', 3),
    ];
    await resumePendingExecution({
      ...pending(),
      parked_step_id: 'wait-moved',
      parent_step_id: null,
      branch: null,
      next_step_position: 1,
    });
    expect(h.state.metaSendCalls.map((call) => call.text)).toEqual([
      'after-wait',
    ]);
  });
  it('does not resume a deleted wait step at an unrelated numeric position', async () => {
    h.state.steps = [say('unrelated', 1)];
    await resumePendingExecution({
      ...pending(),
      parked_step_id: 'deleted-wait',
    });
    expect(h.state.metaSendCalls).toEqual([]);
    expect(h.state.logUpdates.some((row) => row.status === 'failed')).toBe(
      true
    );
  });
  it('climbs through multiple conditions in order', async () => {
    h.state.steps = [
      step('condition-1', 'condition', 0),
      step('condition-2', 'condition', 0, 'condition-1'),
      say('inner', 1, 'condition-2'),
      say('middle', 1, 'condition-1'),
      say('root', 1),
    ];
    await resumePendingExecution(pending('condition-2'));
    expect(h.state.metaSendCalls.map((c) => c.text)).toEqual([
      'inner',
      'middle',
      'root',
    ]);
  });
  it('stops at a second wait while climbing and completes only the old segment', async () => {
    h.state.steps = [
      step('condition-1', 'condition', 0),
      say('inside', 1, 'condition-1'),
      wait('wait2', 1),
      say('outside', 2),
    ];
    await resumePendingExecution(pending());
    expect(h.state.metaSendCalls.map((c) => c.text)).toEqual(['inside']);
    expect(h.state.insertCalls).toContainEqual(
      expect.objectContaining({
        table: 'automation_pending_executions',
        payload: expect.objectContaining({
          parent_step_id: null,
          next_step_position: 2,
        }),
      })
    );
    expect(
      h.state.rpcCalls.filter(
        (c) => c.name === 'complete_automation_wait_continuation'
      )
    ).toHaveLength(1);
    h.state.completedWaitIds = ['pending-nested'];
    await resumePendingExecution(pending());
    expect(h.state.metaSendCalls).toHaveLength(1);
    expect(
      h.state.insertCalls.filter(
        (c) => c.table === 'automation_pending_executions'
      )
    ).toHaveLength(1);
  });
  it('does not run outer steps after an inner send failure', async () => {
    h.state.steps = [
      step('condition-1', 'condition', 0),
      say('inside', 1, 'condition-1'),
      say('outside', 1),
    ];
    const { engineSendText } = await import('./meta-send');
    vi.mocked(engineSendText).mockRejectedValueOnce(
      new Error('delivery unknown')
    );
    await resumePendingExecution(pending());
    expect(h.state.metaSendCalls).toEqual([]);
    expect(h.state.logUpdates.at(-1)).toMatchObject({ status: 'failed' });
  });
  it('fails closed when a parent was deleted rather than declaring success', async () => {
    h.state.steps = [];
    await expect(resumePendingExecution(pending())).rejects.toThrow(
      'parent condition is unavailable'
    );
    expect(
      h.state.rpcCalls.filter(
        (c) => c.name === 'complete_automation_wait_continuation'
      )
    ).toHaveLength(0);
  });
  it('retains the old pending-row acceptance marker through outer scopes', async () => {
    h.state.steps = [step('condition-1', 'condition', 0), say('outside', 1)];
    const { engineSendText } = await import('./meta-send');
    vi.mocked(engineSendText).mockImplementationOnce(async (input) => {
      await input.onBeforeMeta?.();
      await input.onMetaAccepted?.('outer-wamid');
      return { whatsapp_message_id: 'outer-wamid' };
    });
    await resumePendingExecution(pending());
    expect(h.state.rpcCalls).toContainEqual(
      expect.objectContaining({
        name: 'record_automation_retry_safety',
        args: expect.objectContaining({
          p_pending_execution_id: 'pending-nested',
          p_safety: expect.objectContaining({
            provider_message_id: 'outer-wamid',
          }),
        }),
      })
    );
  });
});

describe('workspace timezone message routing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T08:00:00Z')); // 13:30 IST
    h.state.scopedSteps = true;
    h.state.owned = { id: 'c1' };
    h.state.ownedConversation = { id: 'conv1' };
    h.state.automations = [automationWithUpdateStep()];
    h.state.steps = [
      {
        id: 'hours',
        automation_id: 'a1',
        step_type: 'condition',
        position: 0,
        parent_step_id: null,
        step_config: { subject: 'time_of_day', operand: '18:00-09:00' },
      },
      ...(['yes', 'no'] as const).map((branch) => ({
        id: branch,
        automation_id: 'a1',
        step_type: 'send_message',
        position: 0,
        parent_step_id: 'hours',
        branch,
        step_config: { text: branch },
      })),
    ];
  });
  afterEach(() => vi.useRealTimers());
  const dispatch = () =>
    runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'new_message_received',
      contactId: 'c1',
      context: { conversation_id: 'conv1' },
    });
  it('routes using the saved workspace timezone and scopes the read to that account', async () => {
    await dispatch();
    expect(h.state.metaSendCalls.map((c) => c.text)).toEqual(['no']);
    expect(h.state.accountFilters).toContainEqual([['eq', 'id', ACCOUNT]]);
  });
  it('picks up a timezone settings change without editing the automation', async () => {
    h.state.workspaceTimezone = 'Europe/London';
    await dispatch();
    expect(h.state.metaSendCalls.map((c) => c.text)).toEqual(['no']); // 09:00 BST
    h.state.workspaceTimezone = 'America/New_York';
    await dispatch();
    expect(h.state.metaSendCalls.map((c) => c.text)).toEqual(['no', 'yes']); // 04:00 EDT
  });
  it('reads the current timezone after a wait resumes', async () => {
    h.state.workspaceTimezone = 'America/New_York';
    await resumePendingExecution({
      id: 'wait-timezone',
      automation_id: 'a1',
      account_id: ACCOUNT,
      user_id: 'u1',
      contact_id: 'c1',
      log_id: 'log1',
      parent_step_id: null,
      branch: null,
      next_step_position: 0,
      context: { conversation_id: 'conv1' },
    });
    expect(h.state.metaSendCalls.map((c) => c.text)).toEqual(['yes']);
  });
  it('uses the PMS property timezone for reservation conditions, without reading workspace preferences', async () => {
    h.state.workspaceTimezone = 'Asia/Kolkata';
    h.state.automations[0].trigger_type = 'reservation_confirmed';
    await runAutomationsForTrigger({
      accountId: ACCOUNT,
      triggerType: 'reservation_confirmed',
      contactId: 'c1',
      context: {
        conversation_id: 'conv1',
        reservation: {
          property_id: 'property-1',
          reservation_status: 'confirmed',
          property_timezone: 'America/New_York',
          channel: 'direct',
        } as never,
      },
    });
    expect(h.state.metaSendCalls.map((c) => c.text)).toEqual(['yes']);
    expect(h.state.accountFilters).toEqual([]);
  });

  it.each(['error', 'missing', 'invalid'])(
    'does not send either branch on %s timezone configuration',
    async (kind) => {
      h.state.timezoneLookupError = kind === 'error';
      h.state.workspaceTimezone =
        kind === 'missing' ? null : kind === 'invalid' ? 'bad' : 'Asia/Kolkata';
      await dispatch();
      expect(h.state.metaSendCalls).toEqual([]);
      expect(h.state.logUpdates.some((log) => log.status === 'failed')).toBe(
        true
      );
    }
  );
});
