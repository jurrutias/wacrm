import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import {
  validateTemplatePayload,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators'

/**
 * POST /api/whatsapp/templates/submit
 *
 * With Evolution API, templates are stored locally only — no Meta approval
 * process. The template is saved to the local `message_templates` table
 * immediately with status='APPROVED' so it can be used in broadcasts.
 *
 * Variables use {{N}} syntax and are substituted at send time.
 */
export async function POST(request: Request) {
  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    let payload: TemplatePayload
    try {
      payload = (await request.json()) as TemplatePayload
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
    }

    try {
      validateTemplatePayload(payload)
    } catch (e) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : 'Validation failed.' },
        { status: 400 },
      )
    }

    // Save locally with APPROVED status — no Meta submission required
    const row = {
      user_id: user.id,
      name: payload.name,
      category: payload.category,
      language: payload.language,
      header_type: payload.header_type ?? null,
      header_content: payload.header_content ?? null,
      header_media_url: payload.header_media_url ?? null,
      header_handle: payload.header_handle ?? null,
      body_text: payload.body_text,
      footer_text: payload.footer_text ?? null,
      buttons: payload.buttons ?? null,
      sample_values: payload.sample_values ?? null,
      status: 'APPROVED',
      meta_template_id: null,
      submission_error: null,
      rejection_reason: null,
      last_submitted_at: new Date().toISOString(),
    }

    const { data: savedRow, error: upsertErr } = await supabase
      .from('message_templates')
      .upsert(row, { onConflict: 'user_id,name,language' })
      .select()
      .single()

    if (upsertErr) {
      return NextResponse.json(
        { error: `Failed to save template: ${upsertErr.message}` },
        { status: 500 },
      )
    }

    return NextResponse.json({
      success: true,
      template: savedRow,
    })
  } catch (error) {
    console.error('[templates/submit] Error:', error)
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : 'Failed to submit template.',
      },
      { status: 500 },
    )
  }
}
