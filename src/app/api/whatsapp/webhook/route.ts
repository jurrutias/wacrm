import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { normalizePhone, phonesMatch } from '@/lib/whatsapp/phone-utils'
import { verifyEvolutionWebhook } from '@/lib/whatsapp/webhook-signature'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { getMediaAsBase64, remoteJidToPhone } from '@/lib/whatsapp/evolution-api'

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

// Evolution API webhook event shapes
interface EvoMessageKey {
  remoteJid: string
  fromMe: boolean
  id: string
}

interface EvoMessage {
  conversation?: string
  extendedTextMessage?: { text?: string }
  imageMessage?: { mimetype?: string; caption?: string; url?: string }
  videoMessage?: { mimetype?: string; caption?: string; url?: string }
  documentMessage?: { mimetype?: string; title?: string; caption?: string; url?: string }
  audioMessage?: { mimetype?: string; url?: string }
  stickerMessage?: { url?: string; mimetype?: string }
  locationMessage?: { degreesLatitude?: number; degreesLongitude?: number; name?: string; address?: string }
  reactionMessage?: { key?: EvoMessageKey; text?: string }
  buttonsResponseMessage?: { selectedButtonId?: string; selectedDisplayText?: string }
  listResponseMessage?: { singleSelectReply?: { selectedRowId?: string }; title?: string }
  contextInfo?: { stanzaId?: string; quotedMessage?: unknown }
}

interface EvoUpsertData {
  key: EvoMessageKey
  pushName?: string
  message?: EvoMessage
  messageType?: string
  messageTimestamp?: number
  source?: string
}

interface EvoUpdateData {
  key: EvoMessageKey
  update?: { status?: string }
}

interface EvoWebhookBody {
  event: string
  instance: string
  apikey?: string
  data?: EvoUpsertData | EvoUpdateData[]
}

// POST - Receive Evolution API webhook events
export async function POST(request: Request) {
  const rawBody = await request.text()

  if (!verifyEvolutionWebhook(rawBody)) {
    console.warn('[webhook] rejected request with invalid apikey')
    return NextResponse.json({ error: 'Invalid apikey' }, { status: 401 })
  }

  let body: EvoWebhookBody
  try {
    body = JSON.parse(rawBody) as EvoWebhookBody
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // Process asynchronously so we can ack Evolution API within timeout
  processEvolutionWebhook(body).catch((error) => {
    console.error('[webhook] Error processing Evolution webhook:', error)
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

async function processEvolutionWebhook(body: EvoWebhookBody) {
  const { event, instance } = body
  if (!instance) return

  // Look up config by instance_name
  const { data: configRows, error: configError } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('*')
    .eq('instance_name', instance)

  if (configError) {
    console.error('[webhook] Error fetching config for instance:', instance, configError)
    return
  }

  if (!configRows || configRows.length === 0) {
    console.warn('[webhook] No config found for instance:', instance)
    return
  }

  if (configRows.length > 1) {
    console.error(
      `[webhook] Multiple configs (${configRows.length}) found for instance: ${instance}. Message dropped.`,
    )
    return
  }

  const config = configRows[0]
  const apiKey = decrypt(config.access_token)
  const apiUrl: string = config.api_url

  if (event === 'MESSAGES_UPSERT') {
    const data = body.data as EvoUpsertData
    if (!data || !data.key) return

    // Skip messages we sent ourselves
    if (data.key.fromMe) return

    // Skip group messages (remoteJid ends with @g.us)
    if (data.key.remoteJid.endsWith('@g.us')) return

    await processEvolutionMessage(data, config.user_id, apiKey, apiUrl, config.instance_name)
  } else if (event === 'MESSAGES_UPDATE') {
    const updates = body.data as EvoUpdateData[]
    if (!Array.isArray(updates)) return

    for (const update of updates) {
      await handleEvolutionStatusUpdate(update)
    }
  }
  // CONNECTION_UPDATE events are informational only — no action needed
}

// Map Evolution status strings to DB status values
function mapEvoStatus(evoStatus: string): string | null {
  switch (evoStatus) {
    case 'ERROR':
      return 'failed'
    case 'PENDING':
      return 'pending'
    case 'SERVER_ACK':
      return 'sent'
    case 'DELIVERY_ACK':
      return 'delivered'
    case 'READ':
    case 'PLAYED':
      return 'read'
    default:
      return null
  }
}

// The happy-path status ladder
const RECIPIENT_STATUS_LADDER = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
] as const

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s)
  return idx < 0 ? -1 : idx
}

function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'sent'
  }
  if (current === 'failed') {
    return false
  }
  const ci = ladderLevel(current)
  const ii = ladderLevel(incoming)
  if (ii < 0) return false
  if (ci < 0) return true
  return ii > ci
}

