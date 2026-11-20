-- ════════════════════════════════════════════════════════════════════════════
-- FORM DESIGN — forms that work as a company's landing page.
--
-- A form gets a look (logo, cover image, colours, layout), page content
-- around the questions, a designed thank-you page, and more ways to stop
-- taking responses: paused for a while, closed for good, after a date or
-- once enough people have answered.
-- ════════════════════════════════════════════════════════════════════════════

ALTER TABLE forms DROP CONSTRAINT IF EXISTS forms_status_check;
ALTER TABLE forms ADD CONSTRAINT forms_status_check CHECK (status IN ('draft', 'published', 'paused', 'closed'));

ALTER TABLE forms
  -- { layout, accent, background, headline, content, highlights[], contact{}, button_label, logo_v, cover_v }
  ADD COLUMN design         jsonb NOT NULL DEFAULT '{}',
  -- { heading, body, button_label, button_url, redirect_url, redirect_seconds, show_contact }
  ADD COLUMN thank_you      jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN paused_message text,
  ADD COLUMN closes_at      timestamptz,
  ADD COLUMN max_responses  integer CHECK (max_responses IS NULL OR max_responses > 0);

-- The logo and cover image, served to the public page with long cache lives.
CREATE TABLE form_assets (
  org_id      text NOT NULL,
  form_id     text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('logo', 'cover')),
  mime        text NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  data        bytea NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (form_id, kind),
  FOREIGN KEY (org_id, form_id) REFERENCES forms (org_id, id) ON DELETE CASCADE
);
