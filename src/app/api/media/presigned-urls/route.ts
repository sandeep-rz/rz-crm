import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  authorizeCrmMediaUpload,
  sanitizeClientSubfolder,
} from '@/lib/storage/crm-media-authorization';
import {
  isAllowedCrmMimeType,
  isCrmS3Configured,
  presignCrmPutObject,
  publicUrlForCrmObjectKey,
} from '@/lib/storage/crm-s3';
import {
  withCrmCdnObjectKey,
  type CrmMediaBucketType,
} from '@/lib/storage/crm-media-types';
import { buildMediaPath } from '@/lib/storage/upload-media';

export async function POST(request: Request) {
  try {
    if (!isCrmS3Configured()) {
      return NextResponse.json(
        { error: 'CRM S3 media is not configured on this server' },
        { status: 503 }
      );
    }

    const { accountId } = await requireRole('agent');

    const body = (await request.json()) as {
      bucketType?: CrmMediaBucketType;
      fileType?: string;
      fileName?: string;
      subfolder?: string;
    };

    const bucketType = body.bucketType;
    const fileType = body.fileType?.trim();
    if (!bucketType || !fileType) {
      return NextResponse.json(
        { error: 'bucketType and fileType are required' },
        { status: 400 }
      );
    }
    if (bucketType !== 'crm-chat' && bucketType !== 'crm-flow') {
      return NextResponse.json(
        { error: 'Invalid bucketType' },
        { status: 400 }
      );
    }
    if (!isAllowedCrmMimeType(bucketType, fileType)) {
      return NextResponse.json(
        { error: 'File type is not allowed for this bucket' },
        { status: 400 }
      );
    }

    const subfolder = sanitizeClientSubfolder(body.subfolder);
    const rawName =
      body.fileName?.trim() || `upload.${fileType.split('/')[1] || 'bin'}`;
    if (rawName.includes('/') || rawName.includes('\\')) {
      return NextResponse.json({ error: 'Invalid fileName' }, { status: 400 });
    }

    const key = withCrmCdnObjectKey(
      bucketType,
      buildMediaPath(accountId, rawName, Date.now(), subfolder)
    );
    const uploadAuth = authorizeCrmMediaUpload({ accountId, bucketType, key });
    if (!uploadAuth.ok) {
      return NextResponse.json(
        { error: uploadAuth.error },
        { status: uploadAuth.status }
      );
    }

    const signedUrl = await presignCrmPutObject({
      bucketType,
      key,
      contentType: fileType.split(';')[0].trim(),
    });
    const fileUrl = publicUrlForCrmObjectKey(key);

    return NextResponse.json({ signedUrl, fileUrl, path: key });
  } catch (err) {
    return toErrorResponse(err);
  }
}
