import type { SendTiming } from './send-timing';
import { acquireMetaSend } from './send-policy';
/**
 * Meta WhatsApp Cloud API helpers.
 *
 * Every function takes a single options object (named parameters) instead
 * of positional arguments. This was a deliberate choice after the same
 * swapped-args bug was found four times in a row with the positional form
 * (e.g. `(accessToken, phoneNumberId)` vs `(phoneNumberId, accessToken)`).
 * With named params, a typo surfaces immediately as a TypeScript error
 * instead of a runtime rejection from Meta.
 */

import { isBusinessScopedUserId } from './wa-identity';
import { isMetaMediaId, parseMetaMediaUrl } from './meta-media-url';
import { META_API_BASE } from './meta-version';

export interface MetaSendResult {
  messageId: string;
}

export interface MetaPhoneInfo {
  id: string;
  display_phone_number: string;
  verified_name?: string;
  quality_rating?: string;
}

interface MetaErrorResponse {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    type?: string;
    fbtrace_id?: string;
    error_user_title?: string;
    error_user_msg?: string;
    /** WhatsApp-specific envelope — `details` is the human-readable part. */
    error_data?: { messaging_product?: string; details?: string };
  };
}

/**
 * A Graph API failure with Meta's structured envelope preserved.
 *
 * `message` stays what it always was (Meta's `error.message`, or the
 * caller's fallback when the body wasn't JSON) so every existing
 * `err.message` consumer keeps working. The extra fields are what
 * `meta-error-explain.ts` needs to say *why* a call failed and which
 * setting to check — and what a user has to quote to Meta support
 * (`fbtrace_id`). Issue #505.
 */
export class MetaApiError extends Error {
  readonly code: number | null;
  readonly subcode: number | null;
  readonly type: string | null;
  readonly fbtraceId: string | null;
  readonly httpStatus: number;
  readonly userTitle: string | null;
  readonly userMessage: string | null;
  /** `error.error_data.details` — WhatsApp endpoints put the useful text here. */
  readonly details: string | null;

  constructor(
    message: string,
    fields: {
      code?: number | null;
      subcode?: number | null;
      type?: string | null;
      fbtraceId?: string | null;
      httpStatus: number;
      userTitle?: string | null;
      userMessage?: string | null;
      details?: string | null;
    }
  ) {
    super(message);
    this.name = 'MetaApiError';
    this.code = fields.code ?? null;
    this.subcode = fields.subcode ?? null;
    this.type = fields.type ?? null;
    this.fbtraceId = fields.fbtraceId ?? null;
    this.httpStatus = fields.httpStatus;
    this.userTitle = fields.userTitle ?? null;
    this.userMessage = fields.userMessage ?? null;
    this.details = fields.details ?? null;
  }
}
/** A definite local refusal, before HTTP. Background callers keep unsent work. */
export class MetaSendPolicyError extends MetaApiError {
  constructor(
    readonly reason: 'rate_limited' | 'disconnected' | 'unavailable',
    readonly retryAfterMs = 0
  ) {
    super(
      reason === 'disconnected'
        ? 'WhatsApp is disconnected. Reconnect before sending.'
        : 'WhatsApp is busy. Retry shortly.',
      { httpStatus: reason === 'disconnected' ? 409 : 429 }
    );
    this.name = 'MetaSendPolicyError';
  }
}
async function guardMetaSend(phoneNumberId: string) {
  let allowance: number;
  try {
    allowance = await acquireMetaSend(phoneNumberId);
    // One short wait avoids failing a sequential send loop at the next 50ms
    // boundary. Recheck lifecycle when obtaining the actual allowance.
    if (allowance > 0 && allowance <= 75) {
      await new Promise((resolve) => setTimeout(resolve, allowance));
      allowance = await acquireMetaSend(phoneNumberId);
    }
  } catch {
    throw new MetaSendPolicyError('unavailable');
  }
  if (allowance < 0) throw new MetaSendPolicyError('disconnected');
  if (allowance > 0) throw new MetaSendPolicyError('rate_limited', allowance);
}

/**
 * Read a failed Graph response into a MetaApiError without throwing.
 * Consumes the body — call at most once per response.
 */
async function readMetaError(
  response: Response,
  fallback: string
): Promise<MetaApiError> {
  let message = fallback;
  let envelope: MetaErrorResponse['error'] | undefined;
  try {
    const data = (await response.json()) as MetaErrorResponse;
    envelope = data.error;
    if (envelope?.message) message = envelope.message;
  } catch {
    // response body wasn't JSON — keep the fallback
  }
  return new MetaApiError(message, {
    code: typeof envelope?.code === 'number' ? envelope.code : null,
    subcode:
      typeof envelope?.error_subcode === 'number'
        ? envelope.error_subcode
        : null,
    type: envelope?.type ?? null,
    fbtraceId: envelope?.fbtrace_id ?? null,
    httpStatus: response.status,
    userTitle:
      typeof envelope?.error_user_title === 'string'
        ? envelope.error_user_title
        : null,
    userMessage:
      typeof envelope?.error_user_msg === 'string'
        ? envelope.error_user_msg
        : null,
    details: envelope?.error_data?.details ?? null,
  });
}

async function throwMetaError(
  response: Response,
  fallback: string
): Promise<never> {
  throw await readMetaError(response, fallback);
}

// ============================================================
// Phone number / account
// ============================================================

export interface VerifyPhoneNumberArgs {
  phoneNumberId: string;
  accessToken: string;
}

/**
 * Verify a Meta phone number ID by fetching its public metadata
 * (display_phone_number, verified_name, quality_rating).
 */
export type AppSecretOwnership = 'owner' | 'not_owner' | 'unknown';

const APP_SECRET_CHECK_TIMEOUT_MS = 10_000;
const META_INVALID_TOKEN_CODE = 190;

