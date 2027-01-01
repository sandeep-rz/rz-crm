import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { authorizeCrmMediaDelete } from '@/lib/storage/crm-media-authorization';
import {
  deleteCrmObjectByKey,
  getCrmCloudfrontBaseUrl,
  isCrmS3Configured,
  parseCrmObjectKeyFromUrl,
} from '@/lib/storage/crm-s3';
import type { CrmMediaBucketType } from '@/lib/storage/crm-media-types';

/** Whether S3-backed media is active and which CDN base URLs messages use. */
export async function GET() {
  try {
    await requireRole('agent');
    return NextResponse.json({
      s3Enabled: isCrmS3Configured(),
      cdnBase: getCrmCloudfrontBaseUrl(),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    if (!isCrmS3Configured()) {
      return NextResponse.json(
        { error: 'CRM S3 media is not configured on this server' },
        { status: 503 }
      );
    }

    const ctx = await requireRole('agent');
    const body = (await request.json()) as {
      imageUrl?: string;
      bucketType?: CrmMediaBucketType;
    };

    const imageUrl = body.imageUrl?.trim();
    const bucketType = body.bucketType;
    if (!imageUrl || !bucketType) {
      return NextResponse.json(
        { error: 'imageUrl and bucketType are required' },
        { status: 400 }
      );
    }
    if (bucketType !== 'crm-chat' && bucketType !== 'crm-flow') {
      return NextResponse.json(
        { error: 'Invalid bucketType' },
        { status: 400 }
      );
    }

    const deleteAuth = authorizeCrmMediaDelete({
      ctx,
      bucketType,
      imageUrl,
    });
    if (!deleteAuth.ok) {
      return NextResponse.json(
        { error: deleteAuth.error },
        { status: deleteAuth.status }
      );
    }

    const parsed = parseCrmObjectKeyFromUrl(imageUrl);
    if (!parsed) {
      return NextResponse.json({ error: 'Invalid media URL' }, { status: 400 });
    }

    await deleteCrmObjectByKey({ bucketType, key: parsed.key });

    return NextResponse.json({ message: 'Media deleted successfully' });
  } catch (err) {
    return toErrorResponse(err);
  }
}
