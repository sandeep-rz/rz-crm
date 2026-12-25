import {
  requireRole,
  UnauthorizedError,
  ForbiddenError,
  toErrorResponse,
} from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import {
  listWabaPhoneNumbers,
  registerPhoneNumber,
  subscribeWabaToApp,
  unsubscribeWabaFromApp,
  verifyPhoneNumber,
} from '@/lib/whatsapp/meta-api';
import {
  explainMetaError,
  metaErrorPayload,
  type MetaConnectStep,
  type MetaErrorContext,
} from '@/lib/whatsapp/meta-error-explain';
import {
  describeWabaPhoneMismatch,
  isNumericMetaId,
  phoneNumberBelongsToWaba,
} from '@/lib/whatsapp/waba-pairing';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { resolveVerifyTokenForSave } from '@/lib/whatsapp/verify-token';

/**
 * Resolve the caller's account_id from their profile. Inlined here
 * (rather than going through `@/lib/auth/account.getCurrentAccount`)
 * because the GET handler wants to return shaped 200s for every
 * non-auth failure mode, not throw — keeping the helper minimal lets
 * the existing response branches stay as-is.
 *
 * Returns null if the user has no profile or no account; callers
 * should treat that the same as "not connected".
 */
async function resolveAccountId(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string
): Promise<string | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('account_id')
    .eq('user_id', userId)
    .maybeSingle();
  if (error || !data?.account_id) return null;
  return data.account_id as string;
}

function isEmbeddedSignupConnection(
  metadata?: { method?: string; onboarding_mode?: string } | null
) {
  return (
    metadata?.method === 'embedded_signup' ||
    metadata?.onboarding_mode === 'coexistence'
  );
}

// Lazy-initialised service-role client. We need it to detect a
// phone_number_id already claimed by a *different* user — under RLS,
// the user's own session can't see other users' rows, so the conflict
// would be invisible without the service role.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null;
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return _adminClient;
}

/**
 * Shape every failed Meta call into `{ error, meta }` — the actionable
 * text plus the code / subcode / fbtrace_id / step a user can quote to
 * Meta support. Status is 400 when the fix is on the user's side (token,
 * ids, PIN) and 502 when Meta has to change something (issue #505).
 */
function metaFailure(
  err: unknown,
  step: MetaConnectStep,
  ctx: MetaErrorContext
) {
  const explained = explainMetaError(err, step, ctx);
  console.error(
    `[whatsapp/config] Meta ${step} failed:`,
    explained.metaMessage,
    {
      code: explained.code,
      subcode: explained.subcode,
      fbtrace_id: explained.fbtraceId,
    }
  );
  return NextResponse.json(
    { error: explained.summary, meta: metaErrorPayload(explained) },
    { status: explained.httpStatus }
  );
}

function deleteConnectionError(error: { code?: string } | null) {
  if (error?.code === 'P0002') {
    return NextResponse.json(
      { error: 'WhatsApp connection not found' },
      { status: 404 }
    );
  }
  if (error?.code === '42501') {
    return NextResponse.json(
      {
        error: 'You do not have permission to delete this WhatsApp connection',
      },
      { status: 403 }
    );
  }
  return NextResponse.json(
    { error: 'Failed to delete WhatsApp connection' },
    { status: 500 }
  );
}

