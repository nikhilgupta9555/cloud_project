# NimbusLab — Mini IaaS Cloud Console

A full-stack **Infrastructure-as-a-Service (IaaS)** console simulating a multi-tenant cloud datacenter with smart VM placement scheduling, full lifecycle management, live migration, elastic auto-scaling, and **pure event-sourced measured billing** backed by an immutable SHA-256 hash-chained SQLite ledger.

Built with **zero external npm dependencies** on **Node.js 22+** (`node:http`, `node:sqlite`, `node:crypto`) and a modular ES-module SPA frontend.

---

## Cloud Concepts Demonstrated

| Concept | How NimbusLab Implements It |
| --- | --- |
| **Virtualization** | Simulated VMs with flavors (`nano` → `xlarge`), custom vCPU/RAM/SSD, OS images, snapshots, and private IPs. |
| **Resource Pooling** | Physical host pool (`host-01`..`host-N`) across Availability Zones (`az-a`, `az-b`) with configurable CPU overcommit (`1.0×`, `1.25×`, `1.5×`). |
| **Multi-Tenancy & RBAC** | Stateless HMAC-SHA256 bearer auth, salted `scrypt` passwords, strict server-side tenant isolation, and atomic quota enforcement. |
| **IaaS Control Plane** | Validated VM lifecycle FSM (`RUNNING ⇄ PAUSED`, `RUNNING ⇄ STOPPED`, `→ TERMINATED`), vertical resize, live migration, and host maintenance draining. |
| **Measured Service** | Immutable append-only `event_log` enforced by SQLite `BEFORE UPDATE/DELETE` triggers + SHA-256 hash chain. Billing is computed **exclusively** by replaying events. |
| **Elasticity** | Automatic burst host scale-out/in policies, traffic spike simulator, and horizontal VM Auto-Scaling Groups (ASG). |

---

## Separated Folder Structure

`backend/` and `frontend/` are **completely independent, standalone runnable projects** (each with its own `package.json`, `.env.example`, `README.md`, `server.js`, and deployment config):

```text
cloud_project/
├── backend/                 # Standalone REST API Server (default http://localhost:3000)
│   ├── package.json
│   ├── .env.example
│   ├── render.yaml
│   ├── README.md
│   ├── server.js            # Pure API server (no frontend coupling)
│   ├── api.js               # REST routes, RBAC, transactions, CSV exports
│   ├── db.js                # node:sqlite schema, immutable event_log, SHA-256 chain
│   ├── auth.js              # scrypt + HMAC-SHA256 stateless auth
│   ├── variant.js           # Roll-number variant (RR) generator
│   ├── scheduler.js         # best-fit / first-fit / least-loaded / spread
│   ├── billing.js           # Pure event-sourced billing replay engine
│   ├── elasticity.js        # Auto-scaling burst hosts & ASG engine
│   └── test.js              # Automated verification suite
│
├── frontend/                # Standalone Web Console SPA (default http://localhost:5173)
│   ├── package.json
│   ├── .env.example
│   ├── vercel.json
│   ├── README.md
│   ├── server.js            # Standalone static server (serves /config.js dynamically)
│   ├── config.js            # Backend API_BASE URL config
│   ├── index.html
│   ├── styles.css
│   ├── api.js
│   ├── charts.js
│   └── app.js
│
├── package.json             # Convenience root scripts
├── render.yaml              # Render Blueprint pointing at rootDir: backend
└── SUBMISSION.md            # Evaluation checklist & form template
```

---

## Quick Start (Local — Two Terminals)

**Prerequisite:** Node.js `>= 22.5` (zero `npm install` needed!).

**Terminal 1 — Backend API (`:3000`):**
```bash
cd backend
npm start
```

**Terminal 2 — Frontend Console (`:5173`):**
```bash
cd frontend
npm start
```

Open **http://localhost:5173** in your browser.

To run tests or customize your roll-number suffix:
```powershell
# Automated end-to-end API, scheduler, isolation & billing test suite
node backend/test.js

# Start backend with your own last 2 digits of roll number (e.g. 73)
$env:ROLL_SUFFIX="73"; node backend/server.js
```

### Demo Accounts

| Role | Email | Password |
| --- | --- | --- |
| **Cloud Admin** | `admin@nimbuslab.local` | `NmbLab!Adm#26xQ` |
| **Tenant — ABES Robotics Club** | `robotics@abes.edu` | `NmbLab!Tnt#26kR` |
| **Tenant — ABES AI & ML Lab** | `aiml@abes.edu` | `NmbLab!Tnt#26kR` |
| **Tenant — ABES Dev Club** | `devclub@abes.edu` | `NmbLab!Tnt#26kR` |