async function fetchAppIdOfToken(accessToken: string): Promise<string | null> {
  const response = await fetch(`${META_API_BASE}/app?fields=id`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(APP_SECRET_CHECK_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const app = (await response.json()) as { id?: unknown };
  return typeof app.id === 'string' ? app.id : null;
}

async function inspectTokenAsApp(args: {
  appId: string;
  appSecret: string;
  accessToken: string;
}): Promise<AppSecretOwnership> {
  const { appId, appSecret, accessToken } = args;
  const params = new URLSearchParams({ input_token: accessToken });
  const response = await fetch(`${META_API_BASE}/debug_token?${params}`, {
    headers: { Authorization: `Bearer ${appId}|${appSecret}` },
    signal: AbortSignal.timeout(APP_SECRET_CHECK_TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = await readMetaError(
      response,
      `Meta API error: ${response.status}`
    );
    return error.code === META_INVALID_TOKEN_CODE ? 'not_owner' : 'unknown';
  }
  const inspection = (await response.json()) as { data?: { app_id?: unknown } };
  return inspection.data?.app_id === appId ? 'owner' : 'unknown';
}

export async function checkAppSecretOwnsToken(args: {
  accessToken: string;
  appSecret: string;
}): Promise<AppSecretOwnership> {
  try {
    const appId = await fetchAppIdOfToken(args.accessToken);
    if (!appId) return 'unknown';
    return await inspectTokenAsApp({ ...args, appId });
  } catch {
    return 'unknown';
  }
}

export async function verifyPhoneNumber(
  args: VerifyPhoneNumberArgs
): Promise<MetaPhoneInfo> {
  const { phoneNumberId, accessToken } = args;
  const url = `${META_API_BASE}/${phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  return response.json();
}

// ============================================================
// Cloud API registration (subscription for inbound webhooks)
// ============================================================
//
// Saving a phone_number_id + access_token to whatsapp_config is NOT
// enough to receive inbound events from Meta. Two extra calls are
// required:
//
//   POST /{phone_number_id}/register
//     Subscribes the number for THIS app's webhook. Requires a
//     6-digit 2FA PIN the user previously set in Meta WhatsApp
//     Manager → Two-step verification. Without /register, inbound
//     events are routed to whichever app last claimed the number
//     (often the one that did Embedded Signup) — so a second user
//     adding a second number under the same WABA silently loses
//     every inbound message.
//
//   POST /{waba_id}/subscribed_apps
//     Subscribes the WABA itself to this app. Required exactly
//     once per WABA, but idempotent so calling on every save is
//     safe and cheap.
//
// Both calls are no-ops when already done — Meta returns success +
// the helpers below treat that as success.

export interface RegisterPhoneNumberArgs {
  phoneNumberId: string;
  accessToken: string;
  /**
   * 6-digit PIN the user set in Meta WhatsApp Manager →
   * Two-step verification. If 2FA is not enabled on the number,
   * Meta rejects /register with a clear error and the user is
   * pointed at the right setting in the UI.
   */
  pin: string;
}

export interface RegisterPhoneNumberResult {
  success: boolean;
  /**
   * True when Meta indicated the number was already registered to
   * THIS app — same outcome as a fresh registration from the
   * caller's POV, surfaced separately for logging clarity.
   */
  alreadyRegistered: boolean;
}

/**
 * Register a phone number for inbound webhook events.
 *
 * Errors that should be surfaced verbatim to the user:
 *   * Missing / wrong PIN  → "Two-step verification PIN required..."
 *   * No 2FA enabled       → "Two-factor authentication is not on..."
 *   * Number on other app  → "Number is registered to another app..."
 */
export async function registerPhoneNumber(
  args: RegisterPhoneNumberArgs
): Promise<RegisterPhoneNumberResult> {
  const { phoneNumberId, accessToken, pin } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/register`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
  });

  if (response.ok) {
    return { success: true, alreadyRegistered: false };
  }

  // Meta returns an error envelope with a code. Code 133005 + the
  // text "already registered" appears when the number is already
  // subscribed to this app — that's success from the caller's
  // perspective, surface it as such.
  const error = await readMetaError(
    response,
    `Meta API error: ${response.status}`
  );
  if (/already.*registered/i.test(error.message)) {
    return { success: true, alreadyRegistered: true };
  }
  throw error;
}

export interface SubscribeWabaToAppArgs {
  signal?: AbortSignal;
  wabaId: string;
  accessToken: string;
}

/**
 * Subscribe the WABA to this Meta app's webhook. Idempotent — Meta
 * returns success even when the subscription already exists.
 */
export async function unsubscribeWabaFromApp(
  args: SubscribeWabaToAppArgs
): Promise<void> {
  const { wabaId, accessToken } = args;
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`;
  const response = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: args.signal,
  });
  if (!response.ok && response.status !== 404) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
}

export async function subscribeWabaToApp(
  args: SubscribeWabaToAppArgs
): Promise<void> {
  const { wabaId, accessToken } = args;
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: args.signal,
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
}

export interface ListWabaPhoneNumbersArgs {
  signal?: AbortSignal;
  wabaId: string;
  accessToken: string;
}

export interface WabaPhoneNumber {
  id: string;
  display_phone_number?: string;
  verified_name?: string;
}

/**
 * List the phone numbers that live under a WABA.
 *
 * Used by POST /api/whatsapp/config to prove the Phone Number ID the
 * user typed actually belongs to the WABA ID they typed. A mismatch
 * used to save fine and surface days later as "the webhook never
 * fires" — the WABA that got subscribed wasn't the one owning the
 * number (issue #505). Follows `paging.next` a few pages in case a
 * WABA holds more numbers than one page returns.
 */
export async function listWabaPhoneNumbers(
  args: ListWabaPhoneNumbersArgs
): Promise<WabaPhoneNumber[]> {
  const { wabaId, accessToken } = args;
  const out: WabaPhoneNumber[] = [];
  let url: string | undefined =
    `${META_API_BASE}/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name&limit=100`;
  for (let page = 0; url && page < 5; page++) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: args.signal,
    });
    if (!response.ok) {
      await throwMetaError(response, `Meta API error: ${response.status}`);
    }
    const data = (await response.json()) as {
      data?: WabaPhoneNumber[];
      paging?: { next?: string };
    };
    out.push(...(data.data ?? []));
    url = data.paging?.next;
  }
  return out;
}

export interface GetSubscribedAppsArgs {
  signal?: AbortSignal;
  wabaId: string;
  accessToken: string;
}

export interface SubscribedApp {
  whatsapp_business_api_data?: {
    id?: string;
    name?: string;
    link?: string;
  };
}

/**
 * Diagnostic — fetch the list of apps currently subscribed to this
 * WABA. The UI uses this to confirm OUR app is in the list when
 * the user clicks Verify Registration.
 */
export async function getSubscribedApps(
  args: GetSubscribedAppsArgs
): Promise<SubscribedApp[]> {
  const { wabaId, accessToken } = args;
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: args.signal,
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = (await response.json()) as { data?: SubscribedApp[] };
  return data.data ?? [];
}

// ============================================================
// Sending
// ============================================================

/**
 * Address a send at either a phone number or a business-scoped user ID.
 *
 * Meta uses two mutually-exclusive fields: `to` (+ `recipient_type`)
 * for a phone number, and `recipient` for a BSUID or parent BSUID
 * (issue #519). Every send helper below routes its `to` argument
 * through this, so callers hand over whichever identifier they hold and
 * don't have to know which field Meta wants.
 *
 * The two are never ambiguous: a sanitized phone number is digits only,
 * and a BSUID always carries a two-letter prefix and a dot.
 */
function recipientFields(to: string): Record<string, unknown> {
  return isBusinessScopedUserId(to)
    ? { recipient: to.trim() }
    : { recipient_type: 'individual', to };
}

export interface SendTextMessageArgs {
  timing?: SendTiming;
  phoneNumberId: string;
  accessToken: string;
  to: string;
  text: string;
  /** Meta's message_id of the message being replied to. Adds a `context` field
   *  so WhatsApp renders the new message as a reply with a quote preview. */
  contextMessageId?: string;
}

/**
 * Send a free-form WhatsApp text message.
 * Only works inside the 24-hour customer service window.
 */
export async function sendTextMessage(
  args: SendTextMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, text, contextMessageId } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: 'text',
    text: { body: text },
  };
  if (contextMessageId) {
    body.context = { message_id: contextMessageId };
  }
  if (args.timing)
    await args.timing.measure('allowance', () => guardMetaSend(phoneNumberId));
  else await guardMetaSend(phoneNumberId);
  const request = () =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
    });
  const response = args.timing
    ? await args.timing.measure('meta_http', request)
    : await request();
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

export type MediaKind = 'image' | 'video' | 'document' | 'audio';

export interface SendMediaMessageArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  kind: MediaKind;
  /** Public URL Meta fetches at send time. */
  link: string;
  /** Optional caption — Meta caps at 1024 chars. Documents + images + videos accept it; audio does NOT. */
  caption?: string;
  /** Document-only. Shown in the recipient's chat as the file name. Ignored for image/video/audio. */
  filename?: string;
  contextMessageId?: string;
}

/**
 * Send an image, video, document, or audio (voice note) via a public URL.
 *
 * Used by the Flows engine's `send_media` node and the inbox composer's
 * agent-initiated media sends. Mirrors `sendTextMessage` — single fetch,
 * throws on non-2xx, returns Meta's message id.
 *
 * Audio is special-cased: Meta rejects `caption` and `filename` on audio
 * messages, so we send `{ link }` only. WhatsApp auto-renders an
 * OGG/Opus file as a playable voice note (waveform) rather than a file
 * attachment.
 */
export async function sendMediaMessage(
  args: SendMediaMessageArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    kind,
    link,
    caption,
    filename,
    contextMessageId,
  } = args;
  if (!link) throw new Error('sendMediaMessage requires a link.');
  const url = `${META_API_BASE}/${phoneNumberId}/messages`;

  // Audio accepts neither caption nor filename per Meta's spec — adding
  // either yields a 400. image/video/document accept a caption; only
  // document accepts a filename.
  const media: Record<string, unknown> = { link };
  if (caption && kind !== 'audio') media.caption = caption;
  if (kind === 'document' && filename) media.filename = filename;

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: kind,
    [kind]: media,
  };
  if (contextMessageId) body.context = { message_id: contextMessageId };

  await guardMetaSend(phoneNumberId);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

import type { MessageTemplate } from '@/types';
import {
  buildSendComponents,
  type SendTimeParams,
} from './template-send-builder';

export interface SendTemplateMessageArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  templateName: string;
  /** Already validated semantic send payload; bypass legacy component rebuilding. */
  templatePayload?: {
    name: string;
    language: { code: string };
    components?: import('./template-send-builder').MetaSendComponent[];
  };
  language?: string;
  /**
   * Legacy body-only params. Kept for backward compat with callers
   * that haven't migrated to the structured `template` + `messageParams`
   * pair below. New callers should pass `template` so media headers
   * and URL buttons land on the send.
   */
  params?: string[];
  /**
   * The template row from message_templates. When provided, the helper
   * builds the full components array (header + body + buttons) via
   * buildSendComponents — that's the only way image/video/document
   * headers and URL-with-variable buttons actually reach the recipient.
   */
  template?: MessageTemplate;
  /**
   * Structured per-send values. Body variables go in `body`; header
   * text variables in `headerText`; media overrides in
   * `headerMediaUrl` / `headerMediaId`; URL/COPY_CODE button values
   * in `buttonParams` keyed by index.
   */
  messageParams?: SendTimeParams;
  /** Meta's message_id of the message being replied to. */
  contextMessageId?: string;
}

/**
 * Send a pre-approved WhatsApp message template. Required outside
 * the 24-hour window and for any first-touch messaging.
 *
 * Caller paths:
 *   - Legacy: pass `params: string[]` (body only). Same behaviour as
 *     before this helper learned about media + buttons.
 *   - Structured: pass `template` (and optionally `messageParams`).
 *     The full components array is built from the row so media
 *     headers + URL buttons land correctly.
 */
export async function sendTemplateMessage(
  args: SendTemplateMessageArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    templateName,
    language = 'en_US',
    params,
    template,
    messageParams,
    contextMessageId,
  } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/messages`;

  const templatePayload: Record<string, unknown> = {
    name: templateName,
    language: { code: language },
  };

  if (args.templatePayload) {
    // Use the assembly result verbatim, including its explicit language.
    Object.assign(templatePayload, args.templatePayload);
  } else if (template) {
    const components = buildSendComponents(template, {
      // Legacy callers pass body values in `params`; fold them into
      // `messageParams.body` so the new path covers them too.
      body: messageParams?.body ?? params,
      headerText: messageParams?.headerText,
      headerMediaUrl: messageParams?.headerMediaUrl,
      headerMediaId: messageParams?.headerMediaId,
      buttonParams: messageParams?.buttonParams,
    });
    if (components.length > 0) {
      templatePayload.components = components;
    }
  } else if (params && params.length > 0) {
    // Legacy body-only path — no template row available.
    templatePayload.components = [
      {
        type: 'body',
        parameters: params.map((p) => ({ type: 'text', text: String(p) })),
      },
    ];
  }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: 'template',
    template: templatePayload,
  };
  if (contextMessageId) {
    body.context = { message_id: contextMessageId };
  }

  await guardMetaSend(phoneNumberId);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

// ============================================================
// Resumable Upload (media handles for template headers)
// ============================================================
//
// Creating a message template with a media HEADER (image/video/
// document) requires an `example.header_handle` — Meta does NOT accept
// a plain public URL at creation time. The handle comes from the
// two-step Resumable Upload API, which is keyed on the Meta APP id (not
// the phone number / WABA):
//
//   1. POST /{app_id}/uploads?file_name&file_length&file_type&access_token
//        → { id: "upload:<session>" }
//   2. POST /{id}  (Authorization: OAuth <token>, file_offset: 0, raw bytes)
//        → { h: "<handle>" }
//
// See https://developers.facebook.com/docs/graph-api/guides/upload

export interface UploadResumableMediaArgs {
  /** Meta App id (env META_APP_ID) — resumable upload is app-scoped. */
  appId: string;
  accessToken: string;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}

/**
 * Upload a file via the Resumable Upload API and return the media
 * handle to use as `example.header_handle` when creating/editing a
 * template with a media header.
 */
export async function uploadResumableMedia(
  args: UploadResumableMediaArgs
): Promise<{ handle: string }> {
  const { appId, accessToken, fileName, mimeType, bytes } = args;

  // Step 1 — open an upload session.
  const startParams = new URLSearchParams({
    file_name: fileName,
    file_length: String(bytes.byteLength),
    file_type: mimeType,
    access_token: accessToken,
  });
  const startRes = await fetch(
    `${META_API_BASE}/${appId}/uploads?${startParams.toString()}`,
    { method: 'POST' }
  );
  if (!startRes.ok) {
    await throwMetaError(
      startRes,
      `Resumable upload start failed: ${startRes.status}`
    );
  }
  const startData = (await startRes.json()) as { id?: string };
  if (!startData.id) {
    throw new Error('Resumable upload did not return a session id.');
  }

  // Step 2 — upload the bytes. Note the `OAuth` auth scheme (not Bearer)
  // and the file_offset header, both required by this endpoint.
  const uploadRes = await fetch(`${META_API_BASE}/${startData.id}`, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${accessToken}`,
      file_offset: '0',
    },
    // Uint8Array is a valid BodyInit at runtime; cast around the
    // lib.dom ArrayBufferLike-vs-ArrayBuffer generic mismatch.
    body: bytes as unknown as BodyInit,
  });
  if (!uploadRes.ok) {
    await throwMetaError(
      uploadRes,
      `Resumable upload failed: ${uploadRes.status}`
    );
  }
  const uploadData = (await uploadRes.json()) as { h?: string };
  if (!uploadData.h) {
    throw new Error('Resumable upload did not return a file handle.');
  }
  return { handle: uploadData.h };
}

// ============================================================
// Template submission (Business Management API)
// ============================================================

import type { MetaTemplateSubmitPayload } from './template-components';

export interface SubmitMessageTemplateArgs {
  wabaId: string;
  accessToken: string;
  payload: MetaTemplateSubmitPayload;
}

export interface SubmitMessageTemplateResult {
  id: string;
  status: string;
  category?: string;
}

/**
 * Submit a message template to Meta for approval.
 *
 * Returns Meta's assigned template id + initial status (typically
 * PENDING). Caller persists `id` as `meta_template_id` so the
 * upcoming edit/delete flows can scope to this exact template (and
 * language variant) via `hsm_id`, rather than nuking every variant
 * with the same name.
 *
 * 429s from Meta (rate limit: 100 creates/hour/WABA) surface as a
 * regular `Error('Meta API error: 429')`. The route handler
 * distinguishes 429 and shows a more actionable toast.
 */
export async function submitMessageTemplate(
  args: SubmitMessageTemplateArgs
): Promise<SubmitMessageTemplateResult> {
  const { wabaId, accessToken, payload } = args;
  const url = `${META_API_BASE}/${wabaId}/message_templates`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  if (!data?.id) {
    throw new Error('Meta accepted the template but returned no id.');
  }
  return {
    id: String(data.id),
    status: typeof data.status === 'string' ? data.status : 'PENDING',
    category: typeof data.category === 'string' ? data.category : undefined,
  };
}

export interface EditMessageTemplateArgs {
  /** Meta's template id (stored locally as `meta_template_id`). */
  metaTemplateId: string;
  accessToken: string;
  /** Send the full components array — Meta replaces, not patches. */
  components: MetaTemplateSubmitPayload['components'];
  /** Optional — only certain category transitions are allowed by Meta. */
  category?: MetaTemplateSubmitPayload['category'];
}

export interface EditMessageTemplateResult {
  success: boolean;
}

/**
 * Edit an existing (APPROVED or REJECTED) message template.
 *
 * Meta caps edits at 10 per 30 days (and 1 per 24h for APPROVED
 * templates). Every edit re-triggers review, so the status flips
 * back to PENDING until Meta approves the new components.
 *
 * Note: PENDING / DISABLED / IN_APPEAL templates cannot be edited
 * — the route handler enforces that before calling here.
 */
export async function editMessageTemplate(
  args: EditMessageTemplateArgs
): Promise<EditMessageTemplateResult> {
  const { metaTemplateId, accessToken, components, category } = args;
  const body: Record<string, unknown> = { components };
  if (category) body.category = category;
  const response = await fetch(`${META_API_BASE}/${metaTemplateId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json().catch(() => ({}));
  return { success: data?.success !== false };
}

export interface DeleteMessageTemplateArgs {
  wabaId: string;
  accessToken: string;
  name: string;
  /**
   * Without `hsm_id`, Meta deletes EVERY language variant of the
   * template with this `name`. Pass the row's `meta_template_id`
   * to scope to a single variant.
   */
  metaTemplateId?: string;
}

/**
 * Delete a message template on Meta. Pass `metaTemplateId` to scope
 * to a single language variant — otherwise Meta nukes every variant
 * sharing the same `name`.
 */
export async function deleteMessageTemplate(
  args: DeleteMessageTemplateArgs
): Promise<void> {
  const { wabaId, accessToken, name, metaTemplateId } = args;
  const params = new URLSearchParams({ name });
  if (metaTemplateId) params.set('hsm_id', metaTemplateId);
  const url = `${META_API_BASE}/${wabaId}/message_templates?${params.toString()}`;
  const response = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  // Treat a 404 as a no-op — the template is already gone on Meta's
  // side, and we still want the local row removed.
  if (response.status === 404) return;
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
}

// ============================================================
// Reactions
// ============================================================

export interface SendReactionMessageArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  /** Meta's message_id of the message being reacted to. */
  targetMessageId: string;
  /** Single emoji, or empty string to remove an existing reaction. */
  emoji: string;
}

/**
 * Send a reaction (or removal) to a previously-exchanged message.
 * Empty `emoji` removes the reaction per Meta's spec.
 */
export async function sendReactionMessage(
  args: SendReactionMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, targetMessageId, emoji } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  await guardMetaSend(phoneNumberId);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      ...recipientFields(to),
      type: 'reaction',
      reaction: { message_id: targetMessageId, emoji },
    }),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

// ============================================================
// Typing indicator (rides on the read receipt)
// ============================================================

export interface SendTypingIndicatorArgs {
  phoneNumberId: string;
  accessToken: string;
  /** Meta's wamid of the INBOUND message we're about to answer — must
   *  come from a received-message webhook, not one of our own sends. */
  messageId: string;
}

/**
 * Mark an inbound message as read AND show "typing…" to the customer.
 *
 * One request does both: Meta's typing indicator is a field on the
 * read-status update. The indicator clears after 25 seconds or as soon
 * as the business sends a message, whichever comes first, so there is
 * nothing to cancel. Meta asks that it only be shown when a reply is
 * actually coming.
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/typing-indicators
 *
 * Returns nothing — the endpoint answers `{ success: true }` and mints
 * no message id. Callers should treat it as best-effort: a failure here
 * must never block the reply that follows.
 */
export async function sendTypingIndicator(
  args: SendTypingIndicatorArgs
): Promise<void> {
  const { phoneNumberId, accessToken, messageId } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
      typing_indicator: { type: 'text' },
    }),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
}

