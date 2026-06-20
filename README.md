# PebbleDrive

Lightweight cloud storage system based on Cloudflare Workers + R2 + D1 + KV. File upload, download, sharing, and preview — zero server cost on Cloudflare's free tier.

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.4.0-green.svg)](https://github.com/qzov/pebble-drive/releases)

## Quick Deploy

The fastest way to deploy your own instance:

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/qzov/pebble-drive)

Or use GitHub Actions (recommended for full setup including Pages Functions):

1. Fork this repository
2. Add GitHub Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `TURNSTILE_SITE_KEY`
3. Run the "Deploy PebbleDrive" workflow from the Actions tab

After deploy, configure Worker Secrets:

```bash
cd backend
npx wrangler secret put AUTH_PASSWORD
npx wrangler secret put AUTH_TOKEN_SECRET
npx wrangler secret put TURNSTILE_SECRET_KEY
```

See [DEPLOY.md](DEPLOY.md) for complete deployment guide.

## Architecture

```text
Browser/Client
    |
    v
Cloudflare Pages (frontend SPA + Pages Functions proxy)
    |
    +-- /api/*    --> Pages Functions --> Backend Worker
    +-- /share/*  --> Pages Functions --> Backend Worker
    +-- /download/* --> Pages Functions --> Backend Worker
    +-- /*        --> Static assets

Backend Worker (on Workers)
    |-- R2   (file storage)
    |-- D1   (metadata: files, shares)
    |-- KV   (rate limiting)
```

- **Workers**: Edge computing, 100k free requests/day
- **R2**: Object storage, 10 GB free, zero egress fees
- **D1**: SQLite database, 5 GB free
- **KV**: Key-value store, 100k free reads/day

## Features

- Drag-and-drop file upload (single up to 100 MB, chunked up to 1 GB)
- Password-protected share links with download count limits
- Short link support for shared files
- Turnstile human verification on login
- Progressive rate limiting (login + upload + share password)
- PWA support for mobile installation
- Bilingual UI (Chinese / English)
- Dark/light theme with system auto-detection
- Markdown/code preview with syntax highlighting
- Pages Functions proxy (hides backend Worker URL)

## Upload Strategy

Conservative defaults optimized for Cloudflare Workers Free plan:

| Limit | Value | Reason |
| --- | --- | --- |
| Single file max | 100 MB | Workers Free request body limit |
| Chunked file max | 1 GB | Conservative; R2 supports 5 TiB |
| Chunk size | 10 MB | Safe within 128 MB Worker memory |
| Upload rate | 30/hour | Prevents KV write exhaustion |
| Storage quota | 10 GB | R2 Free storage limit |

All values are configurable via environment variables. See [DEPLOY.md](DEPLOY.md) for tuning guidance.

## Manual Install

```bash
git clone https://github.com/qzov/pebble-drive.git
cd pebble-drive

# Install dependencies
npm run install:all

# Run deployment wizard
npm run deploy
```

The wizard offers three presets: Personal, Small Team, and Enterprise.

### Pre-deployment Check

```bash
npm run check
```

Verifies Node.js, Wrangler CLI, Cloudflare login, and configuration.

## Upgrade

```bash
npm run upgrade
```

Auto-backs up configuration, pulls latest code, restores settings. Manual rollback supported via git.

## Configuration

All settings via environment variables in `backend/wrangler.toml` or Cloudflare Dashboard:

| Variable | Default | Description |
| --- | --- | --- |
| `MAX_FILE_SIZE_MB` | `100` | Max single upload size (MB) |
| `STORAGE_QUOTA_GB` | `10` | Total storage quota (GB) |
| `BLOCKED_EXTENSIONS` | `.exe,.sh,.bat,...` | Blocked file extensions |
| `UPLOAD_RATE_LIMIT` | `30` | Max uploads per window |
| `UPLOAD_RATE_WINDOW` | `3600` | Rate limit window (seconds) |
| `SHARE_DOMAIN` | (optional) | Custom share link domain |
| `SHORT_DOMAIN` | (optional) | Short link domain |

