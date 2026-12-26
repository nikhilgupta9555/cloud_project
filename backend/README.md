# NimbusLab — Backend API (`backend/`)

Standalone **REST API service** for the NimbusLab Mini IaaS Cloud Console.
Zero external npm dependencies — built purely with Node.js 22+ (`node:http`, `node:sqlite`, `node:crypto`).

## Run Locally

```bash
cd backend
npm start          # http://localhost:3000
npm run dev        # auto-reload on file changes
npm test           # runs automated end-to-end API & billing suite
npm run reset      # resets SQLite DB and re-seeds cluster
```

## Environment Variables

Copy `.env.example` or set directly in your shell / hosting provider:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP server port |
| `ROLL_SUFFIX` | `42` | Last 2 digits of student roll number (`00`–`99`) |
| `CORS_ORIGIN` | `*` | Allowed frontend origin (e.g. `https://your-app.vercel.app`) |
| `TOKEN_SECRET` | dev secret | HMAC-SHA256 signing key for stateless auth tokens |
| `DB_PATH` | `./data/nimbuslab.db` | SQLite database file path |

## Key Modules

- `server.js` — Standalone HTTP API entry point (returns JSON info on `/`)
- `api.js` — REST route handlers, RBAC tenant isolation, transactions, CSV exports
- `db.js` — `node:sqlite` schema, immutable `event_log` triggers, SHA-256 hash chain
- `auth.js` — Salted `scrypt` password hashing + HMAC-SHA256 tokens
- `scheduler.js` — `best-fit`, `first-fit`, `least-loaded`, and `spread` VM placement
- `billing.js` — Pure event-sourced billing replay engine
- `elasticity.js` — Auto-scaling host pool & VM ASG engine
- `variant.js` — Roll-number variant (`RR`) parameter calculator
- `test.js` — Automated API, isolation, migration, elasticity & billing tests

## Free-Tier Deploy (Render)

1. Connect your repo to Render with **Root Directory:** `backend`.
2. Build Command: `echo ok` · Start Command: `node server.js`.
3. Health Check Path: `/api/health`.
4. Copy the deployed URL (e.g. `https://nimbuslab-backend.onrender.com`) into `frontend/config.js`.