async function handleEvolutionStatusUpdate(update: EvoUpdateData) {
  if (!update.update?.status) return
  const dbStatus = mapEvoStatus(update.update.status)
  if (!dbStatus) return

  const messageId = update.key.id

  // Update messages table
  const { error: msgErr } = await supabaseAdmin()
    .from('messages')
    .update({ status: dbStatus })
    .eq('message_id', messageId)

  if (msgErr) {
    console.error('[webhook] Error updating message status:', msgErr)
  }

  // Update broadcast_recipients if applicable
  const { data: recipient, error: recFetchErr } = await supabaseAdmin()
    .from('broadcast_recipients')
    .select('id, status')
    .eq('whatsapp_message_id', messageId)
    .maybeSingle()

  if (recFetchErr) {
    console.error('[webhook] Error fetching broadcast recipient:', recFetchErr)
    return
  }
  if (!recipient) return

  if (!isValidStatusTransition(recipient.status, dbStatus)) return

  const now = new Date().toISOString()
  const updateData: Record<string, unknown> = { status: dbStatus }
  if (dbStatus === 'sent') updateData.sent_at = now
  if (dbStatus === 'delivered') updateData.delivered_at = now
  if (dbStatus === 'read') updateData.read_at = now

  const { error: recUpdateErr } = await supabaseAdmin()
    .from('broadcast_recipients')
    .update(updateData)
    .eq('id', recipient.id)

  if (recUpdateErr) {
    console.error('[webhook] Error updating broadcast recipient status:', recUpdateErr)
  }
}

/**
 * Upload media base64 to Supabase Storage and return the public URL.
 * Falls back to null on any error so the message is still stored.
 */
async function uploadMediaToStorage(
  base64: string,
  mimetype: string,
  messageId: string
): Promise<string | null> {
  try {
    const admin = supabaseAdmin()
    const buffer = Buffer.from(base64, 'base64')
    const ext = mimetype.split('/')[1]?.split(';')[0] || 'bin'
    const path = `media/${messageId}.${ext}`
    const { error } = await admin.storage
      .from('wacrm-media')
      .upload(path, buffer, { contentType: mimetype, upsert: true })
    if (error) {
      console.error('[webhook] storage upload failed:', error.message)
      return null
    }
    const { data: { publicUrl } } = admin.storage.from('wacrm-media').getPublicUrl(path)
    return publicUrl
  } catch (err) {
    console.error('[webhook] uploadMediaToStorage failed:', err)
    return null
  }
}

async function lookupInternalIdByMessageId(
  messageId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', messageId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[webhook] lookupInternalIdByMessageId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

async function flagBroadcastReplyIfAny(userId: string, contactId: string) {
  try {
    const { data: recs, error } = await supabaseAdmin()
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(user_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.user_id', userId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (error || !recs || recs.length === 0) return

    const row = recs[0]
    const { error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id)

    if (updErr) {
      console.error('[webhook] Error marking broadcast recipient replied:', updErr)
    }
  } catch (err) {
    console.error('[webhook] flagBroadcastReplyIfAny failed:', err)
  }
}

async function handleReaction(
  reactionMsg: NonNullable<EvoMessage['reactionMessage']>,
  conversationId: string,
  contactId: string
) {
  if (!reactionMsg.key?.id) return

  const targetInternalId = await lookupInternalIdByMessageId(
    reactionMsg.key.id,
    conversationId
  )
  if (!targetInternalId) {
    console.warn('[webhook] reaction target message not found; skipping', reactionMsg.key.id)
    return
  }

  const emoji = reactionMsg.text ?? ''

  // Empty emoji = removal
  if (!emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message)
    }
    return
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message)
  }
}

