-- Migrate whatsapp_config from Meta Cloud API to Evolution API
-- Evolution API is a self-hosted REST API that wraps WhatsApp Web (Baileys).
-- Each connection is an "instance" identified by a name; auth is an API key.

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS instance_name TEXT,
  ADD COLUMN IF NOT EXISTS api_url TEXT;

-- Migrate existing rows: reuse phone_number_id as instance_name so
-- existing integrations have a sensible default to update from.
UPDATE whatsapp_config SET instance_name = phone_number_id WHERE instance_name IS NULL;

-- Drop Meta-specific columns (no longer needed)
ALTER TABLE whatsapp_config
  DROP COLUMN IF EXISTS waba_id,
  DROP COLUMN IF EXISTS verify_token,
  DROP COLUMN IF EXISTS registered_at,
  DROP COLUMN IF EXISTS subscribed_apps_at,
  DROP COLUMN IF EXISTS last_registration_error;

ALTER TABLE whatsapp_config
  DROP COLUMN IF EXISTS phone_number_id;

-- Unique constraint: one Evolution instance per wacrm user
-- (one WhatsApp connection per account).
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_config_instance_name
  ON whatsapp_config (instance_name)
  WHERE instance_name IS NOT NULL;

-- NOTE: The wacrm-media Supabase Storage bucket must be created manually
-- in the Supabase dashboard (Storage → New bucket → name: wacrm-media,
-- public: true) or via the Supabase CLI, since SQL migrations cannot
-- create Storage buckets directly.
