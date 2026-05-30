import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { sendTextMessage, sanitizePhoneForEvolution } from '@/lib/whatsapp/evolution-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'

interface BroadcastResult {
  phone: string
  status: 'sent' | 'failed'
  whatsapp_message_id?: string
  error?: string
}

interface RecipientInput {
  phone: string
  /** Body variable values for template substitution, one per {{N}}. */
  params?: string[]
}

/**
 * Substitute {{N}} template variables with provided params.
 * {{1}} → params[0], {{2}} → params[1], etc.
 */
function substituteTemplateParams(text: string, params: string[]): string {
  return text.replace(/\{\{(\d+)\}\}/g, (_, n) => {
    const idx = parseInt(n, 10) - 1
    return idx >= 0 && idx < params.length ? params[idx] : `{{${n}}}`
  })
}

/**
 * Two input shapes are accepted:
 *
 *   NEW (preferred — supports per-recipient variable substitution):
 *     {
 *       recipients: Array<{ phone: string; params?: string[] }>,
 *       template_name, template_language
 *     }
 *
 *   LEGACY:
 *     {
 *       phone_numbers: string[],
 *       template_params: string[],
 *       template_name, template_language
 *     }
 *
 * Templates are stored locally — messages are sent as plain text via
 * Evolution API with {{N}} variables substituted from per-recipient params.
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

    const limit = checkRateLimit(`broadcast:${user.id}`, RATE_LIMITS.broadcast)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    const body = await request.json()
    const {
      recipients: newRecipients,
      phone_numbers,
      template_name,
      template_language,
      template_params,
    } = body

    // Normalize to list of {phone, params}
    let recipients: RecipientInput[]
    if (Array.isArray(newRecipients) && newRecipients.length > 0) {
      recipients = newRecipients
    } else if (Array.isArray(phone_numbers) && phone_numbers.length > 0) {
      const shared: string[] = Array.isArray(template_params) ? template_params : []
      recipients = phone_numbers.map((phone: string) => ({ phone, params: shared }))
    } else {
      return NextResponse.json(
        {
          error:
            'Provide either `recipients` (preferred) or `phone_numbers` — must be a non-empty array',
        },
        { status: 400 }
      )
    }

    if (!template_name) {
      return NextResponse.json(
        { error: 'template_name is required' },
        { status: 400 }
      )
    }

    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('instance_name, api_url, access_token')
      .eq('user_id', user.id)
      .single()

    if (configError || !config) {
      return NextResponse.json(
        {
          error:
            'WhatsApp not configured. Please set up your WhatsApp integration first.',
        },
        { status: 400 }
      )
    }

    const apiKey = decrypt(config.access_token)
    const { api_url: apiUrl, instance_name: instanceName } = config

    // Load template body once for all recipients
    const { data: templateRow } = await supabase
      .from('message_templates')
      .select('body_text')
      .eq('user_id', user.id)
      .eq('name', template_name)
      .eq('language', template_language || 'en_US')
      .maybeSingle()

    if (!templateRow?.body_text) {
      return NextResponse.json(
        {
          error: `Template "${template_name}" not found locally. Create it in Settings > Templates first.`,
        },
        { status: 404 }
      )
    }

    const results: BroadcastResult[] = []
    let sentCount = 0
    let failedCount = 0

    for (const recipient of recipients) {
      const sanitized = sanitizePhoneForEvolution(recipient.phone)

      if (!sanitized || sanitized.length < 7) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: 'Invalid phone number format',
        })
        failedCount++
        continue
      }

      // Substitute template variables for this recipient
      const params: string[] = Array.isArray(recipient.params) ? recipient.params : []
      const messageText = substituteTemplateParams(templateRow.body_text, params)

      try {
        const result = await sendTextMessage({
          apiUrl,
          apiKey,
          instanceName,
          to: sanitized,
          text: messageText,
        })
        results.push({
          phone: recipient.phone,
          status: 'sent',
          whatsapp_message_id: result.messageId,
        })
        sentCount++
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error'
        console.error(`[broadcast] Failed to send to ${recipient.phone}:`, errorMessage)
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: errorMessage,
        })
        failedCount++
      }
    }

    return NextResponse.json({
      success: true,
      total: recipients.length,
      sent: sentCount,
      failed: failedCount,
      results,
    })
  } catch (error) {
    console.error('[broadcast] Unexpected error:', error)
    return NextResponse.json(
      { error: 'Failed to process broadcast' },
      { status: 500 }
    )
  }
}
