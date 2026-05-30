import { NextResponse } from 'next/server'

/**
 * GET /api/whatsapp/media/[mediaId]
 *
 * This proxy route is no longer used for Evolution API messages. Media is
 * fetched from Evolution API and uploaded to Supabase Storage immediately
 * when the webhook arrives. The `media_url` stored on messages is the
 * Supabase Storage public URL, not a proxy URL.
 *
 * This route is kept to avoid 404 errors for any legacy/cached URLs,
 * but returns 404 for all requests since the media should be accessed
 * directly from Supabase Storage.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  const { mediaId } = await params
  console.warn('[whatsapp/media] Proxy route accessed for mediaId:', mediaId,
    '— media should be stored in Supabase Storage and accessed directly.')
  return NextResponse.json(
    { error: 'Media proxy not available. Media is stored directly in Supabase Storage.' },
    { status: 404 }
  )
}
