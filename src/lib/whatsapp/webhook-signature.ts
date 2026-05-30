/**
 * Verify Evolution API webhook authenticity.
 *
 * Evolution API sends the `apikey` field inside the JSON body of every
 * webhook POST. We compare it against the `EVOLUTION_WEBHOOK_SECRET`
 * environment variable.
 *
 * If `EVOLUTION_WEBHOOK_SECRET` is not set, all requests are allowed
 * through with a warning (useful in dev/test environments where the
 * instance API key is not yet known). For production, always set the
 * variable.
 */
export function verifyEvolutionWebhook(rawBody: string): boolean {
  const secret = process.env.EVOLUTION_WEBHOOK_SECRET
  if (!secret) {
    console.warn(
      '[webhook] EVOLUTION_WEBHOOK_SECRET is not set — allowing all requests. ' +
        'Set this to the Evolution API key to enable webhook authentication.',
    )
    return true
  }

  let parsed: { apikey?: unknown }
  try {
    parsed = JSON.parse(rawBody) as { apikey?: unknown }
  } catch {
    return false
  }

  return parsed.apikey === secret
}

/**
 * @deprecated Use verifyEvolutionWebhook instead.
 * Kept as an alias for backwards compatibility.
 */
export function verifyMetaWebhookSignature(rawBody: string, _signatureHeader: string | null): boolean {
  return verifyEvolutionWebhook(rawBody)
}