// ============================================================
// Interactive (button replies + list messages)
// ============================================================
//
// Meta's two flavours of interactive message — used by the Flows
// engine to drive scripted chatbot menus. Caller passes plain
// JS values; helpers shape the Meta payload and enforce Meta's
// limits BEFORE the network call so the failure mode is a
// developer-facing error rather than a customer-facing one.

/**
 * Meta limits for interactive messages, hard-coded so violations
 * fail at build/save time rather than as a 400 from the Meta API
 * mid-conversation. See:
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages
 */
export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  buttonIdMaxLength: 256,
  minCards: 2,
  maxCards: 10,
  cardBodyMaxLength: 160,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const;

export interface InteractiveButton {
  /** Stable id sent back in the webhook when tapped (≤ 256 chars). */
  id: string;
  /** Visible label (≤ 20 chars per Meta). */
  title: string;
}

export interface SendInteractiveButtonsArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  /** The body text — what the customer reads above the buttons. */
  bodyText: string;
  /** Optional plain-text header (≤ 60 chars). */
  headerText?: string;
  /** Photo above the text. Used instead of `headerText`. */
  headerImageUrl?: string;
  /** Optional grey footer line under the buttons (≤ 60 chars). */
  footerText?: string;
  /** 1–3 buttons. Validated against Meta's limits before sending. */
  buttons: InteractiveButton[];
  /** Meta's message_id of the message being replied to (quote preview). */
  contextMessageId?: string;
}

