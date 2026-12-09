# Handoff — status as of 28 Nov 2026

Everything below is committed and pushed to `main` (latest: `e244a30 UI FOrms`).

## Done recently

### Leads
- **Filters:** called today / yesterday / 7 days / month / never, called by, follow-up done,
  added yesterday, not called for N days, date ranges.
- **Reports page** (`/leads/reports`):
  - today vs yesterday (any period vs the one before);
  - per person;
  - by form/source;
  - call results;
  - day by day;
  - a "who called whom" log.
  - Employees see only their own.
- **Excel export:** one file. The Leads sheet has every field, the full history, and the
  follow-ups as columns (Follow-up 1 date, by, result, note, …). The "Calls & follow-ups"
  sheet has one row per entry, with a Lead ID on both sheets.
- **Excel / Google Sheet workbook import** (all tabs):
  - fields are created automatically, with dropdown options taken from the sheet;
  - the Follow-ups tab is linked to students by ID;
  - the Counsellor column becomes the owner, "A, B" means owner plus shared;
  - the status column becomes stages.
  - "Keep this sheet connected" re-syncs every 15 minutes, adding new students and new
    follow-up rows only.
- **Lead sharing:** a lead has one owner plus "shared with" people. They see it everywhere:
  list, follow-ups, reports, dashboard, reminders. Imports and sources can "split between
  people" or give "every lead to all of them".
- **Follow-ups close themselves** when the lead is worked (call, WhatsApp, note, stage
  change). Won/Lost leads leave the follow-up lists.

### Tasks
Kanban in one scrollable row, stage badges, attachment badges and inline preview, quick
edit, reminders and every notification emailed.

### Email
Settings → **Email & mail server**: owners and admins enter their own SMTP (Gmail
preset). The login is checked before saving and the password is stored encrypted. Each
workspace's emails go through its own server. Account emails fall back to the newest
workspace server when the server has none.

### Surveys & Forms (landing pages)
- Layouts: Simple, Banner, Landing page.
- Design: logo, cover image, brand colour, background, page content, highlights, contact
  details.
- A designed thank-you page with a button and a redirect.
- Pause / resume / stop / reopen / duplicate / delete from the list.
- Section titles and text blocks inside forms.
- Close on a date, or after N responses.
- Live preview with a phone/desktop toggle.
- The public page is at `apps/web/app/(landing)/f/[token]`.

### Infrastructure
- **Single-process API**, with retry when Supabase is full (`db-kit` `whenSlotFree`).
- **Rate limit** per user.
- **MCP:** full app control and image upload.

## WhatsApp + Zoho Voice on leads (built 9 Dec 2026; see `git log` for whether it is pushed)
- **Settings:** Leads → **WhatsApp & calls** (`/leads/channels`, owners/admins).
  Each workspace connects its own accounts. Secrets are sealed like Meta lead-source tokens.
- **WhatsApp (Meta official Cloud API):**
  - a chat on every lead (lead side panel) and a team inbox at `/leads/whatsapp`;
  - free text inside Meta's 24-hour window, approved templates otherwise;
  - templates to up to 100 selected leads (Leads list → select → WhatsApp), with
    `{first_name}`, `{city}` and similar filled per lead;
  - incoming messages arrive on the per-workspace webhook `/api/lead-hooks/whatsapp/<token>`,
    checked with that workspace's app secret;
  - unknown numbers become leads (optional, round-robin);
  - sent, delivered and read ticks; the owner gets an in-app notice once per unread chat.
- **Zoho Voice:**
  - connected with a Zoho Self Client (client id, secret and a one-time code; scopes
    `ZohoVoice.call.READ,ZohoVoice.agents.READ`);
  - the call log is read every 3 minutes and each call is put on the lead with that
    number: duration, answered or not, the agent, and the recording;
  - a manual "Call update" joins the same call instead of counting it twice;
  - a missed call books a call-back;
  - unknown callers can become leads (source `phone_call`).
- Code:
  - `services/crm/src/lib/{whatsapp,zoho-voice,lead-channels}.js`
  - `routes/leads-channels.js`
  - migration `0007_lead_channels.sql`
  - web: `components/leads/whatsapp-chat.jsx`, `app/(app)/leads/{channels,whatsapp}`
- **Limits of Zoho's public API (checked Dec 2026):**
  - no API to start a call and no webhooks, so agents dial in Zoho Voice and Nexus polls
    the call log;
  - the India API host `voice.zoho.in` is assumed, not documented (it can be changed under
    Advanced);
  - the date format of the log filter and the recording file field are not documented.
  - **Check this with a real Zoho Voice account on the first connect.**

## Pending — needs the user (accounts, settings, money)
1. **Rotate leaked secrets.** These were pasted in chat earlier:
   - Supabase DB password
   - NVIDIA API key
   - ZeptoMail token
   - SMTP password
   - Gmail app password

   Also replace the dev placeholder `COOKIE_SECRET` and `SERVICE_TOKEN` with long random
   values in Railway, and remove `BILLING_TEST_MODE` in production.
2. **Railway and Supabase connections.** The API used to crash with "too many
   connections" while another old API copy was still connected through the pooler.
   - Make sure only one API is running.
   - Keep `DB_POOL_MAX=2`.
   - Use the pooler on port 6543.
3. **Email from Gmail.** Railway's Free/Trial/Hobby plans block outgoing SMTP, so Gmail SMTP
   only works on Railway Pro. Otherwise keep the ZeptoMail API. Once Gmail works, remove
   `ZEPTOMAIL_TOKEN` from Railway so account emails use Gmail too.
4. **New Vercel account.** Settings needed:
   - Root Directory `apps/web` (with "include files outside root" on)
   - Node 22.x
   - env `API_URL` and `NEXT_PUBLIC_ROOT_DOMAIN`
   - move the domain from the old Vercel project

   Then redeploy. A multi-service Vercel setup was considered and not used, because
   containers sleep when idle and lose uploaded files.
5. **A separate database for local development.** Local `.env` uses the live database.
   Create a second Supabase project, or run `pnpm infra:up`, before running the local
   stack or tests.
6. Delete old test workspaces in the live database (the user does this by hand).

7. **Connect WhatsApp:**
   - make a Meta Business app with WhatsApp;
   - create a System User permanent token;
   - in Leads → WhatsApp & calls, paste the phone number ID, the WABA ID, the token and
     the app secret;
   - paste the callback URL and verify token into the Meta app's WhatsApp webhook and
     subscribe to `messages`;
   - get templates approved in WhatsApp Manager.
8. **Connect Zoho Voice:** create a Self Client at api-console.zoho.in, then paste the
   client id, the secret and a 10-minute code in the same page.

## Pending — code / not yet verified
- **Signed-in screens not clicked through in a browser:**
  - Leads reports
  - Workbook import
  - Sharing
  - Mail settings
  - The new forms editor
  - WhatsApp & calls settings, WhatsApp inbox, lead chat, bulk WhatsApp (in-memory API
    tests pass; Meta and Zoho were simulated, not called for real)

  They compile and their APIs passed in-memory tests; check them live after deploy.
- **Connected workbook sync** adds new rows only. Edits to existing students in the sheet
  (for example a changed status) are not applied to their leads.
- **Gmail limits:** about 500 emails a day (2,000 on Google Workspace); for bulk mail use a
  provider.
- Older notes and ideas: `docs/ROADMAP.md`, `docs/REVIEW_2026-09-29.md`,
  `docs/SHARED_SERVICES_STATUS.md`.
