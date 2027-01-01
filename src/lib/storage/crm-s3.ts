import 'server-only';

import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import {
  allowedMimeTypesForBucket,
  type CrmMediaBucketType,
} from './crm-media-types';
import { normalizeCdnBase } from './crm-media-cdn';

const BUCKET_ENV: Record<CrmMediaBucketType, string | undefined> = {
  'crm-chat': process.env.APP_AWS_S3_BUCKET_CRM_CHAT,
  'crm-flow': process.env.APP_AWS_S3_BUCKET_CRM_FLOW,
};

let s3Client: S3Client | null = null;

export function isCrmS3Configured(): boolean {
  return Boolean(
    process.env.APP_AWS_REGION &&
    process.env.APP_AWS_ACCESS_KEY_ID &&
    process.env.APP_AWS_SECRET_ACCESS_KEY &&
    BUCKET_ENV['crm-chat'] &&
    BUCKET_ENV['crm-flow'] &&
    getCrmCloudfrontBaseUrl()
  );
}

export function getCrmCloudfrontBaseUrl(): string | null {
  return (
    normalizeCdnBase(process.env.APP_CLOUDFRONT_CRM_URL) ??
    normalizeCdnBase(process.env.APP_CLOUDFRONT_URL) ??
    normalizeCdnBase(process.env.NEXT_PUBLIC_CRM_MEDIA_CDN_URL)
  );
}

function getS3Client(): S3Client {
  if (s3Client) return s3Client;
  const region = process.env.APP_AWS_REGION;
  const accessKeyId = process.env.APP_AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.APP_AWS_SECRET_ACCESS_KEY;
  if (!region || !accessKeyId || !secretAccessKey) {
    throw new Error('Missing AWS credentials for CRM S3');
  }
  s3Client = new S3Client({
    region,
    credentials: { accessKeyId, secretAccessKey },
  });
  return s3Client;
}

export function resolveCrmS3BucketName(
  bucketType: CrmMediaBucketType
): string | null {
  const name = BUCKET_ENV[bucketType];
  return name?.trim() || null;
}

export function publicUrlForCrmObjectKey(key: string): string {
  const base = getCrmCloudfrontBaseUrl();
  if (!base) throw new Error('CRM CloudFront URL is not configured');
  return `${base}/${key.replace(/^\//, '')}`;
}

export function parseCrmObjectKeyFromUrl(
  imageUrl: string
): { key: string } | null {
  const bases = [
    getCrmCloudfrontBaseUrl(),
    normalizeCdnBase(process.env.NEXT_PUBLIC_CRM_MEDIA_CDN_URL),
  ].filter(Boolean) as string[];

  for (const base of bases) {
    if (imageUrl.startsWith(`${base}/`)) {
      const key = imageUrl.slice(base.length + 1);
      if (!key || key.includes('..')) return null;
      return { key };
    }
  }

  try {
    const parsed = new URL(imageUrl);
    const key = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    if (!key || key.includes('..')) return null;
    return { key };
  } catch {
    return null;
  }
}

export function isAllowedCrmMimeType(
  bucketType: CrmMediaBucketType,
  fileType: string
): boolean {
  const type = fileType.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (!type) return false;
  return (allowedMimeTypesForBucket(bucketType) as readonly string[]).includes(
    type
  );
}

export async function presignCrmPutObject(args: {
  bucketType: CrmMediaBucketType;
  key: string;
  contentType: string;
  expiresInSeconds?: number;
}): Promise<string> {
  const bucket = resolveCrmS3BucketName(args.bucketType);
  if (!bucket)
    throw new Error(`S3 bucket not configured for ${args.bucketType}`);

  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: args.key,
    ContentType: args.contentType,
  });
  return getSignedUrl(getS3Client(), command, {
    expiresIn: args.expiresInSeconds ?? 60,
  });
}

export async function putCrmObject(args: {
  bucketType: CrmMediaBucketType;
  key: string;
  body: Uint8Array | Buffer;
  contentType: string;
  cacheControl?: string;
}): Promise<void> {
  const bucket = resolveCrmS3BucketName(args.bucketType);
  if (!bucket)
    throw new Error(`S3 bucket not configured for ${args.bucketType}`);

  await getS3Client().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: args.key,
      Body: args.body,
      ContentType: args.contentType,
      CacheControl: args.cacheControl ?? 'public, max-age=3600',
    })
  );
}

export async function deleteCrmObjectByKey(args: {
  bucketType: CrmMediaBucketType;
  key: string;
}): Promise<void> {
  const bucket = resolveCrmS3BucketName(args.bucketType);
  if (!bucket)
    throw new Error(`S3 bucket not configured for ${args.bucketType}`);

  await getS3Client().send(
    new DeleteObjectCommand({
      Bucket: bucket,
      Key: args.key,
    })
  );
}
