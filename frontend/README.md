# NimbusLab — Frontend Console (`frontend/`)

Standalone **Single-Page Cloud Console** built with semantic HTML, CSS custom properties, ES modules, and dependency-free SVG charts.

## Run Locally

```bash
cd frontend
npm start          # http://localhost:5173
```

Make sure the backend API is running in another terminal (`cd ../backend && npm start` on `http://localhost:3000`).

To point the frontend at a different backend URL:

```powershell
$env:API_BASE_URL="https://nimbuslab-backend.onrender.com"; npm start
```

## Files

- `index.html` — Console shell (loads `config.js` and `app.js`)
- `config.js` — Runtime backend URL configuration (`window.NIMBUSLAB_API_BASE`)
- `api.js` — REST client & CSV export helper
- `charts.js` — Dependency-free SVG donut gauges, stacked cost bars & host chart
- `app.js` — All 8 console views, modals, live scheduler preview & toasts
- `styles.css` — Dark / Light theme design system
- `server.js` — Zero-dependency standalone local dev server on port `5173`
- `vercel.json` — SPA rewrite config for zero-cost Vercel deployment

## Free-Tier Deploy (Vercel / Netlify)

1. Connect your repo with **Root Directory:** `frontend`.
2. Framework Preset: **Other** (no build step required).
3. Update `config.js` with your deployed backend URL (e.g. `https://nimbuslab-backend.onrender.com`).