/**
 * Send an interactive message with up to 3 inline reply buttons. The
 * customer taps one and Meta delivers a webhook with
 * `messages[0].interactive.button_reply.id` set to the matching button.id.
 *
 * Validation throws BEFORE the network call so misconfigured flows
 * fail at save time, not during a live conversation.
 */
export async function sendInteractiveButtons(
  args: SendInteractiveButtonsArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    bodyText,
    headerText,
    headerImageUrl,
    footerText,
    buttons,
    contextMessageId,
  } = args;
  validateInteractiveBody(bodyText);
  validateInteractiveHeaderFooter(headerText, footerText);
  if (buttons.length < 1 || buttons.length > INTERACTIVE_LIMITS.maxButtons) {
    throw new Error(
      `Interactive button message requires 1-${INTERACTIVE_LIMITS.maxButtons} buttons (got ${buttons.length}).`
    );
  }
  const seenButtonIds = new Set<string>();
  for (const btn of buttons) {
    if (!btn.id) throw new Error('Interactive button missing id.');
    // Duplicate button ids make the tapped-button webhook ambiguous —
    // Meta rejects them, and the pre-flight validator (interactive.ts)
    // rejects them too, so guard here to keep the two paths in step.
    if (seenButtonIds.has(btn.id)) {
      throw new Error(
        `Interactive message has duplicate button id "${btn.id}".`
      );
    }
    seenButtonIds.add(btn.id);
    if (!btn.title)
      throw new Error(`Interactive button "${btn.id}" missing title.`);
    if (btn.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
      throw new Error(
        `Interactive button title "${btn.title}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
      );
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'button',
    body: { text: bodyText },
    action: {
      buttons: buttons.map((b) => ({
        type: 'reply',
        reply: { id: b.id, title: b.title },
      })),
    },
  };
  if (headerImageUrl)
    interactive.header = { type: 'image', image: { link: headerImageUrl } };
  else if (headerText) interactive.header = { type: 'text', text: headerText };
  if (footerText) interactive.footer = { text: footerText };

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: 'interactive',
    interactive,
  };
  if (contextMessageId) body.context = { message_id: contextMessageId };

  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  await guardMetaSend(phoneNumberId);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

export interface InteractiveCarouselCard {
  /** Public photo link. Meta downloads it when the message is sent. */
  image: string;
  /** Up to 160 characters and 2 line breaks. */
  body: string;
  /** Every card must have the same number of buttons. */
  buttons: InteractiveButton[];
}

export interface SendInteractiveCarouselArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  /** Text shown above the cards. */
  bodyText: string;
  /** 2-10 cards. */
  cards: InteractiveCarouselCard[];
}

/**
 * Send swipeable photo cards with reply buttons. No template is needed inside the 24-hour
 * window. A tap arrives like any other button reply.
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/interactive-media-carousel-messages
 */
export async function sendInteractiveCarousel(
  args: SendInteractiveCarouselArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, bodyText, cards } = args;
  validateInteractiveBody(bodyText);
  if (
    cards.length < INTERACTIVE_LIMITS.minCards ||
    cards.length > INTERACTIVE_LIMITS.maxCards
  )
    throw new Error(
      `Carousel requires ${INTERACTIVE_LIMITS.minCards}-${INTERACTIVE_LIMITS.maxCards} cards (got ${cards.length}).`
    );
  for (const card of cards) {
    if (!card.image) throw new Error('Carousel card is missing its image.');
    if (
      card.body.length > INTERACTIVE_LIMITS.cardBodyMaxLength ||
      card.body.split('\n').length > 3
    )
      throw new Error('Carousel card text is too long.');
    if (
      card.buttons.length < 1 ||
      card.buttons.length !== cards[0].buttons.length
    )
      throw new Error('Carousel cards need the same number of buttons.');
    for (const button of card.buttons)
      if (
        !button.id ||
        button.id.length > INTERACTIVE_LIMITS.buttonIdMaxLength ||
        !button.title ||
        button.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength
      )
        throw new Error(`Carousel button "${button.title}" is not valid.`);
  }

  await guardMetaSend(phoneNumberId);
  const response = await fetch(`${META_API_BASE}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      ...recipientFields(to),
      type: 'interactive',
      interactive: {
        type: 'carousel',
        body: { text: bodyText },
        action: {
          cards: cards.map((card, i) => ({
            card_index: i,
            // Meta's own examples use this type for reply-button cards too.
            type: 'cta_url',
            header: { type: 'image', image: { link: card.image } },
            body: { text: card.body },
            action: {
              buttons: card.buttons.map((button) => ({
                type: 'quick_reply',
                quick_reply: { id: button.id, title: button.title },
              })),
            },
          })),
        },
      },
    }),
  });
  if (!response.ok)
    await throwMetaError(response, `Meta API error: ${response.status}`);
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

