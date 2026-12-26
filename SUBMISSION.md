# NimbusLab — Submission & Evaluation Template

Fill in the remaining bracketed fields (`[Your Roll Number]`, `[Frontend URL]`, `[Demo Video]`) before final submission.

## 1. Form Fields
- **Project Title:** NimbusLab — Mini IaaS Cloud Console
- **Student Name:** `[Your Name]`
- **Roll Number:** `[Your Roll Number]`
- **Personal Variant (`RR`):** `[Last 2 Digits of Roll Number]` *(currently configured to default `42` on Render)*
- **Problem Selected:** Problem 1 — NimbusLab (Mini IaaS Console)
- **Live Backend API URL (Render):** `https://cloud-project-ysa0.onrender.com`
- **Live Frontend URL (Vercel / Netlify):** `[Paste your deployed frontend URL]`
- **GitHub Repository URL:** `https://github.com/nikhilgupta9555/cloud_project`
- **Demo Video / Walkthrough (optional):** `[Link]`

## 2. Demo Credentials
| Role | Email | Password |
| :--- | :--- | :--- |
| **Cloud Admin** | `admin@nimbuslab.local` | `NmbLab!Adm#26xQ` |
| **ABES Robotics Club (Tenant)** | `robotics@abes.edu` | `NmbLab!Tnt#26kR` |
| **ABES AI & ML Lab (Tenant)** | `aiml@abes.edu` | `NmbLab!Tnt#26kR` |
| **ABES Dev Club (Tenant)** | `devclub@abes.edu` | `NmbLab!Tnt#26kR` |

## 3. Must-Have Checklist
- [x] Simulated physical server pool with capacity tracking (`vCPU`, `RAM`, `SSD`, zones, overcommit)
- [x] VM placement scheduler with 4 strategies (`best-fit`, `first-fit`, `least-loaded`, `spread`) & trace output
- [x] Full VM lifecycle management (`RUNNING`, `PAUSED`, `STOPPED`, `TERMINATED`) with validated transitions
- [x] Live VM migration between hosts with downtime/RAM/fee accounting
- [x] Multi-tenant isolation with role-based auth (`admin` vs `tenant`) & enforced hard quotas
- [x] Immutable append-only `event_log` enforced by SQLite triggers
- [x] Measured-service billing computed purely by replaying `event_log`
- [x] Roll-number variant (`RR`) parameterization

## 4. Bonus Features Implemented
- [x] SHA-256 cryptographic hash chain verification on the immutable event log (`/api/events/verify`)
- [x] Host maintenance mode with automatic one-click VM draining/evacuation
- [x] Cluster rebalance (`balance` and `consolidate` bin-packing modes)
- [x] Vertical VM scaling (`resize`) & persistent disk retention billing when stopped
- [x] Elastic burst host auto-scaling + traffic spike simulator
- [x] Horizontal VM Auto-Scaling Groups (ASG)
- [x] Metered VM snapshots
- [x] Virtual clock acceleration (`+1h` / `+6h` / `+24h`) for instant billing demos
- [x] CSV export for both tenant invoices and event audit logs
- [x] Responsive dark/light console UI with dependency-free SVG visualizations

## 5. Evaluation & Viva Talking Points
1. **Why is billing event-sourced?** Storing mutable totals drifts after migrations, resizes, or restarts. Replaying the immutable `event_log` makes every invoice auditable, deterministic, and tamper-evident via SQLite triggers and the SHA-256 hash chain.
2. **How is multi-tenancy enforced?** Every authenticated request extracts the tenant ID from the HMAC-SHA256 signed token. The backend verifies ownership on every read/write/migrate/resize route and returns `403 Forbidden` for cross-tenant access.
3. **Why does a `STOPPED` VM still incur disk charges?** Stopping releases vCPU/RAM back to the physical host pool, but the virtual disk persists on SSD storage — matching real cloud providers (AWS EBS / GCP Persistent Disk).
4. **How does elasticity work?** When cluster peak utilization crosses `scaleOutThresholdPct`, the auto-scaler provisions an elastic burst host (`HOST_SCALED_OUT`). When load drops below `scaleInThresholdPct` and a burst host is empty, it retires it (`HOST_SCALED_IN`).
5. **Why separate `frontend/` and `backend/`?** Follows decoupled cloud architecture: the static SPA deploys on a global CDN (Vercel/Netlify) while the stateful REST API + SQLite runs independently on Render.
