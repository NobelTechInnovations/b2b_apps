# Nexus — project notes for Claude

Read this first. It is loaded automatically in every Claude Code session opened in
this folder, on any Claude account. Status and to-do list: `docs/HANDOFF.md`.

## The product
Nexus is a multi-tenant B2B SaaS for Indian small businesses (owner: Kartik,
FLP Worldwide is the first workspace). Apps: Leads, CRM, Tasks/Boards, HR,
Payroll, Invoicing, Documents, Helpdesk, Surveys & Forms, ERP, AI/MCP, and more.
Architecture: `docs/ARCHITECTURE.md`. Deployment: `docs/DEPLOYMENT.md`.

- **Monorepo (pnpm):** `apps/web` (Next.js 15, Tailwind 4), `services/*`
  (Fastify services: gateway, identity, tenancy, crm, notifier, tasks, …),
  `packages/*` (service-kit, db-kit, contracts).
- **Database:** Supabase Postgres, one schema per service. Each service has
  `migrations/NNNN_name.sql`, applied in order on start (forward only, never edit an applied one).
- **Event bus:** Postgres outbox + `pg-bus` (e.g. `EVENTS.LEAD_ASSIGNED` → notifier emails).
- **Leads app lives in the CRM service** (`services/crm/src/routes/leads-*.js`, `lib/lead-*.js`).
  Forms: `services/crm/src/routes/forms.js`. Email: `services/notifier`.
- **Production:** web on **Vercel** (Root Directory `apps/web`, Node 22, env
  `API_URL`, `NEXT_PUBLIC_ROOT_DOMAIN`). API on **Hostinger** managed Node.js since
  Dec 2026 (before that Railway, from the root `Dockerfile`), all services in one
  process (`scripts/start-api.js`, single mode, `DB_POOL_MAX=2` because Supabase allows
  ~60 connections). `API_URL` must be the direct domain `https://flp-b2b-app.guidewala.in`,
  never the `*.hostingersite.com` address: Hostinger's CDN in front of that one
  rate-limits Vercel with empty 429s. See "Hosting right now" in `docs/HANDOFF.md`.
- The browser calls `/api/*` on the same origin; `apps/web/next.config` rewrites it to `API_URL`.

## How the user works
- Messages are short and full of typos; they ask for whole feature sets and expect them
  built end to end, tested, and explained simply (they are not a developer).
- They say "push code" when they want a commit + push to `main` (they deploy from `main`).
  Do not commit or push unless asked.
- Keep terminal output short ("dont run extra long text logs").
- Plain language in replies; no jargon.

## Rules (important)
- **Never** put secrets in chat replies, commits or docs. Secrets live only in the
  gitignored `.env*` files and in Railway/Vercel settings. Several secrets were pasted
  in chat before and must be rotated (see HANDOFF).
- **Local `.env` points at the LIVE Supabase database.** Do not run the local API stack,
  migrations or `node --test tests/*` against it. Test with an in-memory database instead (below).
- Do not delete workspace/test data in the live database; the user does that.
- Do not change Railway or Vercel settings without the user's explicit OK.
- Employees see only Tasks/Boards by default; owners share other apps per person.
  New apps and screens must respect per-person app access (gateway `memberApps`).
- Do not weaken password policy, auth, or permission checks.

## How to test without touching the live database
`@electric-sql/pglite` (root devDependency) runs Postgres in memory:
1. `new PGlite()`, `CREATE SCHEMA nexus_crm; SET search_path TO nexus_crm;`, then run every
   file in `services/<svc>/migrations` in order.
2. Wrap it as `db` (`query/rows/one/transaction`, with `emit` in transactions).
3. Build a bare Fastify app, `app.decorate('db', db)`, `decorate('config', …)` and a
   `loadContext` that sets `request.ctx = { orgId, userId, can, hasApp, assert }`.
4. Register the route module and use `app.inject(...)`. Stub `globalThis.fetch` for
   the people directory (`/members-with/`, `/users/lookup`).
Keep such scripts in the session scratchpad, not in the repo.

For public pages (e.g. `/f/<token>`), run the web app with `API_URL` pointing at a tiny
mock API and look at it in the browser pane. Signed-in screens need a real session,
so check them with `pnpm --filter @nexus/web build` (compiles) plus lint.

## Checks before saying "done"
- Lint: `./node_modules/.bin/eslint <paths>` (calling `pnpm -s eslint` may trigger a reinstall).
- Web build: `cd apps/web && pnpm -s build` (output goes to the gitignored `.next-build`).
- Remove any stray build or preview folders you created.