export interface PaymentRequest {
  /** WhatsApp payment configuration that is linked to the host's gateway. */
  configuration: string;
  /** Our payment reference. WhatsApp accepts each one only once. */
  reference: string;
  /** What the guest pays for, up to 60 characters. */
  item: string;
  amountPaise: number;
  /** ISO time after which the guest can no longer pay. */
  expiresAt: string;
  seller: { name: string; city: string; postal_code: string };
}

/**
 * Ask for a payment inside WhatsApp (India, Razorpay).
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/pg
 */
export async function sendPaymentRequest(args: {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  bodyText: string;
  payment: PaymentRequest;
}): Promise<MetaSendResult> {
  const { bodyText, payment } = args;
  validateInteractiveBody(bodyText);
  const amount = { value: payment.amountPaise, offset: 100 };
  const { seller } = payment;
  return sendInteractive(args, {
    type: 'order_details',
    body: { text: bodyText },
    action: {
      name: 'review_and_pay',
      parameters: {
        reference_id: payment.reference,
        type: 'digital-goods',
        currency: 'INR',
        total_amount: amount,
        payment_settings: [
          {
            type: 'payment_gateway',
            payment_gateway: {
              type: 'razorpay',
              configuration_name: payment.configuration,
              // The PMS finds the payment in Razorpay by this receipt.
              razorpay: {
                receipt: payment.reference,
                notes: { reference: payment.reference },
              },
            },
          },
        ],
        order: {
          status: 'pending',
          expiration: {
            timestamp: String(Math.floor(Date.parse(payment.expiresAt) / 1000)),
            description: 'The time to pay has ended.',
          },
          items: [
            {
              retailer_id: payment.reference,
              name: payment.item,
              amount,
              quantity: 1,
              country_of_origin: 'India',
              importer_name: seller.name,
              importer_address: {
                address_line1: seller.name,
                city: seller.city,
                postal_code: seller.postal_code,
                country_code: 'IN',
              },
            },
          ],
          subtotal: amount,
          tax: { value: 0, offset: 100, description: 'Included in the price' },
        },
      },
    },
  });
}

