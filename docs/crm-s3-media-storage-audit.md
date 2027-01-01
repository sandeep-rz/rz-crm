# RZ-CRM media storage audit — align with Rukiye Zara S3 + CloudFront

**Status:** audit only (no implementation in this document).  
**Goal:** Move chat and flow media off Supabase Storage before production scale, using the same operational model as **rz-pms** / **rz-stays** (S3 + CloudFront, low egress surprises).

---

## 1. How Rukiye Zara stores listing and property images

### 1.1 Architecture (not “Supabase Storage for blobs”)

- **Binary files:** AWS **S3** buckets (one physical bucket per _purpose_).
- **URLs saved in Postgres:** **CloudFront** base URL + object key (not raw S3 URLs in normal flows).
- **Credentials:** Server-only on **rz-api** (`APP_AWS_*`). Browsers never get long-lived AWS keys.
- **Upload path:** Presigned **PUT** (60s) from rz-api → client uploads **directly to S3** → app persists `fileUrl` in the database.

Frontends (**rz-pms**, **rz-stays**, mobile) are thin:

1. `POST /v1/files/presigned-urls` with `{ fileType, folderPath, bucketType, fileName? }`.
2. `PUT` file bytes to `signedUrl`.
3. Store returned `fileUrl` (`${APP_CLOUDFRONT_URL}/${key}`) on `space_images`, property logos, etc.

References:

- `apps/rz-api/src/app/v1/files/presigned-urls/route.ts`
- `apps/rz-api/src/app/utils/awsS3.ts` (`uploadImageToS3`, `deleteImageFromS3`, `getCloudfrontBaseUrl`)
- `apps/rz-api/src/app/v1/files/route.ts` (authorized delete)
- `apps/rz-api/src/app/utils/presignedUploadAuthorization.ts` (tenant/permission checks per `bucketType` + `folderPath`)
- `apps/rz-pms/src/utils/s3Util.ts` — calls API via `clientApiClient`
- `apps/rz-stays/src/utils/s3Util.ts` — same flow via cookie-forwarding fetch to API

### 1.2 Logical `bucketType` → env bucket names

Shared type: `packages/rz-shared/types/s3Types.ts`.

| `bucketType`            | Env var (rz-api `BUCKET_MAP`)             | Typical use                                                                                   |
| ----------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| `listings`              | `APP_AWS_S3_BUCKET_LISTINGS`              | Listing space photos                                                                          |
| `space-images`          | `APP_AWS_S3_BUCKET_SPACE_IMAGES`          | System/catalog space images                                                                   |
| `property-details`      | `APP_AWS_S3_BUCKET_PROPERTY_DETAILS`      | Property logos, arrival-guide assets                                                          |
| `user-documents`        | `APP_AWS_S3_BUCKET_USER_DOCUMENTS`        | Profile / ID uploads                                                                          |
| `booking-engine-design` | `APP_AWS_S3_BUCKET_BOOKING_ENGINE_DESIGN` | Host booking-engine branding                                                                  |
| `app-modules`           | `APP_AWS_S3_BUCKET_APP_MODULES`           | App store module assets                                                                       |
| `host-resources`        | `APP_AWS_S3_BUCKET_HOST_RESOURCES`        | Host resource PDFs/images (optional separate CloudFront: `APP_CLOUDFRONT_HOST_RESOURCES_URL`) |

**Note:** “rz-pms” and “rz-stays” are **apps**, not bucket IDs. Physical buckets are configured per env (example hostname in rz-pms `next.config.js`: `rz-stays-listing-images.s3.ap-south-1.amazonaws.com` with delivery via `d1nhsxm95ezlou.cloudfront.net` / `d1xdybdew94mcm.cloudfront.net`).

### 1.3 Object key conventions (listings)

Listing images (primary example you asked about):