async function parseEvolutionMessage(
  data: EvoUpsertData,
  apiKey: string,
  apiUrl: string,
  instanceName: string
): Promise<{
  contentText: string | null
  mediaUrl: string | null
  interactiveReplyId: string | null
  isReaction: boolean
  reactionData?: NonNullable<EvoMessage['reactionMessage']>
}> {
  const msg = data.message ?? {}
  const empty = { contentText: null, mediaUrl: null, interactiveReplyId: null, isReaction: false }

  const messageType = data.messageType ?? ''

  // Helper to fetch media base64 and upload to storage
  const fetchAndUploadMedia = async (): Promise<string | null> => {
    try {
      const result = await getMediaAsBase64({
        apiUrl,
        apiKey,
        instanceName,
        key: data.key,
        message: msg as Record<string, unknown>,
      })
      if (result.base64) {
        return await uploadMediaToStorage(result.base64, result.mimetype, data.key.id)
      }
    } catch (err) {
      console.error('[webhook] getMediaAsBase64 failed:', err instanceof Error ? err.message : err)
    }
    return null
  }

  // Reaction
  if (messageType === 'reactionMessage' || msg.reactionMessage) {
    return {
      ...empty,
      isReaction: true,
      reactionData: msg.reactionMessage,
    }
  }

  // Text
  if (msg.conversation) {
    return { ...empty, contentText: msg.conversation }
  }
  if (msg.extendedTextMessage?.text) {
    return { ...empty, contentText: msg.extendedTextMessage.text }
  }

  // Image
  if (messageType === 'imageMessage' || msg.imageMessage) {
    const mediaUrl = await fetchAndUploadMedia()
    return {
      ...empty,
      contentText: msg.imageMessage?.caption ?? null,
      mediaUrl,
    }
  }

  // Video
  if (messageType === 'videoMessage' || msg.videoMessage) {
    const mediaUrl = await fetchAndUploadMedia()
    return {
      ...empty,
      contentText: msg.videoMessage?.caption ?? null,
      mediaUrl,
    }
  }

  // Document
  if (messageType === 'documentMessage' || msg.documentMessage) {
    const mediaUrl = await fetchAndUploadMedia()
    return {
      ...empty,
      contentText: msg.documentMessage?.caption || msg.documentMessage?.title || null,
      mediaUrl,
    }
  }

  // Audio
  if (messageType === 'audioMessage' || msg.audioMessage) {
    const mediaUrl = await fetchAndUploadMedia()
    return { ...empty, mediaUrl }
  }

  // Sticker
  if (messageType === 'stickerMessage' || msg.stickerMessage) {
    const mediaUrl = await fetchAndUploadMedia()
    return { ...empty, mediaUrl }
  }

  // Location
  if (messageType === 'locationMessage' || msg.locationMessage) {
    const loc = msg.locationMessage!
    const parts = [loc.name, loc.address, `${loc.degreesLatitude},${loc.degreesLongitude}`].filter(Boolean)
    return { ...empty, contentText: parts.join(' - ') }
  }

  // Interactive button reply
  if (messageType === 'buttonsResponseMessage' || msg.buttonsResponseMessage) {
    const r = msg.buttonsResponseMessage!
    return {
      ...empty,
      contentText: r.selectedDisplayText || r.selectedButtonId || null,
      interactiveReplyId: r.selectedButtonId ?? null,
    }
  }

  // Interactive list reply
  if (messageType === 'listResponseMessage' || msg.listResponseMessage) {
    const r = msg.listResponseMessage!
    const rowId = r.singleSelectReply?.selectedRowId ?? null
    return {
      ...empty,
      contentText: r.title || rowId,
      interactiveReplyId: rowId,
    }
  }

  return { ...empty, contentText: `[Unsupported message type: ${messageType}]` }
}

