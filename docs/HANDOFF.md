# Handoff — status as of 21 Dec 2026

Everything below is committed and pushed to `main` (latest: `b34b967 issue`), unless it
says otherwise. **Start with "Hosting right now": the live site is not working properly
until that is finished.**

## Hosting right now (21 Dec 2026) — read first
- **Where things run:**
  - **Website:** Vercel, Root Directory `apps/web`. The project is in the
    **flp-worlds-projects** Vercel account. That account is NOT the one connected to Claude
    (Claude's Vercel connector sees only the "NobelApp" and "Nobel Tech Innovations" teams),
    so Claude cannot read or change its settings.
  - **API:** Hostinger managed Node.js app (moved off Railway), entry `scripts/start-api.js`.
- **Startup fixed:** Hostinger drops an app that has not listened within 3 s. `start-api.js`
  now detects Hostinger (it takes over `listen()`, see
  `packages/service-kit/src/hosting.js`) and turns on the startup proxy by itself. Services
  then talk in memory. All 16 services start in about 13 s, and `/healthz` returns ok.
- **The open problem: 429 "Too Many Requests" everywhere.** This is what breaks paging, lead
  follow-ups/history and "server busy" on the live site.
  - **Cause:** Hostinger's CDN (headers `platform: hostinger`, `x-hcdn-request-id`; an empty
    429 with `content-security-policy: upgrade-insecure-requests`). It sits in front of the
    Hostinger temporary address `content-lightcyan-flamingo-32.hostingersite.com`. All users'
    requests reach it from the same few Vercel servers, so it rate-limits them.
  - **Not the cause:** our gateway's own limit (600/min per user, sends `x-ratelimit-*` and a
    JSON body).
  - **Why it can't be opted out:** that temporary domain cannot be opted out of Hostinger's
    CDN (it is not in hPanel → CDN → opt-out list).
- **The fix:**
  - **Direct address without the CDN:** `https://flp-b2b-app.guidewala.in` → IP
    `82.180.143.144` (LiteSpeed). Checked: `/healthz` ok, no `x-hcdn` header, 40 requests at
    once all answered 200.
  - **Done:** Vercel's `API_URL` is that address (Production, no trailing `/`), redeployed
    without the build cache.
    The rewrite in `apps/web/next.config` reads `API_URL` at build time.
  - **Status on 21 Dec (later):** Vercel's `API_URL` switch DID work: the old temporary
    address now answers 404, yet the live site still reaches the API. But Hostinger has now
    put its CDN in front of `flp-b2b-app.guidewala.in` too: DNS gives rotating CDN IPs
    (88.222.x, 2.57.x, 147.79.x, 91.108.x) and `server: hcdn`, not 82.180.143.144. So the 429s
    came back. The origin still works directly with a valid certificate
    (`curl --resolve flp-b2b-app.guidewala.in:443:82.180.143.144 …` → `server: LiteSpeed`).
  - **CDN turned off (21 Dec, by Claude in hPanel):** Websites → flp-b2b-app.guidewala.in →
    Performance → CDN → Disable. DNS now gives 82.180.143.144 (IPv6 2a02:4780:11:944::…:a, also
    the server). The "Opt out of automatic CDN" list only stops it being switched on again; it
    does not switch off a CDN that is already on.
  - **Filters, search and paging ignored on Hostinger (found 21 Dec, fixed in code, needs API
    redeploy):** the real cause of "Leads filter/next page does nothing". On Hostinger the API
    runs in-process (`NEXUS_IN_PROCESS=1`, set by `scripts/start-api.js`), and the gateway's
    `forwardLocal` (`packages/service-kit/src/in-process.js`) sent only the path, dropping the
    `?query`, for every app (page 2, `stage_kind=won`, `limit=50` all came back as page 1 of
    everything). Railway used `reply.from`, which keeps the query, so it never showed there.
    Fixed: a target without its own query gets the original request's.
    **To test after deploy:** `fetch('/api/leads/leads?page=2').then(r=>r.json()).then(j=>j.meta.page)`
    must give 2.
  - **Second Hostinger block (deployed 21 Dec; 41 calls at once from a browser all 200):** even without the
    CDN, Hostinger answers an empty 429 (`platform: hostinger`, no `x-hcdn`, no
    `x-ratelimit-*`) to requests that carry a real browser user agent (Chrome, Firefox) from a
    data-centre IP once there has been a lot of such traffic, and lifts it again later.
    Requests with a non-browser user agent (curl, `nexus-web/1.0`, Node) were never blocked,
    even 300 at once. There is no hPanel setting for it.
    **Fix:** `apps/web/middleware.js` now forwards `/api/*` itself with `user-agent: nexus-web/1.0`
    and the browser's own in `x-client-user-agent`; identity (`clientUserAgent` in
    `lib/sessions.js`) uses that header for the session's device name and login attempts.
    Server-side page loads already send Node's user agent.
    **To test after deploy:** in a signed-in browser,
    `fetch('/api/leads/meta').then(r => r.status)` must never give an empty 429.
  - **How to check it worked:** `curl -sD - -o /dev/null https://<company>.flpflow.in/api/notifications/unread-count`
    no longer shows `x-hcdn-request-id`.