---

## Roll-Number Personal Variant (`RR`)

Set `ROLL_SUFFIX=RR` (or use the **Tenants & Variant Studio** inside the console UI) to deterministically compute your personal parameters:

- **Base hosts**: `3 + (RR % 3)` (plus `2 + (RR % 2)` elastic burst hosts)
- **Host capacity**: `16 + (RR % 3) * 8` vCPU, `64 + (RR % 4) * 32` GB RAM, `500 + (RR % 3) * 250` GB SSD
- **CPU overcommit**: `[1.0, 1.25, 1.5][RR % 3]`
- **Default scheduler**: `['best-fit', 'first-fit', 'least-loaded', 'spread'][RR % 4]`
- **ABES Cloud Rate Card**: vCPU-hr, RAM GB-hr, SSD GB-hr, snapshot GB-hr, migration fee, and free-tier credit all derived from `RR`.

---

## Key REST API Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Health check & active `ROLL_SUFFIX` |
| `POST` | `/api/auth/login`, `/api/auth/register` | Authenticate or register new tenant |
| `GET` | `/api/overview` | Cluster summary, VM counts, billing snapshot, recent events |
| `GET/POST` | `/api/vms` | List VMs (tenant-scoped) / Launch VM via scheduler |
| `POST` | `/api/vms/preview` | Dry-run all 4 scheduling strategies + quota check |
| `POST` | `/api/vms/:id/{start,stop,pause,resume,terminate}` | Validated VM lifecycle transitions |
| `POST` | `/api/vms/:id/migrate` | Live migrate VM between hosts |
| `POST` | `/api/vms/:id/resize` | Vertical resize with quota & host headroom checks |
| `POST` | `/api/vms/:id/snapshots` | Create metered VM snapshot |
| `GET` | `/api/hosts` | Physical host pool with stacked VM usage |
| `POST` | `/api/hosts/scale-out` | Provision elastic burst host (Admin) |
| `POST` | `/api/hosts/:id/status` | Drain & enter maintenance mode / reactivate (Admin) |
| `POST` | `/api/hosts/rebalance` | Load balance or bin-pack consolidate cluster (Admin) |
| `GET/PUT` | `/api/elasticity`, `/api/elasticity/policy` | Telemetry & auto-scale thresholds |
| `POST` | `/api/elasticity/spike`, `/api/elasticity/evaluate` | Simulate traffic spike / run auto-scaler (Admin) |
| `POST` | `/api/asg`, `/api/asg/:id/simulate` | Create & load-test VM Auto-Scaling Group |
| `GET` | `/api/billing`, `/api/billing/export.csv` | Event-sourced invoices & CSV export |
| `POST` | `/api/clock/advance` | Advance virtual clock (`+1h`/`+6h`/`+24h`) to test metering (Admin) |
| `GET` | `/api/events`, `/api/events/verify`, `/api/events/export.csv` | Immutable event log, SHA-256 chain verification & CSV export |
| `POST` | `/api/cluster/reset` | Re-seed cluster with any roll-number suffix `RR` (Admin) |

---

## Zero-Cost Deployment (Separated Free-Tier Hosting)

### 1. Deploy Backend API (`backend/`) on Render
1. Push this repo to GitHub.
2. On [Render](https://render.com), create a **New Web Service** with **Root Directory:** `backend` (or use **New → Blueprint** with `render.yaml`).
3. Start Command: `node server.js` · Health Check Path: `/api/health`.
4. Set `ROLL_SUFFIX` to your last two roll-number digits and `CORS_ORIGIN` to your deployed frontend URL (or `*`).

> **Free-tier note:** Render free instances use ephemeral disk (`/tmp/nimbuslab.db`); on cold start, NimbusLab automatically seeds a clean cluster using your `ROLL_SUFFIX`.

### 2. Deploy Frontend Console (`frontend/`) on Vercel or Netlify
1. Import the same GitHub repo on [Vercel](https://vercel.com) or [Netlify](https://netlify.com) with **Root Directory:** `frontend`.
2. Framework Preset: **Other** (no build command needed; `frontend/vercel.json` handles SPA rewrites).
3. Set the fallback backend URL in `frontend/config.js` to your live Render URL (e.g. `https://nimbuslab-backend.onrender.com`).
