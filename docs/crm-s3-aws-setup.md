# RZ-CRM S3 media — buckets, IAM, CloudFront, CORS

Use this after deploying the CRM code that calls `/api/media/presigned-urls` and `/api/media`.  
Pattern matches **Rukiye Zara rz-api** (presigned PUT + CloudFront public URLs).

---

## 1. S3 buckets to create

Create both buckets in the **same region** as `APP_AWS_REGION` (recommended: `ap-south-1`, same as rz-pms).

| Bucket name (example) | Env var                      | Purpose                                                   |
| --------------------- | ---------------------------- | --------------------------------------------------------- |
| `rz-crm-chat-media`   | `APP_AWS_S3_BUCKET_CRM_CHAT` | Inbox outbound, mirrored inbound, template header samples |
| `rz-crm-flow-media`   | `APP_AWS_S3_BUCKET_CRM_FLOW` | Flow builder `send_media` uploads                         |

**Block public access:** keep “Block all public access” **ON** on the bucket. Objects are served via **CloudFront**, not S3 website/public ACL.

**Object ownership:** Bucket owner enforced (default).

**Versioning:** optional (off is fine for cost).

**Default encryption:** SSE-S3 or SSE-KMS (your standard).

### Lifecycle (optional, cost control)

Example rule on `rz-crm-chat-media`:

- Prefix `account-*/inbound/` → transition to S3 Infrequent Access after 90 days (or expire after N months if policy allows).

---

## 2. CloudFront

Create **one distribution** (or two if you prefer isolation) with:

- **Origin:** S3 bucket `rz-crm-chat-media` (repeat or add second origin for flow bucket).
- **Origin access:** Origin Access Control (OAC) — bucket policy allows `s3:GetObject` for the distribution only.
- **Viewer protocol policy:** Redirect HTTP to HTTPS.
- **Allowed HTTP methods:** GET, HEAD, OPTIONS (and use S3 presigned PUT for uploads — not through CloudFront).
- **Cache policy:** CachingOptimized or custom with long TTL for immutable keys (CRM uses timestamp or Meta media id in keys).

**One distribution, two origins** (this is the live CRM setup):

| Behavior precedence | Path pattern  | Origin              |
| ------------------- | ------------- | ------------------- |
| 0                   | `/flow/*`     | `rz-crm-flow-media` |
| 1                   | `Default (*)` | `rz-crm-chat-media` |

CRM writes:

- Chat: `https://<cdn>/account-<accountId>/…` → chat bucket
- Flow: `https://<cdn>/flow/account-<accountId>/…` → flow bucket (S3 key includes the `flow/` prefix)

Leave both origin paths empty. CloudFront forwards the full URL path to S3, so flow objects must be stored as `flow/account-…` in the flow bucket.

Point `APP_CLOUDFRONT_CRM_URL` and `NEXT_PUBLIC_CRM_MEDIA_CDN_URL` at `https://<distribution-domain>` (no trailing slash).

---

## 3. IAM policy (CRM app user)

Attach to the IAM user/role whose keys go in `APP_AWS_ACCESS_KEY_ID` / `APP_AWS_SECRET_ACCESS_KEY`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CrmChatMediaObjects",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::rz-crm-chat-media/*"
    },
    {
      "Sid": "CrmFlowMediaObjects",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::rz-crm-flow-media/*"
    }
  ]
}
```

Replace bucket names if you chose different ones.

---

## 4. S3 bucket policy (per bucket, for CloudFront OAC)

After creating the CloudFront distribution with OAC, AWS gives you a policy snippet. It should look like:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowCloudFrontServicePrincipal",
      "Effect": "Allow",
      "Principal": {
        "Service": "cloudfront.amazonaws.com"
      },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::rz-crm-chat-media/*",
      "Condition": {
        "StringEquals": {
          "AWS:SourceArn": "arn:aws:cloudfront::YOUR_ACCOUNT_ID:distribution/YOUR_DISTRIBUTION_ID"
        }
      }
    }
  ]
}
```

Repeat for `rz-crm-flow-media` (same or second distribution ARN).

Meta WhatsApp must **GET outbound media URLs without cookies** — CloudFront public GET satisfies that (same as public Supabase bucket today).

---

## 5. CORS policy (both buckets)

Browsers upload via **presigned S3 PUT** (not through your Next.js origin). Apply this CORS configuration on **each** bucket (`rz-crm-chat-media`, `rz-crm-flow-media`):

```json
[
  {
    "AllowedHeaders": ["*"],
    "AllowedMethods": ["PUT", "HEAD"],
    "AllowedOrigins": [
      "https://crm.rukiyezara.com",
      "https://dev-crm.rukiyezara.com",
      "http://localhost:3000"
    ],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }
]
```

**Adjust `AllowedOrigins`:**

- Production CRM hostname(s) only in prod buckets.
- Include localhost only on dev/staging buckets (or a shared bucket used in dev).

**Do not** add `GET` for anonymous browser CORS unless you deliberately serve uploads from the app origin; inbox **reads** media via CloudFront `<img src="...">` (simple request, no CORS preflight on CDN).

---

## 6. CRM environment variables

Server (Vercel / host):

```bash
APP_AWS_REGION=ap-south-1
APP_AWS_ACCESS_KEY_ID=
APP_AWS_SECRET_ACCESS_KEY=
APP_AWS_S3_BUCKET_CRM_CHAT=rz-crm-chat-media
APP_AWS_S3_BUCKET_CRM_FLOW=rz-crm-flow-media
APP_CLOUDFRONT_CRM_URL=https://YOUR_CHAT_DISTRIBUTION.cloudfront.net
# Optional fallback if you reuse rz-api CDN:
# APP_CLOUDFRONT_URL=https://d1nhsxm95ezlou.cloudfront.net
```

Client (required to enable S3 upload path in the browser):

```bash
NEXT_PUBLIC_CRM_MEDIA_CDN_URL=https://YOUR_CHAT_DISTRIBUTION.cloudfront.net
```

Must match the URL stored in `messages.media_url` (no trailing slash). Restart the dev server after changing env.

When `NEXT_PUBLIC_CRM_MEDIA_CDN_URL` is **unset**, CRM keeps using **Supabase Storage** (`chat-media` / `flow-media`) for local dev without AWS.

---

## 7. Verify

1. `GET /api/media` (signed-in agent) → `{ "s3Enabled": true, "cdnBase": "https://..." }`.
2. Stage a photo in inbox → network: `POST /api/media/presigned-urls`, then `PUT` to `*.amazonaws.com`, message sends with CloudFront URL.
3. Meta sends inbound image with mirror on → webhook logs; object under `account-{uuid}/inbound/` in S3; durable CloudFront URL in DB.
4. Delete staged draft → `DELETE /api/media` removes object.

---

## 8. Related code

- Presign create: `POST src/app/api/media/presigned-urls/route.ts`
- Delete: `DELETE src/app/api/media/route.ts`
- Status: `GET src/app/api/media/route.ts`
- Client upload: `src/lib/storage/upload-media.ts`
- Webhook mirror: `src/lib/whatsapp/mirror-inbound-media.ts`
- Audit background: `docs/crm-s3-media-storage-audit.md`