- **Bucket:** `listings` → `APP_AWS_S3_BUCKET_LISTINGS`
- **Key:** `{listingUuid}/{spaceSlugOrName}/{fileName}`
- Set in `SpaceContent.tsx` → `FileUploadModal` → `folderPath: \`${listingId}/${currentSpaceName}\``
- **Auth:** `authorizeListingUpload` — first path segment must be listing UUID; user must have `MANAGE_PROPERTIES_LISTINGS` on that host/property.
- **Processing:** Often converted to **WebP** before upload (`toWebp`).
- **DB:** `image_url` column stores the **CloudFront** URL; ordering via `listing_order` / `order`.

Bulk delete when a listing is removed: admin `DELETE /v1/admin/files/listing-prefix?listingId=` deletes all keys under `{listingId}/` in the listings bucket.

### 1.4 Shared env vars (rz-api pattern)

Required for presign / server upload / delete:

```bash
APP_AWS_REGION=
APP_AWS_ACCESS_KEY_ID=
APP_AWS_SECRET_ACCESS_KEY=
APP_CLOUDFRONT_URL=          # primary CDN base, no trailing slash
APP_CLOUDFRONT_HOST_RESOURCES_URL=   # optional, host-resources only
# Plus one APP_AWS_S3_BUCKET_* per bucketType in use
```

Egress billing goes to **AWS (S3 + CloudFront)**, not Supabase Storage.

---

## 2. How RZ-CRM stores media today (Supabase Storage)

CRM is a **standalone** Next app: uploads go **directly** to Supabase Storage with the **user’s session** (or **service role** on webhooks). There is **no** rz-api in the path.

### 2.1 Buckets (Supabase `storage.buckets`)

| Supabase bucket | Purpose                                                                | Public?                                                 | Max size        |
| --------------- | ---------------------------------------------------------------------- | ------------------------------------------------------- | --------------- |
| `chat-media`    | Inbox outbound, template header samples, **mirrored inbound** WhatsApp | **Yes** (migration 109 — Meta must fetch outbound URLs) | 16 MB / object  |
| `flow-media`    | Flow builder `send_media` node                                         | Public                                                  | 16 MB           |
| `avatars`       | Profile photos                                                         | Public                                                  | (migration 008) |

Path convention (migrations 020/023):

```text
{bucket}/account-{account_uuid}/{timestamp}-{basename}.{ext}
{bucket}/account-{account_uuid}/inbound/{metaMediaId}-....{ext}   # mirrored inbound
```

Helper: `src/lib/storage/upload-media.ts` (`buildMediaPath`, `uploadAccountMedia`, `deleteAccountMedia`).

### 2.2 Write paths (code map)

| Flow                                            | Mechanism                                                                                     | File(s)                                                                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Agent sends image/video/doc/voice in inbox      | Browser `uploadAccountMedia('chat-media', file)` → public URL in `messages.media_url`         | `message-composer.tsx`, `message-thread.tsx`                                                                            |
| Inbound WhatsApp media (mirror on)              | Webhook: Meta download → `mirrorInboundMedia` → Supabase upload → **7-day signed URL** stored | `webhook-processor.ts`, `mirror-inbound-media.ts`                                                                       |
| Inbound fallback                                | Proxy only: `/api/whatsapp/media/{id}` (no Supabase object; Vercel + Meta egress)             | `media/[mediaId]/route.ts`                                                                                              |
| Template media header sample                    | `uploadAccountMedia('chat-media', file)`                                                      | `template-manager.tsx`                                                                                                  |
| Server fetches header for Meta Resumable Upload | `fetch(header_media_url)` — must be **publicly reachable**                                    | `template-header-handle.ts`                                                                                             |
| Flow send_media                                 | `uploadAccountMedia('flow-media', file)`                                                      | `node-config-form.tsx`                                                                                                  |
| Profile avatar                                  | Direct `supabase.storage.from('avatars')`                                                     | `profile-form.tsx`                                                                                                      |
| Conversation delete GC                          | Parse Supabase public URL → `storage.remove`                                                  | `delete-conversation.ts` (`ownedChatMediaPath` hard-coded to Supabase origin + `/storage/v1/object/public/chat-media/`) |

### 2.3 Read paths (egress drivers)

