/**
 * Automated Verification Suite for NimbusLab.
 * Spawns an isolated temporary SQLite database, boots the API server on an ephemeral port,
 * and validates: auth, tenant isolation, scheduler strategies, VM lifecycle FSM,
 * live migration, snapshots, elasticity/ASG, immutable SQLite triggers, hash chain,
 * and pure event-sourced billing math after advancing the virtual clock.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmpDb = path.join(os.tmpdir(), `nimbuslab-test-${Date.now()}.db`);
process.env.DB_PATH = tmpDb;
process.env.ROLL_SUFFIX = '42';

const { getDb, verifyEventChain } = await import('./db.js');
const { handleApiRequest } = await import('./api.js');

const db = getDb();

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
  handleApiRequest(req, res, urlObj);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

async function req(method, urlPath, { token = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, data: json };
}

try {
  // 1. Health & Variant metadata
  const health = await req('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.rollSuffix, '42');
  console.log('✓ Health check & RR=42 variant verified');

  // 2. Auth login for Admin and Tenant
  const adminLogin = await req('POST', '/api/auth/login', {
    body: { email: 'admin@nimbuslab.local', password: 'NmbLab!Adm#26xQ' },
  });
  assert.equal(adminLogin.status, 200);
  const adminToken = adminLogin.data.token;

  const tenantLogin = await req('POST', '/api/auth/login', {
    body: { email: 'robotics@abes.edu', password: 'NmbLab!Tnt#26kR' },
  });
  assert.equal(tenantLogin.status, 200);
  const tenantToken = tenantLogin.data.token;
  console.log('✓ Stateless HMAC authentication verified');

  // 3. Multi-tenant isolation check (robotics must NOT see aiml VMs or access admin routes)
  const tenantVms = await req('GET', '/api/vms', { token: tenantToken });
  assert.equal(tenantVms.status, 200);
  assert.ok(tenantVms.data.vms.every((v) => v.tenant_id === 'tnt_robotics'));
  const deniedAdmin = await req('GET', '/api/tenants', { token: tenantToken });
  assert.equal(deniedAdmin.status, 403);
  const deniedCrossMig = await req('POST', '/api/vms/vm-ml-train/migrate', { token: tenantToken, body: {} });
  assert.equal(deniedCrossMig.status, 403);
  console.log('✓ Multi-tenant RBAC isolation verified');

  // 4. Dry-run scheduler comparator
  const preview = await req('POST', '/api/vms/preview', {
    token: tenantToken,
    body: { vcpu: 2, ramGb: 4, storageGb: 40 },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.comparison.length, 4);
  assert.ok(preview.data.comparison.every((c) => c.selectedHostId !== null));
  console.log('✓ 4-strategy scheduler comparator verified');

  // 5. Launch VM + full lifecycle FSM + invalid transition guard
  const created = await req('POST', '/api/vms', {
    token: tenantToken,
    body: { name: 'test-bot', flavor: 'small', strategy: 'spread' },
  });
  assert.equal(created.status, 201);
  const vmId = created.data.vm.id;

  const illegalStart = await req('POST', `/api/vms/${vmId}/start`, { token: tenantToken });
  assert.equal(illegalStart.status, 409);

  const paused = await req('POST', `/api/vms/${vmId}/pause`, { token: tenantToken });
  assert.equal(paused.data.vm.state, 'PAUSED');

  const resumed = await req('POST', `/api/vms/${vmId}/resume`, { token: tenantToken });
  assert.equal(resumed.data.vm.state, 'RUNNING');
  console.log('✓ VM creation & validated lifecycle FSM verified');

  // 6. Live Migration & Vertical Resize & Snapshot
  const mig = await req('POST', `/api/vms/${vmId}/migrate`, {
    token: tenantToken,
    body: { reason: 'unit_test_migration' },
  });
  assert.equal(mig.status, 200);
  assert.notEqual(mig.data.fromHostId, mig.data.toHostId);

  const rsz = await req('POST', `/api/vms/${vmId}/resize`, {
    token: tenantToken,
    body: { vcpu: 3, ramGb: 6, storageGb: 50 },
  });
  assert.equal(rsz.status, 200);
  assert.equal(rsz.data.vm.vcpu, 3);

  const snap = await req('POST', `/api/vms/${vmId}/snapshots`, {
    token: tenantToken,
    body: { name: 'test-snap' },
  });
  assert.equal(snap.status, 201);
  console.log('✓ Live migration, vertical resize & snapshot verified');

  // 7. Stop & Terminate
  const stopped = await req('POST', `/api/vms/${vmId}/stop`, { token: tenantToken });
  assert.equal(stopped.data.vm.state, 'STOPPED');
  const terminated = await req('POST', `/api/vms/${vmId}/terminate`, { token: tenantToken });
  assert.equal(terminated.data.vm.state, 'TERMINATED');

  // 8. Virtual Clock advance & event-sourced billing increase verification
  const billBefore = await req('GET', '/api/billing', { token: adminToken });
  assert.equal(billBefore.status, 200);
  const netBefore = billBefore.data.totalNetRevenue;

  const adv = await req('POST', '/api/clock/advance', { token: adminToken, body: { hours: 10 } });
  assert.equal(adv.status, 200);

  const billAfter = await req('GET', '/api/billing', { token: adminToken });
  assert.ok(billAfter.data.totalNetRevenue > netBefore, `Expected bill to rise (${billAfter.data.totalNetRevenue} > ${netBefore})`);
  console.log(`✓ Event-sourced billing increased cleanly after +10h clock advance (₹${netBefore} → ₹${billAfter.data.totalNetRevenue})`);

  // 9. Elasticity scale-out spike
  const spike = await req('POST', '/api/elasticity/spike', { token: adminToken });
  assert.equal(spike.status, 200);
  console.log(`✓ Elasticity traffic spike verified (action: ${spike.data.elasticity.action})`);

  // 10. Event log immutability trigger enforcement
  let updateBlocked = false;
  try {
    db.prepare("UPDATE event_log SET event_type = 'TAMPERED' WHERE seq = 1").run();
  } catch {
    updateBlocked = true;
  }
  assert.ok(updateBlocked, 'SQLite trigger must forbid UPDATE on event_log');

  let deleteBlocked = false;
  try {
    db.prepare('DELETE FROM event_log WHERE seq = 1').run();
  } catch {
    deleteBlocked = true;
  }
  assert.ok(deleteBlocked, 'SQLite trigger must forbid DELETE on event_log');

  const chain = verifyEventChain(db);
  assert.equal(chain.valid, true);
  console.log(`✓ SQLite immutability triggers & SHA-256 hash chain verified (${chain.totalEvents} events)`);

  // 11. CSV exports
  const billCsv = await req('GET', '/api/billing/export.csv', { token: adminToken });
  assert.equal(billCsv.status, 200);
  assert.ok(String(billCsv.data).startsWith('Tenant,VM Name,State'));
  console.log('✓ CSV billing export verified');

  console.log('\nALL NIMBUSLAB VERIFICATION CHECKS PASSED!\n');
} finally {
  server.close();
  try { db.close(); } catch { /* ignore */ }
  for (const ext of ['', '-wal', '-shm']) {
    if (fs.existsSync(tmpDb + ext)) fs.unlinkSync(tmpDb + ext);
  }
}