async function processEvolutionMessage(
  data: EvoUpsertData,
  userId: string,
  apiKey: string,
  apiUrl: string,
  instanceName: string
) {
  const remoteJid = data.key.remoteJid
  const senderPhone = normalizePhone(remoteJidToPhone(remoteJid))
  const contactName = data.pushName || senderPhone

  const contactOutcome = await findOrCreateContact(userId, senderPhone, contactName)
  if (!contactOutcome) return
  const contactRecord = contactOutcome.contact

  const conversation = await findOrCreateConversation(userId, contactRecord.id)
  if (!conversation) return

  // Parse message content
  const parsed = await parseEvolutionMessage(data, apiKey, apiUrl, instanceName)

  // Handle reactions — they don't create new messages
  if (parsed.isReaction && parsed.reactionData) {
    await handleReaction(parsed.reactionData, conversation.id, contactRecord.id)
    return
  }

  // Resolve reply context
  let replyToInternalId: string | null = null
  const contextId = data.message?.contextInfo?.stanzaId
  if (contextId) {
    replyToInternalId = await lookupInternalIdByMessageId(contextId, conversation.id)
    if (!replyToInternalId) {
      console.warn('[webhook] reply context parent not found:', contextId)
    }
  }

  // Determine content_type for DB
  const ALLOWED_CONTENT_TYPES = new Set([
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive',
  ])
  const messageType = data.messageType ?? ''

  let contentType: string
  if (parsed.interactiveReplyId) {
    contentType = 'interactive'
  } else if (messageType === 'imageMessage' || messageType === 'stickerMessage') {
    contentType = 'image'
  } else if (messageType === 'videoMessage') {
    contentType = 'video'
  } else if (messageType === 'documentMessage') {
    contentType = 'document'
  } else if (messageType === 'audioMessage') {
    contentType = 'audio'
  } else if (messageType === 'locationMessage') {
    contentType = 'location'
  } else if (ALLOWED_CONTENT_TYPES.has(messageType)) {
    contentType = messageType
  } else {
    contentType = 'text'
  }

  // Check if first inbound message
  const { count: priorCustomerMsgCount } = await supabaseAdmin()
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer')
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0

  const timestamp = data.messageTimestamp
    ? new Date(data.messageTimestamp * 1000).toISOString()
    : new Date().toISOString()

  const { error: msgError } = await supabaseAdmin().from('messages').insert({
    conversation_id: conversation.id,
    sender_type: 'customer',
    content_type: contentType,
    content_text: parsed.contentText,
    media_url: parsed.mediaUrl,
    message_id: data.key.id,
    status: 'delivered',
    created_at: timestamp,
    reply_to_message_id: replyToInternalId,
    interactive_reply_id: parsed.interactiveReplyId,
  })

  if (msgError) {
    console.error('[webhook] Error inserting message:', msgError)
    return
  }

  // Update conversation
  const { error: convError } = await supabaseAdmin()
    .from('conversations')
    .update({
      last_message_text: parsed.contentText || `[${contentType}]`,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id)

  if (convError) {
    console.error('[webhook] Error updating conversation:', convError)
  }

  await flagBroadcastReplyIfAny(userId, contactRecord.id)

  // Flow runner dispatch
  const flowResult = await dispatchInboundToFlows({
    userId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    message:
      parsed.interactiveReplyId
        ? {
            kind: 'interactive_reply',
            reply_id: parsed.interactiveReplyId,
            reply_title: parsed.contentText ?? '',
            meta_message_id: data.key.id,
          }
        : {
            kind: 'text',
            text: parsed.contentText ?? '',
            meta_message_id: data.key.id,
          },
    isFirstInboundMessage,
  })
  const flowConsumed = flowResult.consumed

  const inboundText = parsed.contentText ?? ''
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
  )[] = []

  if (!flowConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
  }
  if (contactOutcome.wasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')

  for (const triggerType of automationTriggers) {
    runAutomationsForTrigger({
      userId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  wasCreated: boolean
}

async function findOrCreateContact(
  userId: string,
  phone: string,
  name: string
): Promise<ContactOutcome | null> {
  const { data: contacts, error: contactsError } = await supabaseAdmin()
    .from('contacts')
    .select('*')
    .eq('user_id', userId)

  if (contactsError) {
    console.error('[webhook] Error fetching contacts:', contactsError)
    return null
  }

  const existingContact = contacts?.find((c: ContactRow) => phonesMatch(c.phone, phone))

  if (existingContact) {
    if (name && name !== existingContact.name) {
      await supabaseAdmin()
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
    }
    return { contact: existingContact, wasCreated: false }
  }

  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({ user_id: userId, phone, name: name || phone })
    .select()
    .single()

  if (createError) {
    console.error('[webhook] Error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(userId: string, contactId: string) {
  const { data: existing, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('user_id', userId)
    .eq('contact_id', contactId)
    .single()

  if (!findError && existing) {
    return existing
  }

  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({ user_id: userId, contact_id: contactId })
    .select()
    .single()

  if (createError) {
    console.error('[webhook] Error creating conversation:', createError)
    return null
  }

  return newConv
}