| Consumer           | Behavior                                               |
| ------------------ | ------------------------------------------------------ |
| Inbox images       | Public or signed Supabase URL; `use-media-blob-url.ts` |
| Video/audio        | Stream from `media_url` directly                       |
| Meta outbound send | **GET** public `chat-media` URL once per send          |
| Template submit    | Server **GET** `header_media_url`                      |

All of the above bill **Supabase Storage egress** (and storage GB) when URLs point at `*.supabase.co/storage/...`.

### 2.4 Known CRM quirks to fix in S3 migration

1. **Mirrored inbound** stores **7-day signed** Supabase URLs, not durable public CloudFront URLs — attachments can break in the UI while bytes still exist in the bucket.
2. **`ownedChatMediaPath`** only recognizes Supabase public URLs — conversation cleanup will not delete S3 objects until extended.
3. **`isProxiedMediaUrl` / `blob-cache`** distinguish `/api/whatsapp/media/*` vs public bucket URLs — S3/CloudFront URLs should behave like today’s public `chat-media` URLs.
4. **Migration 109** made `chat-media` public **for Meta**; any private-bucket design must still expose **HTTPS GET without cookies** for outbound sends (CloudFront public behavior or dedicated path).

---

## 3. What to mirror from Rukiye Zara (pattern checklist)

| RZ pattern                            | CRM equivalent                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| S3 bucket per domain                  | Recommend **at least one** CRM bucket (e.g. chat); optional second for flow media                                           |
| `bucketType` → env var map            | e.g. `crm-chat`, `crm-flow` or `APP_AWS_S3_BUCKET_CRM_CHAT`                                                                 |
| CloudFront URL in DB                  | Store `https://{cdn}/{key}` in `messages.media_url`, flow node config, templates                                            |
| Presigned PUT for browser uploads     | New CRM route: `POST /api/files/presigned-urls` (or `/api/media/presign`) — **authorize by `account_id`**, not listing UUID |
| Server-side `PutObject` for webhooks  | Replace `mirrorInboundMedia` Supabase upload with `uploadImageToS3`-style helper                                            |
| Authorized delete by URL + bucketType | Extend delete GC + composer cancel to parse CloudFront base + key                                                           |
| No AWS keys in browser                | Only presigned PUT / CRM session                                                                                            |
| `folderPath` tenancy                  | Keep **`account-{uuid}`** as first key segment (matches existing RLS mental model)                                          |
| Optional WebP                         | **Not required** for WhatsApp (Meta wants specific MIME types); do not copy listing WebP pipeline blindly                   |

**Intentional difference:** CRM does **not** need to route through **rz-api** unless you want one global files API. Same **library pattern** inside CRM (AWS SDK v3, shared env names) is enough.

---

## 4. Recommended AWS layout for RZ-CRM (for you to create)

Suggested **logical** names (you choose actual bucket names in AWS console):

| Purpose                                       | Suggested bucket name            | `bucketType` (CRM-internal) | Key prefix                                                      |
| --------------------------------------------- | -------------------------------- | --------------------------- | --------------------------------------------------------------- |
| WhatsApp inbox + templates + mirrored inbound | e.g. `rz-crm-chat-media`         | `crm-chat`                  | `account-{accountId}/...` and `account-{accountId}/inbound/...` |
| Flow builder media                            | e.g. `rz-crm-flow-media`         | `crm-flow`                  | `account-{accountId}/...`                                       |
| Avatars (phase 2)                             | same as chat or `rz-crm-avatars` | `crm-avatars`               | `user-{userId}/...` or keep Supabase initially                  |

**CloudFront:** One distribution (or reuse existing) with origin = chat bucket; `APP_CLOUDFRONT_URL` (and optionally `APP_CLOUDFRONT_CRM_URL` if you split distributions).

**Meta:** Origin objects for outbound sends must be **world-readable via HTTPS** (same as today’s public Supabase bucket). Inbound can use the **same public CDN URLs** for durability (preferred over 7-day signed URLs).

### 4.1 Proposed CRM env vars (mirror rz-api naming)