/** Local UI configuration only; live Meta health is an explicit verification operation. */
export async function GET(request: Request) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();
    if (authError || !user)
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const accountId = await resolveAccountId(supabase, user.id);
    if (!accountId)
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 }
      );
    const { data: configs, error } = await supabase
      .from('whatsapp_config')
      .select(
        'id, display_name, is_primary, phone_number_id, waba_id, verify_token, onboarding_metadata, coexistence_state, status, connected_at, registered_at, subscribed_apps_at, last_registration_error, mirror_inbound_media, created_at, updated_at'
      )
      .eq('account_id', accountId)
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: true });
    if (error)
      return NextResponse.json(
        { error: 'Failed to fetch WhatsApp configuration' },
        { status: 500 }
      );
    let importSummary: {
      connection_id: string;
      pending: number;
      failed: number;
    }[] = [];
    if (
      configs?.some(
        (row) => row.onboarding_metadata?.onboarding_mode === 'coexistence'
      )
    ) {
      // The user-scoped connection read above establishes the workspace. Private
      // receipt payloads remain service-role-only; return aggregate counts only.
      const db = createAdminClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
        { auth: { persistSession: false, autoRefreshToken: false } }
      );
      const { data, error: summaryError } = await db.rpc(
        'whatsapp_coexistence_import_summary',
        { p_account: accountId }
      );
      if (summaryError)
        return NextResponse.json(
          { error: 'Failed to fetch import progress' },
          { status: 503 }
        );
      importSummary = data ?? [];
    }
    const connections = (configs ?? []).map((row) => ({
      id: row.id,
      display_name: row.display_name || 'WhatsApp connection',
      is_primary: row.is_primary,
      phone_number_id: row.phone_number_id,
      waba_id: row.waba_id,
      has_verify_token: Boolean(row.verify_token),
      onboarding_metadata:
        row.onboarding_metadata?.method === 'embedded_signup'
          ? {
              method: 'embedded_signup',
              onboarding_mode: row.onboarding_metadata.onboarding_mode,
              display_phone_number:
                row.onboarding_metadata.display_phone_number,
              waba_name: row.onboarding_metadata.waba_name,
              billing_status: 'not_verified',
              token_expires_at: row.onboarding_metadata.token_expires_at,
            }
          : undefined,
      coexistence_state: row.coexistence_state,
      coexistence_import:
        importSummary.find((summary) => summary.connection_id === row.id) ??
        null,
      status: row.status,
      connected_at: row.connected_at,
      registered_at: row.registered_at,
      subscribed_apps_at: row.subscribed_apps_at,
      last_registration_error: row.last_registration_error,
      mirror_inbound_media: row.mirror_inbound_media,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
    const requestedId = new URL(request.url).searchParams.get('id');
    const selected = requestedId
      ? connections.find((row) => row.id === requestedId)
      : (connections.find((row) => row.is_primary) ??
        (connections.length === 1 ? connections[0] : undefined));
    if (requestedId && !selected)
      return NextResponse.json(
        { error: 'WhatsApp connection not found' },
        { status: 404 }
      );
    return NextResponse.json(
      {
        account_id: accountId,
        configured: connections.length > 0,
        connections,
        selected_connection_id: selected?.id ?? null,
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch {
    return NextResponse.json(
      { error: 'Failed to fetch WhatsApp configuration' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/whatsapp/config
 *
 * Saves or updates a manual WhatsApp config for the authenticated user.
 * Embedded Signup connections are rejected; those hosts reconnect with
 * Facebook. Verifies credentials with Meta first, then encrypts and stores.
 *
 * Every Meta failure answers `{ error, meta: { code, subcode,
 * fbtrace_id, step, field, message } }` — `error` is the actionable
 * text, `meta` is what to quote to Meta support. 400 = fix it on the
 * form (token / ids / PIN), 502 = Meta has to change something.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json();
    const {
      id: connectionId,
      display_name,
      phone_number_id,
      waba_id,
      access_token,
      verify_token,
      pin,
    } = body;

    if (!access_token || !phone_number_id) {
      return NextResponse.json(
        { error: 'access_token and phone_number_id are required' },
        { status: 400 }
      );
    }

    // Meta ids are decimal digit strings. Catch the classic paste
    // mistakes (the +phone number, a display name, a URL) here with a
    // named field, instead of letting Meta answer "(#100) Unsupported
    // get request" for a value we could have rejected up front.
    if (!isNumericMetaId(phone_number_id)) {
      return NextResponse.json(
        {
          error:
            'Phone Number ID must contain only digits — it is the numeric id shown under Meta → WhatsApp → API Setup, not the phone number itself.',
          field: 'phone_number_id',
        },
        { status: 400 }
      );
    }
    if (
      waba_id !== undefined &&
      waba_id !== null &&
      waba_id !== '' &&
      !isNumericMetaId(waba_id)
    ) {
      return NextResponse.json(
        {
          error:
            'WhatsApp Business Account ID must contain only digits — copy it from Meta → WhatsApp → API Setup.',
          field: 'waba_id',
        },
        { status: 400 }
      );
    }
    const metaCtx: MetaErrorContext = {
      phoneNumberId: phone_number_id,
      wabaId: waba_id || null,
    };

    if (pin !== undefined && pin !== null && pin !== '') {
      if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) {
        return NextResponse.json(
          { error: 'PIN must be exactly 6 digits.' },
          { status: 400 }
        );
      }
    }

    const { error: slotError } = await supabaseAdmin().rpc(
      'assert_whatsapp_connection_slot',
      {
        p_account: accountId,
        p_existing: connectionId ?? null,
        p_phone: phone_number_id,
      }
    );
    if (slotError)
      return NextResponse.json(
        {
          error:
            slotError.code === '23514'
              ? 'This workspace already has a WhatsApp connection. Manage the existing connection instead.'
              : 'WhatsApp setup is temporarily unavailable. Please try again later.',
        },
        { status: slotError.code === '23514' ? 409 : 503 }
      );

    // Reject if another account has already claimed this phone_number_id.
    // The webhook resolves inbound traffic by this globally unique Meta id;
    // allowing a second workspace to claim it would make tenant routing
    // ambiguous. Teammates share the workspace's connection collection, so
    // ownership is compared by account_id rather than author user_id.
    const { data: claimed, error: claimedError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('account_id')
      .eq('phone_number_id', phone_number_id)
      .neq('account_id', accountId)
      .maybeSingle();

    if (claimedError) {
      console.error('Error checking phone_number_id ownership:', claimedError);
      return NextResponse.json(
        { error: 'Failed to validate configuration' },
        { status: 500 }
      );
    }

    if (claimed) {
      return NextResponse.json(
        {
          error:
            'This WhatsApp phone number is already linked to another account on this instance. Each phone number can only be connected to one wacrm user.',
        },
        { status: 409 }
      );
    }

    // Look up the exact existing connection before talking to Meta.
    // Embedded Signup rows must not be rewritten by the manual
    // credential form; reconnect belongs on the Facebook path.
    let existingQuery = supabase
      .from('whatsapp_config')
      .select(
        'id, registered_at, phone_number_id, waba_id, verify_token, onboarding_metadata'
      )
      .eq('account_id', accountId);
    existingQuery = connectionId
      ? existingQuery.eq('id', connectionId)
      : existingQuery.eq('phone_number_id', phone_number_id);
    const { data: existing, error: existingError } =
      await existingQuery.maybeSingle();
    if (existingError)
      return NextResponse.json(
        { error: 'Failed to validate configuration' },
        { status: 500 }
      );
    if (connectionId && !existing) {
      return NextResponse.json(
        { error: 'WhatsApp connection not found' },
        { status: 404 }
      );
    }
    if (isEmbeddedSignupConnection(existing?.onboarding_metadata)) {
      return NextResponse.json(
        {
          error:
            'This WhatsApp connection was created with Embedded Signup. Reconnect it with Facebook instead of saving API credentials.',
        },
        { status: 409 }
      );
    }

    // Verify credentials with Meta BEFORE saving
    let phoneInfo;
    try {
      phoneInfo = await verifyPhoneNumber({
        phoneNumberId: phone_number_id,
        accessToken: access_token,
      });
    } catch (err) {
      return metaFailure(err, 'verify_number', metaCtx);
    }

    // The number resolves — now make sure it lives under the WABA the
    // user typed. A foreign-but-valid WABA ID used to save fine and
    // subscribe the *wrong* account, surfacing days later as a webhook
    // that never fires. Failing here names the mismatch instead.
    if (waba_id) {
      let wabaNumbers;
      try {
        wabaNumbers = await listWabaPhoneNumbers({
          wabaId: waba_id,
          accessToken: access_token,
        });
      } catch (err) {
        return metaFailure(err, 'waba_phone_numbers', metaCtx);
      }
      if (!phoneNumberBelongsToWaba(wabaNumbers, phone_number_id)) {
        return NextResponse.json(
          {
            error: describeWabaPhoneMismatch(
              wabaNumbers,
              phone_number_id,
              waba_id
            ),
            field: 'waba_id',
            meta: {
              code: null,
              subcode: null,
              fbtrace_id: null,
              step: 'waba_phone_numbers',
              field: 'waba_id',
              message: 'phone_number_id is not listed under waba_id',
            },
          },
          { status: 400 }
        );
      }
    }

    // Encrypt sensitive tokens before storing.
    let encryptedAccessToken: string;
    let encryptedVerifyToken: string | null;
    try {
      encryptedAccessToken = encrypt(access_token);
      encryptedVerifyToken = resolveVerifyTokenForSave(
        verify_token,
        existing?.verify_token ?? null
      );
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unknown encryption error';
      console.error('Encryption failed:', message);
      return NextResponse.json(
        {
          error:
            'Failed to encrypt token. Check that ENCRYPTION_KEY is a valid 64-character hex string in your environment variables.',
        },
        { status: 500 }
      );
    }

    const sameNumber =
      existing?.phone_number_id === phone_number_id &&
      existing?.registered_at != null;

    // Step 1: register the phone number for inbound webhooks.
    //
    // Attempted on first save AND whenever the user supplies a fresh
    // PIN (e.g. they rotated the 2FA PIN in Meta Manager). Skipped
    // when the same number is already registered and no PIN was
    // supplied — re-registering an already-active number with a
    // stale PIN would actually fail and undo the active subscription.
    let registeredAt: string | null = existing?.registered_at ?? null;
    let registrationError: string | null = null;
    let registrationMeta: ReturnType<typeof metaErrorPayload> | null = null;
    // True when registration was deliberately skipped because no PIN
    // was supplied (see below). Distinct from registrationError — this
    // is not a failure, just an incomplete-but-valid save.
    let registrationSkipped = false;

    const needsRegistration =
      existing?.onboarding_metadata?.onboarding_mode !== 'coexistence' &&
      (!sameNumber || (typeof pin === 'string' && pin.length > 0));
    if (needsRegistration) {
      if (!pin) {
        // No PIN provided. Meta TEST numbers (Developer Console) are
        // pre-registered by Meta and expose no two-step verification
        // PIN to set, so requiring one made them impossible to connect
        // (issue #242). The /register + PIN step only matters for
        // production numbers under a shared WABA (issue #136), so treat
        // it as best-effort: skip it, save the (already Meta-verified)
        // credentials as connected, and leave registered_at null. The
        // UI surfaces a separate "Not registered" banner with a path to
        // add a PIN later for users who do need inbound webhook routing.
        registrationSkipped = true;
      } else {
        try {
          await registerPhoneNumber({
            phoneNumberId: phone_number_id,
            accessToken: access_token,
            pin,
          });
          registeredAt = new Date().toISOString();
        } catch (err) {
          const explained = explainMetaError(err, 'register', metaCtx);
          registrationError = explained.summary;
          registrationMeta = metaErrorPayload(explained);
          console.error(
            'Phone number /register failed:',
            explained.metaMessage,
            registrationMeta
          );
          // We deliberately fall through and still save the row so the
          // user can retry without re-entering everything. The UI
          // surfaces `last_registration_error` so they see WHY it's
          // not actually live yet.
        }
      }
    }

    // Step 2: subscribe the WABA to this app. Idempotent on Meta's
    // side, so we call on every save and persist the timestamp.
    // Skipped only when there's no waba_id (legacy rows from before
    // we required it).
    //
    // A failure here used to be swallowed with a console.warn, which
    // left the user with a green "connected" banner and a webhook that
    // never fired. Without this subscription Meta delivers nothing, so
    // treat it as a failed connect and say why (issue #505). Nothing
    // has been written yet, so the user just fixes the cause and saves
    // again.
    let subscribedAppsAt: string | null = null;
    if (waba_id) {
      try {
        await subscribeWabaToApp({
          wabaId: waba_id,
          accessToken: access_token,
        });
        subscribedAppsAt = new Date().toISOString();
      } catch (err) {
        return metaFailure(err, 'subscribe_waba', metaCtx);
      }
    }

    // Persist everything in one shot. If /register failed we still
    // store the credentials and the error so the UI can guide the
    // user through a retry.
    const baseRow = {
      display_name:
        typeof display_name === 'string' && display_name.trim()
          ? display_name.trim().slice(0, 80)
          : phoneInfo?.display_phone_number || 'WhatsApp connection',
      phone_number_id,
      waba_id: waba_id || null,
      access_token: encryptedAccessToken,
      verify_token: encryptedVerifyToken,
      status: registrationError ? 'disconnected' : 'connected',
      connected_at: registrationError ? null : new Date().toISOString(),
      registered_at: registrationError ? null : registeredAt,
      subscribed_apps_at: subscribedAppsAt ?? null,
      last_registration_error: registrationError,
      updated_at: new Date().toISOString(),
    };

    if (existing) {
      const { error: updateError } = await supabaseAdmin()
        .from('whatsapp_config')
        .update(baseRow)
        .eq('id', existing.id)
        .eq('account_id', accountId);

      if (updateError) {
        console.error('Error updating whatsapp_config:', updateError);
        return NextResponse.json(
          { error: 'Failed to update configuration' },
          { status: 500 }
        );
      }
    } else {
      // Insert with both columns: `account_id` is the tenancy key and
      // `user_id` is the audit column identifying which member of the
      // workspace saved this connection.
      const { count } = await supabase
        .from('whatsapp_config')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId);
      const shouldBePrimary = (count ?? 0) === 0;
      const { data: inserted, error: insertError } = await supabaseAdmin()
        .from('whatsapp_config')
        .insert({
          account_id: accountId,
          user_id: userId,
          is_primary: shouldBePrimary,
          ...baseRow,
        })
        .select('id')
        .single();

      if (insertError) {
        console.error('Error inserting whatsapp_config:', insertError);
        return NextResponse.json(
          { error: 'Failed to save configuration' },
          { status: 500 }
        );
      }
      if (!shouldBePrimary && body.is_primary === true && inserted) {
        const { error: primaryError } = await supabase.rpc(
          'set_primary_whatsapp_connection',
          { connection_id: inserted.id }
        );
        if (primaryError) {
          return NextResponse.json(
            { error: 'Saved, but failed to set primary connection' },
            { status: 500 }
          );
        }
      }
    }

    if (registrationError) {
      // Save succeeded but the number isn't actually live. Return
      // 200 with a structured error so the UI can show the specific
      // remediation step instead of a generic toast.
      return NextResponse.json({
        success: false,
        saved: true,
        registered: false,
        registration_error: registrationError,
        error: registrationError,
        meta: registrationMeta,
        phone_info: phoneInfo,
      });
    }

    return NextResponse.json({
      success: true,
      saved: true,
      registered: registeredAt != null,
      // Credentials are valid and saved, but inbound webhook
      // registration was skipped because no PIN was supplied (e.g. a
      // Meta test number). The UI shows the "Not registered" banner
      // rather than claiming the number is fully live.
      registration_skipped: registrationSkipped,
      phone_info: phoneInfo,
    });
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError)
      return toErrorResponse(error);
    console.error('Error in WhatsApp config POST:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user)
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const accountId = await resolveAccountId(supabase, user.id);
    if (!accountId)
      return NextResponse.json(
        { error: 'No active workspace' },
        { status: 403 }
      );
    const body = await request.json();
    const id = typeof body.id === 'string' ? body.id : '';
    if (!id)
      return NextResponse.json({ error: 'id is required' }, { status: 400 });

    const { data: owned } = await supabase
      .from('whatsapp_config')
      .select('id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (!owned)
      return NextResponse.json(
        { error: 'WhatsApp connection not found' },
        { status: 404 }
      );

    if (body.action === 'set_primary' || body.is_primary === true) {
      const { error } = await supabase.rpc('set_primary_whatsapp_connection', {
        connection_id: id,
      });
      if (error)
        return NextResponse.json(
          { error: 'Failed to set primary connection' },
          { status: 500 }
        );
      return NextResponse.json({ success: true });
    }

    const changes: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (typeof body.display_name === 'string' && body.display_name.trim()) {
      changes.display_name = body.display_name.trim().slice(0, 80);
    }
    if (typeof body.mirror_inbound_media === 'boolean') {
      changes.mirror_inbound_media = body.mirror_inbound_media;
    }
    const { error } = await supabaseAdmin()
      .from('whatsapp_config')
      .update(changes)
      .eq('id', id)
      .eq('account_id', accountId);
    if (error)
      return NextResponse.json(
        { error: 'Failed to update connection' },
        { status: 500 }
      );
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error in WhatsApp config PATCH:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

export const PUT = POST;

/**
 * DELETE /api/whatsapp/config
 *
 * Removes one connection from the authenticated user's active workspace.
 * Migration 047 owns primary replacement and deletion atomically.
 */
export async function DELETE(request: Request) {
  try {
    const supabase = await createClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const accountId = await resolveAccountId(supabase, user.id);
    if (!accountId) {
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 }
      );
    }

    const { data: membership } = await supabase
      .from('account_members')
      .select('role')
      .eq('account_id', accountId)
      .eq('user_id', user.id)
      .maybeSingle();
    if (
      !membership ||
      (membership.role !== 'admin' && membership.role !== 'owner')
    ) {
      return NextResponse.json(
        { error: 'This action requires the admin role or higher' },
        { status: 403 }
      );
    }

    const connectionId = new URL(request.url).searchParams.get('id');
    if (!connectionId) {
      return NextResponse.json({ error: 'id is required' }, { status: 400 });
    }
    const { data: target, error: targetError } = await supabase
      .from('whatsapp_config')
      .select('id')
      .eq('id', connectionId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (targetError) {
      console.error(
        '[whatsapp/config DELETE] Ownership check failed:',
        targetError
      );
      return NextResponse.json(
        { error: 'Failed to verify WhatsApp connection' },
        { status: 500 }
      );
    }
    if (!target)
      return NextResponse.json(
        { error: 'WhatsApp connection not found' },
        { status: 404 }
      );

    const { data: connectionRow } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('waba_id, access_token')
      .eq('id', connectionId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (connectionRow?.waba_id && connectionRow.access_token) {
      try {
        await unsubscribeWabaFromApp({
          wabaId: connectionRow.waba_id,
          accessToken: decrypt(connectionRow.access_token),
        });
      } catch (err) {
        console.warn('[whatsapp/config DELETE] WABA unsubscribe failed:', err);
      }
    }

    const { data: promotedConnectionId, error: deleteError } =
      await supabase.rpc('delete_whatsapp_connection', {
        connection_id: connectionId,
      });

    if (deleteError) {
      console.error(
        '[whatsapp/config DELETE] Atomic deletion failed:',
        deleteError
      );
      return deleteConnectionError(deleteError);
    }

    return NextResponse.json({
      success: true,
      promoted_connection_id: promotedConnectionId ?? null,
    });
  } catch (error) {
    console.error('Error in WhatsApp config DELETE:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
