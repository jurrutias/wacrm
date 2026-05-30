import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import {
  sendTextMessage,
  sanitizePhoneForEvolution,
  phoneToRemoteJid,
} from '@/lib/whatsapp/evolution-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import type { EvoMessageKey } from '@/lib/whatsapp/evolution-api'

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

export async function POST(request: Request) {
  try {
    const supabase = await createClient()

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      )
    }

    // Per-user rate limit
    const limit = checkRateLimit(`send:${user.id}`, RATE_LIMITS.send)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    const body = await request.json()
    const {
      conversation_id,
      message_type,
      content_text,
      media_url,
      template_name,
      template_language,
      template_params,
      reply_to_message_id,
    } = body

    if (!conversation_id || !message_type) {
      return NextResponse.json(
        { error: 'conversation_id and message_type are required' },
        { status: 400 }
      )
    }

    if (message_type === 'text' && !content_text) {
      return NextResponse.json(
        { error: 'content_text is required for text messages' },
        { status: 400 }
      )
    }

    if (message_type === 'template' && !template_name) {
      return NextResponse.json(
        { error: 'template_name is required for template messages' },
        { status: 400 }
      )
    }

    // Fetch conversation and contact
    const { data: conversation, error: convError } = await supabase
      .from('conversations')
      .select('*, contact:contacts(*)')
      .eq('id', conversation_id)
      .eq('user_id', user.id)
      .single()

    if (convError || !conversation) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 }
      )
    }

    const contact = conversation.contact
    if (!contact?.phone) {
      return NextResponse.json(
        { error: 'Contact phone number not found' },
        { status: 400 }
      )
    }

    // Sanitize phone for Evolution (digits only, no +)
    const sanitizedPhone = sanitizePhoneForEvolution(contact.phone)
    if (!sanitizedPhone || sanitizedPhone.length < 7) {
      return NextResponse.json(
        { error: 'Invalid phone number format' },
        { status: 400 }
      )
    }

    // Fetch WhatsApp config
    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('instance_name, api_url, access_token, id')
      .eq('user_id', user.id)
      .single()

    if (configError || !config) {
      return NextResponse.json(
        { error: 'WhatsApp not configured. Please set up your WhatsApp integration first.' },
        { status: 400 }
      )
    }

    const apiKey = decrypt(config.access_token)
    const { api_url: apiUrl, instance_name: instanceName } = config

    // Resolve reply target for quote context
    let quotedKey: EvoMessageKey | undefined
    if (reply_to_message_id) {
      const { data: parent, error: parentError } = await supabase
        .from('messages')
        .select('message_id, conversation_id, sender_type')
        .eq('id', reply_to_message_id)
        .eq('conversation_id', conversation_id)
        .maybeSingle()

      if (parentError || !parent) {
        return NextResponse.json(
          { error: 'reply_to_message_id not found in this conversation' },
          { status: 400 }
        )
      }
      if (parent.message_id) {
        quotedKey = {
          remoteJid: phoneToRemoteJid(sanitizedPhone),
          fromMe: parent.sender_type === 'agent',
          id: parent.message_id,
        }
      } else {
        console.warn('[whatsapp/send] reply target has no Evolution message_id; sending without quote')
      }
    }

    // Resolve message text
    let messageText: string
    if (message_type === 'template') {
      // Load the template body and substitute variables
      const { data: templateRow } = await supabase
        .from('message_templates')
        .select('body_text')
        .eq('user_id', user.id)
        .eq('name', template_name)
        .eq('language', template_language || 'en_US')
        .maybeSingle()

      if (!templateRow?.body_text) {
        return NextResponse.json(
          { error: `Template "${template_name}" not found locally. Create it in Settings > Templates.` },
          { status: 404 }
        )
      }
      const params: string[] = Array.isArray(template_params) ? template_params : []
      messageText = substituteTemplateParams(templateRow.body_text, params)
    } else {
      messageText = content_text
    }

    // Send via Evolution API
    let waMessageId = ''
    try {
      const result = await sendTextMessage({
        apiUrl,
        apiKey,
        instanceName,
        to: sanitizedPhone,
        text: messageText,
        quotedKey,
      })
      waMessageId = result.messageId
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown Evolution API error'
      console.error('[whatsapp/send] Evolution API send failed:', message)
      return NextResponse.json(
        { error: `Evolution API error: ${message}` },
        { status: 502 }
      )
    }

    // Insert message into DB
    const { data: messageRecord, error: msgError } = await supabase
      .from('messages')
      .insert({
        conversation_id,
        sender_type: 'agent',
        content_type: message_type,
        content_text: messageText || null,
        media_url: media_url || null,
        template_name: template_name || null,
        message_id: waMessageId,
        status: 'sent',
        reply_to_message_id: reply_to_message_id || null,
      })
      .select()
      .single()

    if (msgError) {
      console.error('[whatsapp/send] Error inserting sent message:', msgError)
      return NextResponse.json(
        { error: `Message sent to Evolution API but failed to save to DB: ${msgError.message}` },
        { status: 500 }
      )
    }

    // Update conversation
    await supabase
      .from('conversations')
      .update({
        last_message_text: messageText || `[${message_type}]`,
        last_message_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', conversation_id)

    // Pause any active Flow run for this contact
    try {
      const { error: pauseErr } = await supabaseAdmin()
        .from('flow_runs')
        .update({
          status: 'paused_by_agent',
          ended_at: new Date().toISOString(),
          end_reason: 'agent_replied',
        })
        .eq('user_id', user.id)
        .eq('contact_id', contact.id)
        .eq('status', 'active')
      if (pauseErr) {
        console.error('[flows] pause-on-agent-send failed:', pauseErr.message)
      }
    } catch (err) {
      console.error(
        '[flows] pause-on-agent-send threw:',
        err instanceof Error ? err.message : err,
      )
    }

    return NextResponse.json({
      success: true,
      message_id: messageRecord.id,
      whatsapp_message_id: waMessageId,
    })
  } catch (error) {
    console.error('[whatsapp/send] Unexpected error:', error)
    return NextResponse.json(
      { error: 'Failed to send message' },
      { status: 500 }
    )
  }
}