Secrets (set via `wrangler secret put`):

| Secret | Description |
| --- | --- |
| `AUTH_PASSWORD` | Admin login password |
| `AUTH_TOKEN_SECRET` | JWT signing key (32+ random chars) |
| `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile secret key |

## STRM File Format (for Emby/Jellyfin)

For media server integration, see companion project [Fantastic-Probe](https://github.com/qzov/fantastic-probe) which generates `.iso.strm` compatible media info.

## Logging

Cloudflare Workers logs are available via:

```bash
cd backend
npx wrangler tail
```

Or in the Cloudflare Dashboard under Workers > pebble-drive > Logs.

## Database

D1 schema is auto-initialized on first request. SQL files in `backend/migrations/`:

- `schema.sql` — Core tables (files, shares)
- `migrate_shares.sql` — Share link migration

Manual schema application:

```bash
cd backend
npx wrangler d1 execute pebble-drive-db --remote --file=./migrations/schema.sql
```

## Troubleshooting

### Upload fails with 413

File exceeds the configured `MAX_FILE_SIZE_MB`. For files over 100 MB:
- Enable chunked upload (handled automatically by the frontend)
- Increase `MAX_FILE_SIZE_MB` only if on a paid Cloudflare plan

### Share link shows "expired"

- Verify `SHARE_DOMAIN` is set correctly in `frontend/wrangler.toml`
- Check that Pages Functions were deployed (`dist/_functions/` exists)
- Clear browser cache or add `?_t=xxx` parameter

### Storage quota exceeded

- Increase `STORAGE_QUOTA_GB` in backend wrangler.toml
- Delete unused files via the web UI
- R2 Free tier provides 10 GB; upgrade for more

### Login fails / rate limited

- Wait for the penalty period to expire (shown in error message)
- The progressive system: 3 failures → 1 min lock, 6 → 5 min, 10 → 30 min
- Successful login resets all counters

### Backend Worker URL exposed

This is prevented by Pages Functions proxy. Verify:
1. `frontend/functions/api/[[path]].js` is deployed
2. `BACKEND_URL` is set in Pages Functions environment
3. All API calls go through `/api/*` (not directly to worker URL)

## File Structure

```text
pebble-drive/
├── backend/              # Cloudflare Worker
│   ├── src/
│   │   ├── index.js          # Entry point
│   │   ├── routes.js         # API routing
│   │   ├── handlers/         # Request handlers (11 files)
│   │   ├── middleware/       # Auth, CORS, error, cache
│   │   ├── services/         # Config, DB, R2, rate limit
│   │   └── utils/            # DB init, ID gen, tokens
│   └── migrations/           # D1 schema files
├── frontend/             # Cloudflare Pages
│   ├── public/
│   │   ├── index.html        # SPA entry point
│   │   └── js/app.js         # Main application (~3000 lines)
│   ├── functions/            # Pages Functions proxy
│   │   ├── _shared/          # Shared proxy utilities
│   │   ├── api/              # API proxy
│   │   ├── download/         # Download proxy (cache-busting)
│   │   └── share/            # Share proxy (cache-busting)
│   └── src/                  # ES modules (utilities)
├── scripts/              # CLI tools
│   ├── check.js              # Pre-deployment checks
│   ├── deploy.js             # Interactive deployment wizard
│   └── upgrade.js            # Auto-upgrade with backup
├── wrangler.jsonc        # All-in-one deploy config
└── package.json
```

## Security

- JWT authentication with HS256 + 7-day expiry + unique token IDs
- SHA-256 salted password hashing for share passwords
- XSS protection (HTML escaping, Markdown sanitization)
- HTTP header injection prevention (Content-Disposition sanitization)
- Request header filtering in API proxy (whitelist-based forwarding)
- Progressive rate limiting with fail-closed on KV errors
- Turnstile captcha on login
- No stack traces leaked to clients
- SQL injection prevention (parameterized queries)

See [CHANGELOG.md](CHANGELOG.md) for security fix details in v1.4.0.

## License

MIT — see [LICENSE](LICENSE) for details.
