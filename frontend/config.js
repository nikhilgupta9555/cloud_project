/**
 * Frontend Runtime Configuration (used when deployed as static files on Vercel/Netlify/etc.).
 * When run via `frontend/server.js`, `/config.js` is served dynamically with process.env.API_BASE_URL.
 * Update the fallback URL below when deploying your frontend separately to production.
 */
if (!window.NIMBUSLAB_API_BASE) {
  window.NIMBUSLAB_API_BASE = 'https://cloud-project-ysa0.onrender.com';
}
