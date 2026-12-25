import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { templateSubmitError } from '@/lib/whatsapp/template-submit-error';
import { listMessageVariableDefinitions } from '@/lib/message-variables/catalog';
import {
  compileSemanticTemplate,
  type SemanticTemplateMetadata,
} from '@/lib/whatsapp/semantic-template';
import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { resolveWhatsAppConnection } from '@/lib/whatsapp/connection-resolver';
import { submitMessageTemplate } from '@/lib/whatsapp/meta-api';
import {
  validateTemplatePayload,
  validateTemplateSubmissionBody,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators';
import { buildMetaTemplatePayload } from '@/lib/whatsapp/template-components';
import { ensureMediaHeaderHandle } from '@/lib/whatsapp/template-header-handle';
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize';

/**
 * Shared upsert payload builder — both the Meta-failure path and the
 * Meta-success path write nearly identical rows; dropping the shared
 * fields here means adding a column later only touches one spot.
 */
function buildUpsertRow(
  accountId: string,
  userId: string,
  connectionId: string,
  payload: TemplatePayload,
  extras: {
    status: 'DRAFT' | string;
    metaTemplateId: string | null;
    submissionError: string | null;
    semanticMetadata: SemanticTemplateMetadata;
  }
) {
  return {
    // Account tenancy — required NOT NULL on message_templates as
    // of migration 017. Without this an INSERT throws on the
    // not-null constraint.
    ...extras.semanticMetadata,
    account_id: accountId,
    // Original author — kept as audit only. The unique index is
    // still on (user_id, name, language) — see the upsert helper
    // for the cross-teammate dedup follow-up.
    user_id: userId,
    whatsapp_config_id: connectionId,
    name: payload.name,
    category: payload.category,
    language: payload.language,
    header_type: payload.header_type ?? null,
    header_content: payload.header_content ?? null,
    header_media_url: payload.header_media_url ?? null,
    header_handle: payload.header_handle ?? null,
    body_text: payload.body_text,
    footer_text: payload.footer_text ?? null,
    buttons: payload.buttons ?? null,
    sample_values: payload.sample_values ?? null,
    status: extras.status,
    meta_template_id: extras.metaTemplateId,
    submission_error: extras.submissionError,
    // Clear stale rejection_reason whenever we re-submit; the
    // webhook will set it again if Meta still rejects.
    rejection_reason: extras.submissionError ? null : null,
    last_submitted_at: new Date().toISOString(),
  };
}

async function upsertTemplateRow(
  supabase: SupabaseClient,
  row: ReturnType<typeof buildUpsertRow>,
  existingDraftId: string | null
) {
  if (existingDraftId) {
    // Keep the author and never overwrite a row another submit/sync has linked to Meta.
    const { user_id: _author, ...patch } = row;
    void _author;
    return supabase
      .from('message_templates')
      .update(patch)
      .eq('id', existingDraftId)
      .eq('account_id', row.account_id)
      .eq('whatsapp_config_id', row.whatsapp_config_id)
      .eq('status', 'DRAFT')
      .is('meta_template_id', null)
      .select()
      .single();
  }
  return supabase.from('message_templates').insert(row).select().single();
}

/**
 * Submit a template to Meta for approval AND persist it locally.
 *
 * Auth → fetch whatsapp_config → validate → (DRY_RUN short-circuit) →
 * POST to Meta → upsert local row by (user_id, name, language) with
 * status, meta_template_id, sample_values, last_submitted_at.
 *
 * When WHATSAPP_TEMPLATES_DRY_RUN=true, we skip the network call and
 * insert a row with a synthetic `dry-run-<uuid>` meta_template_id so
 * CI / local dev can exercise the full UI without a real Meta App.
 *
 * On the Meta side this is a one-way trip — a row can only be
 * submitted; editing or deleting requires hsm_id and lives in PR 4.
 */
export async function POST(request: Request) {
  try {
    // Message templates are settings-class data: `canEditSettings` and the
    // message_templates_insert/update RLS policies (migration 017) both
    // require 'admin'. Resolving account_id off the profile only proved
    // membership, so a viewer or agent could push a template to Meta for
    // approval — an external side effect RLS can't roll back — before the
    // local upsert was refused.
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    let payload: TemplatePayload;
    try {
      payload = (await request.json()) as TemplatePayload;
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON body.' },
        { status: 400 }
      );
    }

    if (payload.category === 'Authentication') {
      return NextResponse.json(
        {
          error:
            'AUTHENTICATION templates are not yet supported here — create them in Meta WhatsApp Manager and use "Sync from Meta".',
        },
        { status: 400 }
      );
    }

    let semanticMetadata: SemanticTemplateMetadata;
    try {
      if (!payload.semantic_content)
        throw new Error(
          'semantic_content is required for RZ-CRM template authoring.'
        );
      const compiled = compileSemanticTemplate(
        payload,
        payload.semantic_content,
        await listMessageVariableDefinitions({ db: supabase })
      );
      payload = compiled.transport;
      semanticMetadata = compiled.metadata;
      validateTemplatePayload(payload);
      validateTemplateSubmissionBody(payload.body_text);
    } catch (e) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : 'Validation failed.' },
        { status: 400 }
      );
    }

    const dryRun =
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === 'true' ||
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === '1';

    const requestedConnectionId =
      typeof (payload as TemplatePayload & { whatsapp_config_id?: unknown })
        .whatsapp_config_id === 'string'
        ? (payload as TemplatePayload & { whatsapp_config_id: string })
            .whatsapp_config_id
        : null;
    const config = await resolveWhatsAppConnection(supabase, {
      accountId,
      connectionId: requestedConnectionId,
    });

    // A semantic authoring request must not silently replace an already-submitted
    // template through the create/upsert path; edits use the lifecycle endpoint.
    const { data: existing, error } = await supabase
      .from('message_templates')
      .select('id, meta_template_id, status')
      .eq('account_id', accountId)
      .eq('whatsapp_config_id', config.id)
      .eq('name', payload.name)
      .eq('language', payload.language)
      .maybeSingle();
    if (error) throw error;
    if (existing && (existing.meta_template_id || existing.status !== 'DRAFT'))
      return NextResponse.json(
        {
          error: 'This template is already submitted. Use Edit to change it.',
        },
        { status: 409 }
      );

    let metaTemplateId: string;
    let metaStatus: string;

    if (dryRun) {
      metaTemplateId = `dry-run-${crypto.randomUUID()}`;
      metaStatus = 'PENDING';
    } else {
      if (!config.wabaId) {
        return NextResponse.json(
          {
            error:
              'WABA (WhatsApp Business Account) ID missing. Re-connect your account in Settings.',
          },
          { status: 400 }
        );
      }

      const accessToken = config.accessToken;

      // Media headers (image/video/document) need a Resumable-Upload
      // handle (Meta rejects a plain URL at creation). Derive it from
      // header_media_url before building the payload. Surfaces a 400 with
      // an actionable message (missing META_APP_ID, unreachable URL,
      // wrong type/size).
      try {
        await ensureMediaHeaderHandle(payload, accessToken);
      } catch (e) {
        return NextResponse.json(
          {
            error:
              e instanceof Error ? e.message : 'Header media upload failed.',
          },
          { status: 400 }
        );
      }

      const metaPayload = buildMetaTemplatePayload(payload);
      try {
        const meta = await submitMessageTemplate({
          wabaId: config.wabaId,
          accessToken,
          payload: metaPayload,
        });
        metaTemplateId = meta.id;
        metaStatus = meta.status;
      } catch (e) {
        const failure = templateSubmitError(e, accessToken);
        const message = failure.message;
        console.error('Meta template submission rejected', {
          code: failure.diagnostic?.code,
          error_subcode: failure.diagnostic?.error_subcode,
          fbtrace_id: failure.diagnostic?.fbtrace_id,
          http_status: failure.diagnostic?.http_status,
        });
        // Persist the failure so the user can retry; row stays DRAFT
        // until they fix and re-submit.
        await upsertTemplateRow(
          supabase,
          buildUpsertRow(accountId, userId, config.id, payload, {
            semanticMetadata,
            status: 'DRAFT',
            metaTemplateId: null,
            submissionError: failure.stored,
          }),
          existing?.id ?? null
        );
        const isRateLimit = failure.rateLimited;
        return NextResponse.json(
          {
            meta_error: failure.diagnostic,
            error: isRateLimit
              ? 'Meta rate limit hit (100 template creates per hour). Try again later.'
              : message,
          },
          { status: isRateLimit ? 429 : 502 }
        );
      }
    }

    const { data: row, error: upsertErr } = await upsertTemplateRow(
      supabase,
      buildUpsertRow(accountId, userId, config.id, payload, {
        semanticMetadata,
        status: normalizeStatus(metaStatus),
        metaTemplateId,
        submissionError: null,
      }),
      existing?.id ?? null
    );

    if (upsertErr) {
      // The submit succeeded on Meta's side but we failed to persist
      // locally. That's a data-drift state — surface the meta_template_id
      // so the user can recover via "Sync from Meta".
      return NextResponse.json(
        {
          error: `Submitted to Meta but failed to save locally: ${upsertErr.message}. Run "Sync from Meta" to recover.`,
          meta_template_id: metaTemplateId,
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      template: row,
      dry_run: dryRun,
    });
  } catch (error) {
    // Auth failures map to 401/403. Handled before the generic branch
    // below, which surfaces `error.message` as a 500 — reporting "you
    // aren't an admin" as a template submission failure would send the
    // user chasing the wrong problem.
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error);
    }
    console.error('Error submitting template:', error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : 'Failed to submit template.',
      },
      { status: 500 }
    );
  }
}
