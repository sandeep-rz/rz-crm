import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const migration = readFileSync(
  join(process.cwd(), 'supabase/migrations/104_worker_wakeup_skip_idle.sql'),
  'utf8'
);

describe('worker wake-up idle skip migration', () => {
  it('guards each wake function before pg_net http_post', () => {
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.wake_pms_webhook_event_worker()'
    );
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.wake_pms_automation_worker()'
    );
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.wake_whatsapp_worker()'
    );
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.wake_pms_initial_sync_worker()'
    );
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.wake_pms_reconciliation_worker()'
    );
    expect(migration).toMatch(
      /wake_pms_webhook_event_worker[\s\S]*IF NOT EXISTS[\s\S]*THEN\s+RETURN NULL;[\s\S]*net\.http_post/
    );
    expect(migration).toMatch(
      /wake_pms_automation_worker[\s\S]*IF NOT EXISTS[\s\S]*automation_pending_executions[\s\S]*net\.http_post/
    );
    expect(migration).toMatch(
      /wake_whatsapp_worker[\s\S]*process_whatsapp_coexistence_event\(5, 1\)[\s\S]*IF NOT EXISTS[\s\S]*net\.http_post/
    );
  });

  it('re-enables the three minute cron jobs without changing schedules', () => {
    expect(migration).toContain("'whatsapp-coexistence-import'");
    expect(migration).toContain("'pms-webhook-event-worker'");
    expect(migration).toContain("'pms-automation-trigger-worker'");
    expect(migration).toContain("schedule := '* * * * *'");
    expect(migration).toContain('active := true');
  });

  it('uses the same shared worker token vault entry', () => {
    expect(migration).toContain("name = 'pms_sync_worker_token'");
    expect(migration).not.toMatch(/RZ_PMS_API_SECRET\s*=/);
  });
});