```bash
# Server-only — same as rz-api
APP_AWS_REGION=ap-south-1
APP_AWS_ACCESS_KEY_ID=
APP_AWS_SECRET_ACCESS_KEY=
APP_CLOUDFRONT_URL=https://your-cdn.cloudfront.net

# CRM-specific buckets (you create in AWS)
APP_AWS_S3_BUCKET_CRM_CHAT=
APP_AWS_S3_BUCKET_CRM_FLOW=

# Optional: expose CDN host to Next image config / CSP
NEXT_PUBLIC_CRM_MEDIA_CDN_URL=https://your-cdn.cloudfront.net
```

Using the **same** `APP_AWS_*` and `APP_CLOUDFRONT_URL` as rz-api is fine if IAM policy allows PutObject/GetObject/DeleteObject on the new CRM buckets.

---

## 5. Implementation scope (next phase — not done in this audit)

### 5.1 New shared module (suggested)

- `src/lib/storage/s3-client.ts` — lazy `S3Client`, bucket map, `getCloudfrontBaseUrl`, `putObject`, `deleteByPublicUrl`, `presignPut`
- `src/lib/storage/media-storage.ts` — facade: `uploadChatMedia`, `mirrorInboundToChat`, `deleteChatMedia` (switch Supabase vs S3 via env flag during cutover)

### 5.2 API routes

- `POST /api/media/presigned-urls` — session auth, account membership, MIME/size limits (reuse `MEDIA_MAX_BYTES*` from `upload-media.ts`), return `{ signedUrl, fileUrl, path }`

### 5.3 Replace call sites

1. `upload-media.ts` — delegate to S3 presign path when configured
2. `mirror-inbound-media.ts` — server `PutObject`, return **CloudFront** URL (not signed Supabase)
3. `delete-conversation.ts` — `ownedChatMediaPath` for CloudFront + legacy Supabase during migration
4. `message-composer.tsx` / `template-manager.tsx` / `node-config-form.tsx` — unchanged UX if facade keeps same function signatures
5. `profile-form.tsx` — optional later

### 5.4 Ops / cutover

- **New writes** → S3 only after deploy
- **Old messages** with Supabase URLs keep working until backfill or lazy migration
- **Supabase buckets** can remain for rollback; disable new uploads via feature flag
- **Lifecycle rules** on S3 (e.g. transition `inbound/` to IA after N months) — optional cost control
- **IAM:** least privilege per bucket; separate prefix if sharing one bucket with PMS

### 5.5 Tests to update

- `mirror-inbound-media.test.ts`, `webhook/route.test.ts`, `delete-conversation.test.ts`, `blob-cache.test.ts`, `filename.test.ts` (URL shapes), storage RLS pg tests (may remain for Supabase fallback only)

---

## 6. Decision: before production vs later

|                    | Supabase-only (today)         | S3 before prod (recommended for you)                                    |
| ------------------ | ----------------------------- | ----------------------------------------------------------------------- |
| Cost surprise risk | High (egress on inbox + Meta) | Low (matches PMS experience)                                            |
| Engineering        | Done                          | One focused storage vertical (~facade + presign + mirror + URL parsing) |
| Meta compatibility | Public bucket already         | CloudFront public GET                                                   |
| rz-api coupling    | None                          | None required                                                           |

**Recommendation:** Implement **S3 + CloudFront for `chat-media` and `flow-media` before production**, using the Rukiye Zara presign + CDN URL pattern. Keep **avatars** on Supabase initially unless you want zero Storage egress.

---

## 7. What you need to prepare (operator)

1. Create S3 bucket(s) (e.g. `rz-crm-chat-media`, `rz-crm-flow-media`) in **ap-south-1** (or your standard region).
2. CloudFront distribution(s) with public read for Meta-required objects (or OAI with bucket policy allowing CloudFront only — still publicly fetchable via CDN URL).
3. IAM user/role keys scoped to those buckets (PutObject, GetObject, DeleteObject, ListBucket for prefix delete).
4. Add env vars to CRM deployment (Vercel/host) — **restart** after change (no hot reload).
5. CORS on bucket: allow `PUT` from CRM origin for presigned uploads.
6. Optional: document bucket names in internal runbook; **do not** commit secrets.

When buckets and env vars are ready, implementation can follow section 5 with minimal product behavior change.
