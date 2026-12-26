# NimbusLab — Submission & Evaluation Template

Fill in the bracketed fields before submitting.

## 1. Form Fields
- **Project Title:** NimbusLab — Mini IaaS Cloud Console
- **Student Name:** `[Your Name]`
- **Roll Number:** `[Your Roll Number]`
- **Personal Variant (`RR`):** `[Last 2 Digits of Roll Number]`
- **Problem Selected:** Problem 1 — NimbusLab (Mini IaaS Console)
- **Live Deployed URL:** `[https://your-app.onrender.com]`
- **GitHub Repository URL:** `[https://github.com/your-user/nimbuslab]`
- **Demo Video / Walkthrough (optional):** `[Link]`

## 2. Must-Have Checklist
- [x] Simulated physical server pool with capacity tracking (`vCPU`, `RAM`, `SSD`, zones, overcommit)
- [x] VM placement scheduler with 4 strategies (`best-fit`, `first-fit`, `least-loaded`, `spread`) & trace output
- [x] Full VM lifecycle management (`RUNNING`, `PAUSED`, `STOPPED`, `TERMINATED`) with validated transitions
- [x] Live VM migration between hosts with downtime/RAM/fee accounting
- [x] Multi-tenant isolation with role-based auth (`admin` vs `tenant`) & enforced hard quotas
- [x] Immutable append-only `event_log` enforced by SQLite triggers
- [x] Measured-service billing computed purely by replaying `event_log`
- [x] Roll-number variant (`RR`) parameterization

## 3. Bonus Features Implemented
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
