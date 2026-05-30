import { NextResponse } from 'next/server'

/**
 * POST /api/whatsapp/templates/sync
 *
 * Template sync from Meta is not supported with Evolution API.
 * Templates are managed locally — create them via the submit endpoint
 * or directly in the Templates UI.
 */
export async function POST() {
  return NextResponse.json(
    {
      error:
        'Template sync from Meta is not supported with Evolution API. ' +
        'Templates are stored locally and can be created via Settings > Templates.',
    },
    { status: 501 },
  )
}
