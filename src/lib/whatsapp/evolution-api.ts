/**
 * Evolution API helpers.
 *
 * Evolution API is a self-hosted REST service that wraps WhatsApp Web
 * (Baileys library). Unlike Meta Cloud API there is no 24h session window,
 * no WABA/registration, and no template approval process — any message can
 * be sent at any time once the instance is connected via QR code.
 *
 * Auth: every request carries an `apikey` header.
 * Instance: each WhatsApp connection is a named "instance".
 */

const EVO_API_HEADERS = (apiKey: string): Record<string, string> => ({
  'Content-Type': 'application/json',
  apikey: apiKey,
})

async function throwEvoError(response: Response, fallback: string): Promise<never> {
  let message = fallback
  try {
    const data = (await response.json()) as { message?: string; error?: string }
    if (typeof data.message === 'string') message = data.message
    else if (typeof data.error === 'string') message = data.error
  } catch {
    // response body wasn't JSON — keep the fallback
  }
  throw new Error(message)
}

// ============================================================
// Types
// ============================================================

export interface EvoMessageKey {
  remoteJid: string
  fromMe: boolean
  id: string
}

export interface EvoSendResult {
  messageId: string
}

export interface EvoInstanceInfo {
  state: 'open' | 'close' | 'connecting'
  instanceName: string
}

// ============================================================
// INTERACTIVE_LIMITS — same values as Meta Cloud API so the flow
// validation layer (validate.ts) can import from here without changes.
// ============================================================

export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const

// ============================================================
// Instance management
// ============================================================

/**
 * Fetch the current connection state of an Evolution API instance.
 * Returns `state: 'open'` when WhatsApp Web is connected.
 */
export async function getInstanceState(args: {
  apiUrl: string
  apiKey: string
  instanceName: string
}): Promise<EvoInstanceInfo> {
  const { apiUrl, apiKey, instanceName } = args
  const url = `${apiUrl}/instance/connectionState/${encodeURIComponent(instanceName)}`
  const response = await fetch(url, {
    method: 'GET',
    headers: EVO_API_HEADERS(apiKey),
  })
  if (!response.ok) {
    await throwEvoError(response, `Evolution API error: ${response.status}`)
  }
  const data = (await response.json()) as {
    instance?: { state?: string; instanceName?: string }
    state?: string
  }
  const state = (data.instance?.state ?? data.state ?? 'close') as EvoInstanceInfo['state']
  return {
    state,
    instanceName: data.instance?.instanceName ?? instanceName,
  }
}

/**
 * Configure the Evolution API webhook for an instance so events are
 * delivered to `webhookUrl`. Called automatically when saving config.
 */
export async function configureWebhook(args: {
  apiUrl: string
  apiKey: string
  instanceName: string
  webhookUrl: string
}): Promise<void> {
  const { apiUrl, apiKey, instanceName, webhookUrl } = args
  const url = `${apiUrl}/webhook/set/${encodeURIComponent(instanceName)}`
  const response = await fetch(url, {
    method: 'PUT',
    headers: EVO_API_HEADERS(apiKey),
    body: JSON.stringify({
      webhook: {
        enabled: true,
        url: webhookUrl,
        byEvents: false,
        base64: false,
        events: ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE'],
      },
    }),
  })
  if (!response.ok) {
    await throwEvoError(response, `Evolution API webhook config error: ${response.status}`)
  }
}

// ============================================================
// Sending
// ============================================================

/**
 * Send a plain text message. Pass `quotedKey` to send as a reply quote.
 */
export async function sendTextMessage(args: {
  apiUrl: string
  apiKey: string
  instanceName: string
  to: string
  text: string
  quotedKey?: EvoMessageKey
}): Promise<EvoSendResult> {
  const { apiUrl, apiKey, instanceName, to, text, quotedKey } = args
  const url = `${apiUrl}/message/sendText/${encodeURIComponent(instanceName)}`
  const body: Record<string, unknown> = { number: to, text }
  if (quotedKey) {
    body.quoted = { key: quotedKey }
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: EVO_API_HEADERS(apiKey),
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwEvoError(response, `Evolution API sendText error: ${response.status}`)
  }
  const data = (await response.json()) as { key?: { id?: string } }
  return { messageId: data.key?.id ?? '' }
}

/**
 * Send a media message (image / video / document / audio).
 * `media` can be a public URL or a base64-encoded string.
 */