/** Takes the pay button away. Meta refuses when the guest has paid or is paying now. */
export async function cancelPaymentRequest(args: {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  bodyText: string;
  reference: string;
}): Promise<MetaSendResult> {
  return sendInteractive(args, {
    type: 'order_status',
    body: { text: args.bodyText },
    action: {
      name: 'review_order',
      parameters: {
        reference_id: args.reference,
        order: { status: 'canceled', description: 'Replaced' },
      },
    },
  });
}

async function sendInteractive(
  args: { phoneNumberId: string; accessToken: string; to: string },
  interactive: Record<string, unknown>
): Promise<MetaSendResult> {
  await guardMetaSend(args.phoneNumberId);
  const response = await fetch(
    `${META_API_BASE}/${args.phoneNumberId}/messages`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${args.accessToken}`,
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        ...recipientFields(args.to),
        type: 'interactive',
        interactive,
      }),
    }
  );
  if (!response.ok)
    await throwMetaError(response, `Meta API error: ${response.status}`);
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

export interface PaymentConfiguration {
  name: string;
  provider: string;
  /** The gateway's own account id. */
  merchantId: string | null;
  active: boolean;
}

/** Payment configurations set up in WhatsApp Manager. */
export async function listPaymentConfigurations(args: {
  wabaId: string;
  accessToken: string;
}): Promise<PaymentConfiguration[]> {
  const response = await fetch(
    `${META_API_BASE}/${args.wabaId}/payment_configurations`,
    {
      headers: { Authorization: `Bearer ${args.accessToken}` },
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!response.ok)
    await throwMetaError(response, `Meta API error: ${response.status}`);
  const body = (await response.json()) as {
    data?: {
      payment_configurations?: {
        configuration_name?: string;
        provider_name?: string;
        provider_mid?: string;
        status?: string;
      }[];
    }[];
  };
  return (body.data ?? [])
    .flatMap((group) => group.payment_configurations ?? [])
    .flatMap((row) =>
      row.configuration_name
        ? {
            name: row.configuration_name,
            provider: (row.provider_name ?? '').toLowerCase(),
            merchantId: row.provider_mid ?? null,
            active: row.status?.toLowerCase() === 'active',
          }
        : []
    );
}

export interface InteractiveListRow {
  /** Stable id sent back in the webhook when tapped (≤ 200 chars). */
  id: string;
  /** Visible row title (≤ 24 chars per Meta). */
  title: string;
  /** Optional secondary line shown under the title (≤ 72 chars). */
  description?: string;
}

export interface InteractiveListSection {
  /** Optional section header shown above its rows. */
  title?: string;
  rows: InteractiveListRow[];
}

export interface SendInteractiveListArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  bodyText: string;
  /** Label of the tap-to-expand button on the message bubble. */
  buttonLabel: string;
  headerText?: string;
  footerText?: string;
  /**
   * 1–10 rows TOTAL across all sections. Meta caps the *total*, not
   * per-section. Validation enforces this before send.
   */
  sections: InteractiveListSection[];
  contextMessageId?: string;
}

/**
 * Send an interactive message with a tap-to-expand list of selectable
 * rows. Use when there are more options than the 3-button limit allows.
 * Webhook arrives with `messages[0].interactive.list_reply.id` set to
 * the matching row.id.
 */
export async function sendInteractiveList(
  args: SendInteractiveListArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    bodyText,
    buttonLabel,
    headerText,
    footerText,
    sections,
    contextMessageId,
  } = args;
  validateInteractiveBody(bodyText);
  validateInteractiveHeaderFooter(headerText, footerText);
  if (!buttonLabel) throw new Error('Interactive list requires a buttonLabel.');
  if (buttonLabel.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
    throw new Error(
      `Interactive list buttonLabel "${buttonLabel}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
    );
  }
  if (
    sections.length < 1 ||
    sections.length > INTERACTIVE_LIMITS.maxListSections
  ) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListSections} sections (got ${sections.length}).`
    );
  }
  const totalRows = sections.reduce((sum, s) => sum + s.rows.length, 0);
  if (totalRows < 1 || totalRows > INTERACTIVE_LIMITS.maxListRowsTotal) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListRowsTotal} rows total across all sections (got ${totalRows}).`
    );
  }
  const seenIds = new Set<string>();
  for (const section of sections) {
    for (const row of section.rows) {
      if (!row.id) throw new Error('Interactive list row missing id.');
      if (seenIds.has(row.id)) {
        throw new Error(`Interactive list has duplicate row id "${row.id}".`);
      }
      seenIds.add(row.id);
      if (!row.title)
        throw new Error(`Interactive list row "${row.id}" missing title.`);
      if (row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength) {
        throw new Error(
          `Interactive list row title "${row.title}" exceeds ${INTERACTIVE_LIMITS.listRowTitleMaxLength} chars.`
        );
      }
      if (
        row.description &&
        row.description.length > INTERACTIVE_LIMITS.listRowDescriptionMaxLength
      ) {
        throw new Error(
          `Interactive list row description for "${row.id}" exceeds ${INTERACTIVE_LIMITS.listRowDescriptionMaxLength} chars.`
        );
      }
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'list',
    body: { text: bodyText },
    action: {
      button: buttonLabel,
      sections: sections.map((s) => ({
        ...(s.title ? { title: s.title } : {}),
        rows: s.rows.map((r) => ({
          id: r.id,
          title: r.title,
          ...(r.description ? { description: r.description } : {}),
        })),
      })),
    },
  };
  if (headerText) interactive.header = { type: 'text', text: headerText };
  if (footerText) interactive.footer = { text: footerText };

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: 'interactive',
    interactive,
  };
  if (contextMessageId) body.context = { message_id: contextMessageId };

  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  await guardMetaSend(phoneNumberId);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

