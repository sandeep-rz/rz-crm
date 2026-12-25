import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getMediaUrl, openMediaStream } from '@/lib/whatsapp/meta-api';
import { resolveWhatsAppConnection } from '@/lib/whatsapp/connection-resolver';
import { mediaProxyHeaders } from '@/lib/media/proxy-response-headers';
import { isMetaMediaId } from '@/lib/whatsapp/meta-media-url';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const { mediaId } = await params;

    if (!mediaId || !isMetaMediaId(mediaId)) {
      return NextResponse.json(
        { error: 'Media ID is required' },
        { status: 400 }
      );
    }

    const supabase = await createClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const limit = checkRateLimit(
      `whatsapp-media:${user.id}`,
      RATE_LIMITS.whatsappMedia
    );
    if (!limit.success) return rateLimitResponse(limit);

    // Resolve the caller's active workspace before selecting the explicit
    // connection supplied by the conversation. Legacy requests without an
    // id intentionally fall back through the central resolver to primary.
    const { data: profile } = await supabase
      .from('profiles')
      .select('account_id')
      .eq('user_id', user.id)
      .maybeSingle();
    const accountId = profile?.account_id as string | undefined;
    if (!accountId) {
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 }
      );
    }

    const connectionId = new URL(request.url).searchParams.get(
      'whatsapp_config_id'
    );
    const config = await resolveWhatsAppConnection(supabase, {
      accountId,
      connectionId,
    });
    const accessToken = config.accessToken;

    // Get the download URL from Meta
    const mediaInfo = await getMediaUrl({ mediaId, accessToken });

    const { stream, contentType, contentLength } = await openMediaStream({
      downloadUrl: mediaInfo.url,
      accessToken,
    });

    const headers = new Headers(
      mediaProxyHeaders(mediaId, contentType || mediaInfo.mimeType)
    );
    if (contentLength !== null)
      headers.set('Content-Length', String(contentLength));

    return new Response(stream, { status: 200, headers });
  } catch (error) {
    console.error('Error in WhatsApp media GET:', error);
    return NextResponse.json(
      { error: 'Failed to fetch media' },
      { status: 500 }
    );
  }
}
