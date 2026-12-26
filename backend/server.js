/**
 * NimbusLab Backend — Standalone REST API Server.
 * Pure API service (decoupled from frontend). Runs independently on PORT (default 3000).
 * Zero external dependencies — runs directly on Node.js 22+.
 */
import http from 'node:http';
import { getDb, getVariantFromDb } from './db.js';
import { handleApiRequest } from './api.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

// Initialize SQLite database & seed if empty before listening
const db = getDb();

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (urlObj.pathname.startsWith('/api/')) {
    handleApiRequest(req, res, urlObj);
    return;
  }

  // Root metadata response for pure API service
  if (urlObj.pathname === '/' || urlObj.pathname === '/health') {
    const variant = getVariantFromDb(db);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*',
    });
    res.end(
      JSON.stringify({
        service: 'NimbusLab Backend API',
        status: 'ok',
        rollSuffix: variant.rollSuffixLabel,
        health: '/api/health',
        docs: '/api/meta',
        note: 'Frontend runs independently in the ../frontend folder (default http://localhost:5173).',
      }, null, 2)
    );
    return;
  }

  res.writeHead(404, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': process.env.CORS_ORIGIN || '*',
  });
  res.end(JSON.stringify({ error: `API route not found: ${req.method} ${urlObj.pathname}` }));
});

server.listen(PORT, HOST, () => {
  const variant = getVariantFromDb(db);
  console.log(`\n  NimbusLab Backend API running at http://localhost:${PORT}`);
  console.log(`  Health: http://localhost:${PORT}/api/health`);
  console.log(`  Roll-Number Variant RR=${variant.rollSuffixLabel} | Hosts=${variant.cluster.baseHostCount} | Default Scheduler=${variant.cluster.defaultScheduler}`);
  console.log(`  Demo Admin: admin@nimbuslab.local / NmbLab!Adm#26xQ`);
  console.log(`  Demo Tenant: robotics@abes.edu / NmbLab!Tnt#26kR\n`);
});

process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
