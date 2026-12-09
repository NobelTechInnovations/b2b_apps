-- ════════════════════════════════════════════════════════════════════════════
-- LEAD CHANNELS — WhatsApp (Meta's official Cloud API) and Zoho Voice calls.
--
-- A workspace connects its own WhatsApp Business number and its own Zoho
-- Voice account. Messages to and from a lead are kept on the lead; calls made
-- through Zoho Voice land on the lead's timeline by themselves.
-- ════════════════════════════════════════════════════════════════════════════

CREATE TABLE lead_channels (
  org_id              text NOT NULL,
  kind                text NOT NULL CHECK (kind IN ('whatsapp', 'zoho_voice')),
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'error')),
  -- whatsapp:   { phone_number_id, waba_id, display_phone, verified_name, new_leads, assign_to[], assign_mode, assign_cursor }
  -- zoho_voice: { dc, client_id, api_host, agents{}, users[], unknown_callers, assign_to[], assign_cursor }
  config              jsonb NOT NULL DEFAULT '{}',
  -- Sealed JSON with the access token / app secret (WhatsApp) or the client
  -- secret and refresh token (Zoho). Never returned by the API.
  secret              text,
  -- WhatsApp: the unguessable part of the webhook URL, and the verify token
  -- Meta sends back when the webhook is set up.
  token               text,
  verify_token        text,
  templates           jsonb NOT NULL DEFAULT '[]',
  templates_synced_at timestamptz,
  sync_cursor         jsonb NOT NULL DEFAULT '{}',
  last_synced_at      timestamptz,
  syncing_at          timestamptz,
  last_event_at       timestamptz,
  last_error          text,
  created_by          text,
  updated_by          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, kind)
);
CREATE UNIQUE INDEX lead_channels_token_key ON lead_channels (token) WHERE token IS NOT NULL;

-- ── WhatsApp messages, to and from a lead ──────────────────────────────────
CREATE TABLE lead_messages (
  id             text PRIMARY KEY,
  org_id         text NOT NULL,
  lead_id        text NOT NULL,
  direction      text NOT NULL CHECK (direction IN ('in', 'out')),
  -- Meta's message id (wamid…): statuses and repeats are matched on it.
  wa_id          text,
  phone          text,
  type           text NOT NULL DEFAULT 'text',
  body           text,
  template_name  text,
  -- { id, mime_type, filename, caption } for a photo, document, voice note…
  media          jsonb,
  status         text NOT NULL DEFAULT 'sent' CHECK (status IN ('sending', 'sent', 'delivered', 'read', 'failed', 'received')),
  error          text,
  sent_by        text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX lead_messages_wa_key ON lead_messages (org_id, wa_id) WHERE wa_id IS NOT NULL;
CREATE INDEX lead_messages_lead_idx ON lead_messages (org_id, lead_id, created_at DESC);

ALTER TABLE leads
  -- When the lead last wrote to us: Meta allows free text for 24 hours after.
  ADD COLUMN wa_last_in_at timestamptz,
  ADD COLUMN wa_last_at    timestamptz,
  ADD COLUMN wa_unread     integer NOT NULL DEFAULT 0;
CREATE INDEX leads_org_wa_idx ON leads (org_id, wa_last_at DESC) WHERE wa_last_at IS NOT NULL AND archived_at IS NULL;

-- A caller who rings in becomes a lead too.
ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_source_check;
ALTER TABLE leads ADD CONSTRAINT leads_source_check CHECK (source IN (
  'manual', 'website', 'referral', 'campaign', 'event', 'cold_call', 'import', 'api', 'partner',
  'meta', 'google_sheet', 'survey', 'webhook', 'whatsapp', 'walk_in', 'phone_call'));

-- ── calls from a phone system land on the timeline once ────────────────────
ALTER TABLE activities
  -- `zv:<log id>` for a Zoho Voice call, `wa:<lead>:<window>` for a WhatsApp chat.
  ADD COLUMN ext_ref text,
  -- { via, direction, seconds, number, recording, agent, count, … }
  ADD COLUMN details jsonb;
CREATE UNIQUE INDEX activities_ext_ref_key ON activities (org_id, ext_ref) WHERE ext_ref IS NOT NULL;
