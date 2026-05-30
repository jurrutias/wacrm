import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { getInstanceState, configureWebhook } from '@/lib/whatsapp/evolution-api'
import { encrypt, decrypt } from '@/lib/whatsapp/encryption'

// Lazy-initialised service-role client for cross-tenant checks
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

/**
 * GET /api/whatsapp/config
 *
 * Checks the current connection state of the saved Evolution API instance.
 *
 * Response shape:
 *   { connected: true,  instance_info: { state, instanceName } }
 *   { connected: false, reason: 'no_config',       message: '...' }
 *   { connected: false, reason: 'token_corrupted', message: '...', needs_reset: true }
 *   { connected: false, reason: 'api_error',       message: '...' }
 */
export async function GET() {
  try {
    const supabase = await createClient()

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { data: config, error: configError } = await supabase
      .from('whatsapp_config')
      .select('instance_name, api_url, access_token, status')
      .eq('user_id', user.id)
      .maybeSingle()

    if (configError) {
      console.error('[whatsapp/config GET] Error fetching config:', configError)
      return NextResponse.json(
        { connected: false, reason: 'db_error', message: 'Failed to fetch configuration' },
        { status: 200 }
      )
    }

    if (!config) {
      return NextResponse.json(
        {
          connected: false,
          reason: 'no_config',
          message: 'No WhatsApp configuration saved yet. Fill in the form and click Save Configuration.',
        },
        { status: 200 }
      )
    }

    let apiKey: string
    try {
      apiKey = decrypt(config.access_token)
    } catch (err) {
      console.error('[whatsapp/config GET] Token decryption failed:', err)
      return NextResponse.json(
        {
          connected: false,
          reason: 'token_corrupted',
          needs_reset: true,
          message:
            'The stored API key cannot be decrypted with the current ENCRYPTION_KEY. This usually means the key changed or differs between environments. Click "Reset Configuration" below, then re-save.',
        },
        { status: 200 }
      )
    }

    try {
      const instanceInfo = await getInstanceState({
        apiUrl: config.api_url,
        apiKey,
        instanceName: config.instance_name,
      })
      const connected = instanceInfo.state === 'open'
      return NextResponse.json({ connected, instance_info: instanceInfo })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown Evolution API error'
      console.error('[whatsapp/config GET] Evolution API check failed:', message)
      return NextResponse.json(
        {
          connected: false,
          reason: 'api_error',
          message: `Evolution API error: ${message}`,
        },
        { status: 200 }
      )
    }
  } catch (error) {
    console.error('[whatsapp/config GET] Unexpected error:', error)
    return NextResponse.json(
      { connected: false, reason: 'unknown', message: 'Internal server error' },
      { status: 500 }
    )
  }
}

/**
 * POST /api/whatsapp/config
 *
 * Saves or updates the Evolution API config for the authenticated user.
 * Verifies the instance state and configures the webhook automatically.
 *
 * Body: { instance_name: string, api_url: string, api_key: string }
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

    const body = await request.json()
    const { instance_name, api_url, api_key } = body

    if (!instance_name || !api_url || !api_key) {
      return NextResponse.json(
        { error: 'instance_name, api_url, and api_key are required' },
        { status: 400 }
      )
    }

    // Normalise api_url — strip trailing slash
    const normalizedApiUrl = (api_url as string).replace(/\/+$/, '')

    // Reject if another user has already claimed this instance_name
    const { data: claimed, error: claimedError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('user_id')
      .eq('instance_name', instance_name)
      .neq('user_id', user.id)
      .maybeSingle()

    if (claimedError) {
      console.error('[whatsapp/config POST] Error checking instance_name ownership:', claimedError)
      return NextResponse.json(
        { error: 'Failed to validate configuration' },
        { status: 500 }
      )
    }

    if (claimed) {
      return NextResponse.json(
        {
          error:
            'This Evolution API instance is already linked to another account. Each instance can only be connected to one wacrm user.',
        },
        { status: 409 }
      )
    }

    // Verify the instance is reachable and connected
    let instanceInfo
    try {
      instanceInfo = await getInstanceState({
        apiUrl: normalizedApiUrl,
        apiKey: api_key,
        instanceName: instance_name,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown Evolution API error'
      console.error('[whatsapp/config POST] Evolution API verification failed:', message)
      return NextResponse.json(
        { error: `Evolution API error: ${message}` },
        { status: 400 }
      )
    }

    // Configure webhook automatically
    let webhookConfigured = false
    try {
      const webhookUrl =
        process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_SITE_URL
          ? `${(process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_SITE_URL)?.replace(/\/+$/, '')}/api/whatsapp/webhook`
          : null

      if (webhookUrl) {
        await configureWebhook({
          apiUrl: normalizedApiUrl,
          apiKey: api_key,
          instanceName: instance_name,
          webhookUrl,
        })
        webhookConfigured = true
      } else {
        console.warn(
          '[whatsapp/config POST] NEXTAUTH_URL / NEXT_PUBLIC_SITE_URL not set; skipping webhook auto-configure',
        )
      }
    } catch (err) {
      // Non-fatal — log and continue. The user can configure the webhook
      // manually in the Evolution API dashboard.
      console.warn(
        '[whatsapp/config POST] Webhook auto-configure failed (non-fatal):',
        err instanceof Error ? err.message : err,
      )
    }

    // Encrypt the API key before storing
    let encryptedApiKey: string
    try {
      encryptedApiKey = encrypt(api_key)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown encryption error'
      console.error('[whatsapp/config POST] Encryption failed:', message)
      return NextResponse.json(
        {
          error:
            'Failed to encrypt API key. Check that ENCRYPTION_KEY is a valid 64-character hex string in your environment variables.',
        },
        { status: 500 }
      )
    }

    const isConnected = instanceInfo.state === 'open'

    const { data: existing } = await supabase
      .from('whatsapp_config')
      .select('id')
      .eq('user_id', user.id)
      .maybeSingle()

    const baseRow = {
      instance_name,
      api_url: normalizedApiUrl,
      access_token: encryptedApiKey,
      status: isConnected ? 'connected' : 'disconnected',
      connected_at: isConnected ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    }

    if (existing) {
      const { error: updateError } = await supabase
        .from('whatsapp_config')
        .update(baseRow)
        .eq('user_id', user.id)

      if (updateError) {
        console.error('[whatsapp/config POST] Error updating config:', updateError)
        return NextResponse.json(
          { error: 'Failed to update configuration' },
          { status: 500 }
        )
      }
    } else {
      const { error: insertError } = await supabase
        .from('whatsapp_config')
        .insert({ user_id: user.id, ...baseRow })

      if (insertError) {
        console.error('[whatsapp/config POST] Error inserting config:', insertError)
        return NextResponse.json(
          { error: 'Failed to save configuration' },
          { status: 500 }
        )
      }
    }

    return NextResponse.json({
      success: true,
      saved: true,
      connected: isConnected,
      instance_info: instanceInfo,
      webhook_configured: webhookConfigured,
    })
  } catch (error) {
    console.error('[whatsapp/config POST] Unexpected error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * DELETE /api/whatsapp/config
 *
 * Removes the authenticated user's WhatsApp configuration row.
 */
export async function DELETE() {
  try {
    const supabase = await createClient()

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { error: deleteError } = await supabase
      .from('whatsapp_config')
      .delete()
      .eq('user_id', user.id)

    if (deleteError) {
      console.error('[whatsapp/config DELETE] Error deleting config:', deleteError)
      return NextResponse.json(
        { error: 'Failed to delete configuration' },
        { status: 500 }
      )
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('[whatsapp/config DELETE] Unexpected error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