export async function sendMediaMessage(args: {
  apiUrl: string
  apiKey: string
  instanceName: string
  to: string
  kind: 'image' | 'video' | 'document' | 'audio'
  media: string
  caption?: string
  fileName?: string
  quotedKey?: EvoMessageKey
}): Promise<EvoSendResult> {
  const { apiUrl, apiKey, instanceName, to, kind, media, caption, fileName, quotedKey } = args
  const url = `${apiUrl}/message/sendMedia/${encodeURIComponent(instanceName)}`
  const body: Record<string, unknown> = {
    number: to,
    mediatype: kind,
    media,
  }
  if (caption) body.caption = caption
  if (fileName) body.fileName = fileName
  if (quotedKey) body.quoted = { key: quotedKey }
  const response = await fetch(url, {
    method: 'POST',
    headers: EVO_API_HEADERS(apiKey),
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwEvoError(response, `Evolution API sendMedia error: ${response.status}`)
  }
  const data = (await response.json()) as { key?: { id?: string } }
  return { messageId: data.key?.id ?? '' }
}

/**
 * Send a reaction to a message. Pass an empty emoji to remove.
 */
export async function sendReactionMessage(args: {
  apiUrl: string
  apiKey: string
  instanceName: string
  key: EvoMessageKey
  emoji: string
}): Promise<void> {
  const { apiUrl, apiKey, instanceName, key, emoji } = args
  const url = `${apiUrl}/message/sendReaction/${encodeURIComponent(instanceName)}`
  const response = await fetch(url, {
    method: 'POST',
    headers: EVO_API_HEADERS(apiKey),
    body: JSON.stringify({ key, reaction: emoji }),
  })
  if (!response.ok) {
    await throwEvoError(response, `Evolution API sendReaction error: ${response.status}`)
  }
}

/**
 * Send an interactive button message (up to 3 buttons).
 */
export async function sendInteractiveButtons(args: {
  apiUrl: string
  apiKey: string
  instanceName: string
  to: string
  bodyText: string
  headerText?: string
  footerText?: string
  buttons: Array<{ id: string; title: string }>
  quotedKey?: EvoMessageKey
}): Promise<EvoSendResult> {
  const { apiUrl, apiKey, instanceName, to, bodyText, headerText, footerText, buttons, quotedKey } = args
  const url = `${apiUrl}/message/sendButtons/${encodeURIComponent(instanceName)}`
  const body: Record<string, unknown> = {
    number: to,
    title: headerText ?? '',
    description: bodyText,
    footer: footerText ?? '',
    buttons: buttons.map((b) => ({
      buttonId: b.id,
      buttonText: { displayText: b.title },
    })),
  }
  if (quotedKey) body.quoted = { key: quotedKey }
  const response = await fetch(url, {
    method: 'POST',
    headers: EVO_API_HEADERS(apiKey),
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwEvoError(response, `Evolution API sendButtons error: ${response.status}`)
  }
  const data = (await response.json()) as { key?: { id?: string } }
  return { messageId: data.key?.id ?? '' }
}

/**
 * Send an interactive list message.
 */
export async function sendInteractiveList(args: {
  apiUrl: string
  apiKey: string
  instanceName: string
  to: string
  bodyText: string
  buttonLabel: string
  headerText?: string
  footerText?: string
  sections: Array<{
    title?: string
    rows: Array<{ id: string; title: string; description?: string }>
  }>
}): Promise<EvoSendResult> {
  const { apiUrl, apiKey, instanceName, to, bodyText, buttonLabel, headerText, footerText, sections } = args
  const url = `${apiUrl}/message/sendList/${encodeURIComponent(instanceName)}`
  const body: Record<string, unknown> = {
    number: to,
    title: headerText ?? '',
    description: bodyText,
    buttonText: buttonLabel,
    footerText: footerText ?? '',
    sections: sections.map((s) => ({
      title: s.title ?? '',
      rows: s.rows.map((r) => ({
        rowId: r.id,
        title: r.title,
        description: r.description ?? '',
      })),
    })),
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: EVO_API_HEADERS(apiKey),
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwEvoError(response, `Evolution API sendList error: ${response.status}`)
  }
  const data = (await response.json()) as { key?: { id?: string } }
  return { messageId: data.key?.id ?? '' }
}

/**
 * Fetch a media message as base64-encoded data via Evolution API.
 * Used in the webhook handler to immediately store media in Supabase Storage.
 */
export async function getMediaAsBase64(args: {
  apiUrl: string
  apiKey: string
  instanceName: string
  key: EvoMessageKey
  message: Record<string, unknown>
}): Promise<{ base64: string; mimetype: string }> {
  const { apiUrl, apiKey, instanceName, key, message } = args
  const url = `${apiUrl}/chat/getBase64FromMediaMessage/${encodeURIComponent(instanceName)}`
  const response = await fetch(url, {
    method: 'POST',
    headers: EVO_API_HEADERS(apiKey),
    body: JSON.stringify({ message: { key, message } }),
  })
  if (!response.ok) {
    await throwEvoError(response, `Evolution API getBase64 error: ${response.status}`)
  }
  const data = (await response.json()) as { base64?: string; mimetype?: string }
  return {
    base64: data.base64 ?? '',
    mimetype: data.mimetype ?? 'application/octet-stream',
  }
}

// ============================================================
// Phone helpers
// ============================================================

/**
 * Sanitize a phone number for Evolution API.
 * Evolution expects digits with country code, no + prefix and no spaces.
 * e.g. "+55 11 99999-9999" → "5511999999999"
 */
export function sanitizePhoneForEvolution(phone: string): string {
  if (!phone) return ''
  return phone.replace(/\D/g, '')
}

/**
 * Convert a phone number to the Evolution API remoteJid format
 * for individual contacts: `{phone}@s.whatsapp.net`
 */
export function phoneToRemoteJid(phone: string): string {
  return `${sanitizePhoneForEvolution(phone)}@s.whatsapp.net`
}

/**
 * Extract the phone number from a remoteJid.
 * e.g. "5511999999999@s.whatsapp.net" → "5511999999999"
 */
export function remoteJidToPhone(remoteJid: string): string {
  return remoteJid.replace(/@s\.whatsapp\.net$/, '').replace(/@g\.us$/, '')
}