function validateInteractiveBody(bodyText: string): void {
  if (!bodyText) throw new Error('Interactive message requires bodyText.');
  if (bodyText.length > INTERACTIVE_LIMITS.bodyMaxLength) {
    throw new Error(
      `Interactive bodyText exceeds ${INTERACTIVE_LIMITS.bodyMaxLength} chars.`
    );
  }
}

function validateInteractiveHeaderFooter(
  headerText: string | undefined,
  footerText: string | undefined
): void {
  if (
    headerText &&
    headerText.length > INTERACTIVE_LIMITS.headerTextMaxLength
  ) {
    throw new Error(
      `Interactive headerText exceeds ${INTERACTIVE_LIMITS.headerTextMaxLength} chars.`
    );
  }
  if (footerText && footerText.length > INTERACTIVE_LIMITS.footerMaxLength) {
    throw new Error(
      `Interactive footerText exceeds ${INTERACTIVE_LIMITS.footerMaxLength} chars.`
    );
  }
}

// ============================================================
// Media
// ============================================================

export interface GetMediaUrlArgs {
  mediaId: string;
  accessToken: string;
}

/**
 * Resolve a media ID to Meta's (short-lived, authenticated) CDN URL
 * plus the MIME type. Step one of the media-proxy flow.
 *
 * `fileSize` is Meta's `file_size` (bytes) and is what lets the
 * inbound mirror (issue #466) reject a file the `chat-media` bucket
 * would refuse WITHOUT downloading it first — a 90 MB document costs
 * nothing to skip here and a full transfer to skip after the fact.
 * Null when Meta omits the field or sends something non-numeric.
 */
