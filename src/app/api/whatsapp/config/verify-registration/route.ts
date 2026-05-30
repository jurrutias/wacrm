import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { decrypt } from '@/lib/whatsapp/encryption'
import { getInstanceState } from '@/lib/whatsapp/evolution-api'

/**
 * GET /api/whatsapp/config/verify-registration
 *
 * Connection state check for Evolution API. Confirms the saved instance
 * is reachable and connected via WhatsApp Web (QR code session is open).
 *
 * Returns 200 in every case so the UI can render diagnostic detail.
 * The `live` flag indicates whether the instance is actively connected.
 */
export async function GET() {
  const supabase = await createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()
  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { data: config } = await supabase
    .from('whatsapp_config')
    .select('instance_name, api_url, access_token')
    .eq('user_id', user.id)
    .maybeSingle()

  if (!config) {
    return NextResponse.json({
      live: false,
      checks: { config_exists: false },
      message: 'No WhatsApp configuration saved yet.',
    })
  }

  let apiKey: string
  try {
    apiKey = decrypt(config.access_token)
  } catch {
    return NextResponse.json({
      live: false,
      checks: {
        config_exists: true,
        token_decryptable: false,
      },
      message:
        "Stored API key can't be decrypted — likely ENCRYPTION_KEY changed. Re-enter the API key to repair.",
    })
  }

  const checks: {
    config_exists: boolean
    token_decryptable: boolean
    instance_connected: boolean
  } = {
    config_exists: true,
    token_decryptable: true,
    instance_connected: false,
  }
  const errors: string[] = []

  try {
    const info = await getInstanceState({
      apiUrl: config.api_url,
      apiKey,
      instanceName: config.instance_name,
    })
    checks.instance_connected = info.state === 'open'
    if (!checks.instance_connected) {
      errors.push(
        `Instance state is "${info.state}". Connect via QR code in the Evolution API dashboard.`,
      )
    }
  } catch (err) {
    errors.push(
      `Instance check failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const live = checks.instance_connected

  return NextResponse.json({ live, checks, errors })
}
