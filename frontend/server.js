/**
 * NimbusLab Frontend — Standalone Static Dev Server.
 * Serves the SPA independently on PORT (default 5173) and connects to the backend API
 * via config.js (defaults to https://cloud-project-ysa0.onrender.com in local development).
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5173);
const HOST = process.env.HOST || '0.0.0.0';
const API_BASE_URL = (process.env.API_BASE_URL || 'https://cloud-project-ysa0.onrender.com').replace(/\/$/, '');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.pdf': 'application/pdf',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const BLOCKED_FILES = new Set(['server.js', 'package.json', 'vercel.json', 'netlify.toml', 'README.md', '.env', '.env.example']);

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let reqPath = decodeURIComponent(urlObj.pathname);

  // Dynamically supply runtime API base URL when running through frontend/server.js
  if (reqPath === '/config.js') {
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(`window.NIMBUSLAB_API_BASE = window.NIMBUSLAB_API_BASE || ${JSON.stringify(API_BASE_URL)};\n`);
    return;
  }

  if (reqPath === '/') reqPath = '/index.html';
  const safePath = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const baseName = path.basename(safePath);

  if (BLOCKED_FILES.has(baseName)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  let filePath = path.join(__dirname, safePath);
  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(__dirname, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`\n  NimbusLab Frontend Console running at http://localhost:${PORT}`);
  console.log(`  Connected Backend API: ${API_BASE_URL}\n`);
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
