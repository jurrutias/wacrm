import { sendTextMessage, sanitizePhoneForEvolution } from '@/lib/whatsapp/evolution-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import { supabaseAdmin } from './admin-client'

// ------------------------------------------------------------
// Automation-side Evolution API sender.
//
// Mirrors the logic in src/app/api/whatsapp/send/route.ts but uses
// the service-role client (engine has no cookies) and accepts the
// user / conversation / contact identifiers the engine already has
// on hand.
// ------------------------------------------------------------

interface SendTextArgs {
  userId: string
  conversationId: string
  contactId: string
  text: string
}

interface SendTemplateArgs {
  userId: string
  conversationId: string
  contactId: string
  templateName: string
  language?: string
  params?: string[]
}

/**
 * Substitute {{N}} template variables with provided params.
 */
function substituteTemplateParams(text: string, params: string[]): string {
  return text.replace(/\{\{(\d+)\}\}/g, (_, n) => {
    const idx = parseInt(n, 10) - 1
    return idx >= 0 && idx < params.length ? params[idx] : `{{${n}}}`
  })
}

export async function engineSendText(args: SendTextArgs): Promise<{ whatsapp_message_id: string }> {
  return sendViaEvolution({ ...args, kind: 'text' })
}

export async function engineSendTemplate(
  args: SendTemplateArgs,
): Promise<{ whatsapp_message_id: string }> {
  return sendViaEvolution({ ...args, kind: 'template' })
}

type SendInput =
  | (SendTextArgs & { kind: 'text' })
  | (SendTemplateArgs & { kind: 'template' })

async function sendViaEvolution(input: SendInput): Promise<{ whatsapp_message_id: string }> {
  const db = supabaseAdmin()

  // Scope the contact lookup by user_id for defense-in-depth.
  const { data: contact, error: contactErr } = await db
    .from('contacts')
    .select('id, phone')
    .eq('id', input.contactId)
    .eq('user_id', input.userId)
    .maybeSingle()
  if (contactErr || !contact?.phone) {
    throw new Error('contact not found for this user')
  }

  const sanitized = sanitizePhoneForEvolution(contact.phone)
  if (!sanitized || sanitized.length < 7) {
    throw new Error(`contact phone invalid: ${contact.phone}`)
  }

  const { data: config, error: configErr } = await db
    .from('whatsapp_config')
    .select('instance_name, api_url, access_token')
    .eq('user_id', input.userId)
    .single()
  if (configErr || !config) {
    throw new Error('WhatsApp not configured for this account')
  }

  const apiKey = decrypt(config.access_token)

  // Resolve the message text to send
  let messageText: string
  let contentType: string
  let templateName: string | null = null

  if (input.kind === 'template') {
    // Load the template body from local DB and substitute variables
    const { data: templateRow } = await db
      .from('message_templates')
      .select('body_text')
      .eq('user_id', input.userId)
      .eq('name', input.templateName)
      .eq('language', input.language || 'en_US')
      .maybeSingle()

    if (!templateRow?.body_text) {
      throw new Error(
        `Template "${input.templateName}" not found locally. Create it in Settings > Templates.`,
      )
    }

    const params: string[] = Array.isArray(input.params) ? input.params : []
    messageText = substituteTemplateParams(templateRow.body_text, params)
    contentType = 'text' // Evolution sends templates as plain text
    templateName = input.templateName
  } else {
    messageText = input.text
    contentType = 'text'
  }

  const result = await sendTextMessage({
    apiUrl: config.api_url,
    apiKey,
    instanceName: config.instance_name,
    to: sanitized,
    text: messageText,
  })

  const waMessageId = result.messageId

  const { error: msgErr } = await db.from('messages').insert({
    conversation_id: input.conversationId,
    sender_type: 'bot',
    content_type: contentType,
    content_text: messageText,
    template_name: templateName,
    message_id: waMessageId,
    status: 'sent',
  })
  if (msgErr) {
    throw new Error(`sent to Evolution API but DB insert failed: ${msgErr.message}`)
  }

  await db
    .from('conversations')
    .update({
      last_message_text: messageText,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', input.conversationId)

  return { whatsapp_message_id: waMessageId }
}
