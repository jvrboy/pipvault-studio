# PipVault Studio

Personal forex bot repository & testing lab — a production single-page app with a real
backend: bot file vault with version archive, a deterministic Monte-Carlo backtest engine,
CSV trade-log import, bot comparison, .set preset storage, a position-size calculator and
full JSON backup/restore.

**Live:** https://pipvault-studio.vercel.app

## What is real

- **Bot Vault** — every bot (`.mq4/.mq5/.ex4/.ex5/.py/.cs/.pine/.set`, or pasted source)
  is stored server-side in Supabase Postgres, scoped to a private per-browser device id.
  Compiled binaries are kept as base64 data URLs for byte-for-byte downloads. Full text
  search, platform/strategy/status filters, grid & table views, starring, inspector with
  the archived version history.
- **Backtest Lab** — a server-side, **seeded** Monte-Carlo simulation engine: the same
  seed always reproduces the same run. Optional 1–50 run bands (P5/P50/P95 equity
  percentiles, profitable-run ratio). Every run is saved to the vault history and can be
  attached to a bot's headline metrics. Real MT4/MT5/cTrader CSV trade logs can be imported
  and visualized instead.
- **Compare Bots** — up to 4 bots side-by-side: metric matrix + normalized equity curves
  built from each bot's latest **saved** backtest (no fake curves anywhere).
- **Presets & Risk Calc** — .set parameter presets stored per vault; exact lot sizing,
  risk amount and R:R table (also exposed as a server endpoint).
- **Backup & Settings** — one-click full JSON export (bots + versions + presets +
  backtests + activity) and restore; honest vault wipe with confirm.
- **Honest states** — the app never invents data. Backend unreachable → visible offline
  banner + clearly-labeled read-only cache. No sample/demo bots exist.

## Backend (single Vercel serverless function — `api/fn.js`)

Every `/api/*` request routes to one function. Supabase Postgres via `pg` (tables prefixed
`pipv_` — see `sql/001_schema.sql`), RLS enabled with no policies (server connects as the
DB owner and enforces device scoping itself). Parameterized SQL only.

Identity: each browser generates a device id (sent as `x-device-id`). The owner control
plane (Nexus Terminal) authenticates with `x-admin-token` (env `ADMIN_TOKEN`) and can act
on any vault via `?device=`.

### API surface

| Endpoint | What it does |
|---|---|
| `GET  /api/health` | backend health + bot count |
| `GET  /api/v1/stats` | vault KPIs (totals, platform mix, best PF, storage) |
| `GET  /api/v1/bots` | list bots (metadata only) |
| `POST /api/v1/bots` | create bot `{name, version, platform, strategy, pairs, timeframe, status, risk, tags, notes, filename, content}` |
| `GET  /api/v1/bots/{id}` | bot detail + version archive + test history |
| `PATCH /api/v1/bots/{id}` | update metadata / star / metrics |
| `DELETE /api/v1/bots/{id}` | delete bot + versions |
| `POST /api/v1/bots/{id}/versions` | add a version (updates the current file) |
| `GET  /api/v1/bots/{id}/download` | current file download |
| `GET  /api/v1/bots/{id}/versions/{vid}/download` | archived version download |
| `POST /api/v1/backtest` | run seeded Monte-Carlo simulation (multi-run bands) |
| `POST /api/v1/backtests/import` | import a real CSV trade log |
| `GET  /api/v1/backtests` · `/{id}` · `?bot=` | saved run history |
| `GET  /api/v1/backtests/latest?bots=` | latest run per bot (max 4, for comparisons) |
| `POST /api/v1/risk` | position size calculator |
| `GET  /api/v1/activity` | recent vault actions |
| `GET/POST /api/v1/presets`, `DELETE /api/v1/presets/{id}` | .set presets |
| `GET  /api/v1/export` | full vault backup JSON |
| `POST /api/v1/restore` | restore from a backup |
| `DELETE /api/v1/vault` | wipe the vault (danger zone) |
| `GET  /api/v1/openapi.json` · `/api/v1/llms.txt` | machine-readable API docs |
| `POST /api/contact` | contact form |

The full OpenAPI 3.1 spec is served live at `/api/v1/openapi.json`.

## Frontend

Vanilla single page app: precompiled Tailwind CSS (`assets/pipvault.css`, built with
tailwindcss 3.4.17 — classes in `index.html` are the source of truth), Chart.js 4.4.1 and
lucide 0.460 vendored locally under `vendor/` (no runtime CDN dependencies except Google
Fonts). Dark/light theme, mobile sidebar, toasts, honest loading/error states.

Rebuild the CSS after editing classes in `index.html`:

```sh
cd /tmp/twbuild            # any dir with tailwindcss@3.4.17 installed
npx tailwindcss -i input.css -o <repo>/assets/pipvault.css --minify
```

## Deploy

Vercel project: `pipvault` (static assets at the repo root + the single function in
`api/fn.js`). `vercel.json` rewrites `/api/*` → the function and sets the security
headers (including `frame-ancestors` for embedding in Justin's Desktop).

Required env vars (project settings):

| Variable | Purpose |
|---|---|
| `SUPABASE_DB_URL` | Postgres pooler connection string |
| `APP_NAME` | app slug (`pipvault`) |
| `ADMIN_TOKEN` | owner control-plane token (Nexus Terminal bridge) |

Apply `sql/001_schema.sql` once (creates the `pipv_` tables).

## Run locally

```sh
npm install
npm start          # http://localhost:3000 — static server + api/fn.js (needs SUPABASE_DB_URL)
```

## Validate

```sh
npm test           # 34 tests: routing, validation, engine determinism, CSV import,
                   # admin scope, downloads, backup/restore, contact — all on a mocked pg pool
npm run check      # syntax check + full suite
```

## License / attribution

Chart.js (MIT) and lucide (ISC) are vendored under `vendor/` with their licenses intact.
Market simulations are for prototyping/education — not financial advice.