export async function getMediaUrl(
  args: GetMediaUrlArgs
): Promise<{ url: string; mimeType: string; fileSize: number | null }> {
  const { mediaId, accessToken } = args;
  if (!isMetaMediaId(mediaId)) throw new Error('Invalid Meta media id');
  const response = await fetch(`${META_API_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    await throwMetaError(response, `Media fetch failed: ${response.status}`);
  }
  const data = await response.json();
  if (!data.url) throw new Error('Media URL not found in Meta response');
  // Meta documents file_size as a number but has been observed sending
  // it as a numeric string; Number() handles both and NaN-guards junk.
  const size = Number(data.file_size);
  return {
    url: data.url,
    mimeType: data.mime_type || 'application/octet-stream',
    fileSize: Number.isFinite(size) && size >= 0 ? size : null,
  };
}

export interface DownloadMediaArgs {
  downloadUrl: string;
  accessToken: string;
  maxBytes?: number;
}

export const META_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const META_MEDIA_TIMEOUT_MS = 60_000;
const META_MEDIA_STREAM_TIMEOUT_MS = 10 * 60_000;
const META_MEDIA_MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class MediaTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Media exceeds ${maxBytes} bytes`);
    this.name = 'MediaTooLargeError';
  }
}

function declaredContentLength(response: Response): number | null {
  const header = response.headers.get('content-length');
  if (header === null || header.trim() === '') return null;
  const length = Number(header);
  return Number.isSafeInteger(length) && length >= 0 ? length : null;
}

async function readBodyCapped(
  response: Response,
  maxBytes: number
): Promise<Buffer> {
  const declared = declaredContentLength(response);
  if (declared !== null && declared > maxBytes) {
    await response.body?.cancel();
    throw new MediaTooLargeError(maxBytes);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new MediaTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

async function fetchMetaMedia(
  downloadUrl: string,
  accessToken: string,
  signal: AbortSignal
): Promise<Response> {
  let url = parseMetaMediaUrl(downloadUrl);
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: 'manual',
      signal,
    });
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || redirects >= META_MEDIA_MAX_REDIRECTS) {
        throw new Error('Media download redirect could not be followed');
      }
      url = parseMetaMediaUrl(location, url.toString());
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Media download failed: ${response.status}`);
    }
    return response;
  }
}

function mediaContentType(response: Response): string {
  return response.headers.get('content-type') || 'application/octet-stream';
}

/**
 * Fetch the binary bytes for a media URL obtained from getMediaUrl.
 * Step two of the media-proxy flow.
 */
export async function downloadMedia(
  args: DownloadMediaArgs
): Promise<{ buffer: Buffer; contentType: string }> {
  const { accessToken, maxBytes = META_MEDIA_MAX_BYTES } = args;
  const signal = AbortSignal.timeout(META_MEDIA_TIMEOUT_MS);
  const response = await fetchMetaMedia(args.downloadUrl, accessToken, signal);
  const buffer = await readBodyCapped(response, maxBytes);
  return { buffer, contentType: mediaContentType(response) };
}

export interface MediaStream {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  contentLength: number | null;
}

function capStreamBytes(
  maxBytes: number
): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        controller.error(new MediaTooLargeError(maxBytes));
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

export async function openMediaStream(
  args: DownloadMediaArgs
): Promise<MediaStream> {
  const { accessToken, maxBytes = META_MEDIA_MAX_BYTES } = args;
  const headersDeadline = new AbortController();
  const signal = AbortSignal.any([
    AbortSignal.timeout(META_MEDIA_STREAM_TIMEOUT_MS),
    headersDeadline.signal,
  ]);
  const headersTimer = setTimeout(
    () =>
      headersDeadline.abort(
        new DOMException('Media download timed out', 'TimeoutError')
      ),
    META_MEDIA_TIMEOUT_MS
  );

  let response: Response;
  try {
    response = await fetchMetaMedia(args.downloadUrl, accessToken, signal);
  } finally {
    clearTimeout(headersTimer);
  }

  const declared = declaredContentLength(response);
  if (declared !== null && declared > maxBytes) {
    await response.body?.cancel();
    throw new MediaTooLargeError(maxBytes);
  }

  const body =
    response.body ??
    new ReadableStream<Uint8Array>({
      start: (controller) => controller.close(),
    });

  return {
    stream: body.pipeThrough(capStreamBytes(maxBytes)),
    contentType: mediaContentType(response),
    contentLength: response.headers.has('content-encoding') ? null : declared,
  };
}