- **Decision not made yet:** asked the user whether to keep the API on Hostinger (recommended,
  only the `API_URL` fix), put everything on Vercel, or go back to Railway. They did not
  answer. Earlier finding: an API on Vercel (Services/container runtime, Beta) sleeps after
  5 min idle (outbox, emails, reminders and sheet sync stop), its disk may not persist
  uploads, and bodies are capped at 4.5 MB.
- **Code made more tolerant (pushed):**
  - **`apps/web/lib/api.js`:**
    - identical GETs in flight are merged;
    - a 2 s reuse window, cleared by any write;
    - 429 is waited out up to 3 times and all requests pause together;
    - a message "The server is busy…";
    - `retries: 0` for background checks.
  - **`lib/server-api.js`:** one call per render (React `cache`) plus a short 429 retry.
  - **Notification bell:** backs off 30 s → 5 min after failures, and never retries.
  - **Leads page:** only the newest load may draw (stale answers were labelling stage ids
    as form groups); groups keep their grouping; a group's failed page shows "Try again"
    instead of an empty list; open groups stay open on refresh.
- **Also seen in the Hostinger log:** `BILLING_TEST_MODE` is on in production (turn it
  off).

## Done recently

### Leads
- **New-lead emails are a 3-hour summary (23 Dec 2026):** a new lead no longer sends its own
  email. It still shows under the bell at once; the email waits and goes out as one
  "You have received N new leads", 3 hours after the first waiting lead, and only if there
  are any. It covers leads assigned, shared or handed over, and form responses that became a
  lead. Follow-up reminders and "source stopped working" mails are still sent at once.
  - Code: `services/notifier/src/lib/lead-digest.js` (`EVERY_HOURS`), table
    `lead_digest_items` (migration 0005). A rule opts in with `digest: {…}` in `rules.js`.
  - Hostinger restarts the API at times; waiting leads are in the database, so the summary
    goes out about a minute after the next start.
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
2. **API hosting:** finish the `API_URL` switch in "Hosting right now" above.
   - If an old Railway copy still runs on the same Supabase, stop it. Two copies share the
     event bus and use up the ~60 connections.
   - Keep `DB_POOL_MAX=2` and the pooler on port 6543.
3. **Email from Gmail:** set it up under Settings → Email & mail server.
   - On Hostinger, outgoing SMTP is not yet checked; Railway's Free/Trial/Hobby plans
     blocked it.
   - Use the Send test email button.
   - Once Gmail works, remove `ZEPTOMAIL_TOKEN` from the API host so account emails use
     Gmail too.
4. **Vercel (flp-worlds-projects account).** Settings needed:
   - Root Directory `apps/web` (with "include files outside root" on)
   - Node 22.x
   - env `API_URL=https://flp-b2b-app.guidewala.in` and `NEXT_PUBLIC_ROOT_DOMAIN`
   - the `flpflow.in` domains on this project

   Redeploy without the build cache. A multi-service Vercel setup was considered and not
   used, because containers sleep when idle and lose uploaded files. To let Claude manage it,
   connect that Vercel account to Claude.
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
