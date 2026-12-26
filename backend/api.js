/**
 * REST API Route Handlers for NimbusLab Mini IaaS Console.
 */
import crypto from 'node:crypto';
import {
  appendEvent,
  getDb,
  getPolicyFromDb,
  getSetting,
  getVariantFromDb,
  getVirtualNow,
  resetCluster,
  setSetting,
  verifyEventChain,
} from './db.js';
import { extractBearerToken, hashPassword, signToken, verifyPassword, verifyToken } from './auth.js';
import {
  checkTenantQuota,
  compareAllStrategies,
  getAllHostsWithUtilization,
  getClusterSummary,
  selectHost,
} from './scheduler.js';
import { computeBillingReport } from './billing.js';
import { addBurstHost, evaluateAsgScaling, evaluateClusterElasticity } from './elasticity.js';
import { computeVariant, VM_FLAVORS } from './variant.js';

const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': CORS_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  });
  res.end(body);
}

function sendCsv(res, filename, csvText) {
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Access-Control-Allow-Origin': CORS_ORIGIN,
  });
  res.end(csvText);
}

function csvEscape(v) {
  const s = String(v ?? '');
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
}

class HttpError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function sanitizeTenant(t) {
  if (!t) return null;
  const { password_hash: _, ...rest } = t;
  return rest;
}

function getAuthenticatedUser(req, db) {
  const token = extractBearerToken(req);
  if (!token) throw new HttpError(401, 'Authentication required');
  const payload = verifyToken(token);
  if (!payload || !payload.sub) throw new HttpError(401, 'Invalid or expired token');
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(payload.sub);
  if (!tenant) throw new HttpError(401, 'Account no longer exists');
  return tenant;
}

function assertAdmin(user) {
  if (user.role !== 'admin') throw new HttpError(403, 'Cloud Admin privileges required');
}

function assertCanAccessTenant(user, tenantId) {
  if (user.role !== 'admin' && user.id !== tenantId) {
    throw new HttpError(403, 'Forbidden: tenant isolation policy blocks cross-tenant access');
  }
}

function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

function generateIp(db) {
  const count = db.prepare('SELECT COUNT(*) as c FROM vms').get().c;
  const third = Math.floor(count / 200) + 1;
  const fourth = (count % 200) + 10 + Math.floor(Math.random() * 30);
  return `10.20.${third}.${Math.min(254, fourth)}`;
}

function enrichVm(vm, tenantMap, hostMap) {
  const t = tenantMap.get(vm.tenant_id);
  const h = hostMap.get(vm.host_id);
  return {
    ...vm,
    tenant_name: t ? t.name : vm.tenant_id,
    tenant_color: t ? t.color : '#38bdf8',
    host_name: h ? h.name : vm.host_id,
    host_zone: h ? h.zone : '—',
  };
}

function buildTenantMap(db) {
  const rows = db.prepare('SELECT id, name, slug, email, role, color, max_vms, max_vcpu, max_ram_gb, max_storage_gb, monthly_budget FROM tenants').all();
  return new Map(rows.map((r) => [r.id, r]));
}

function buildHostMap(db) {
  const rows = db.prepare('SELECT * FROM hosts').all();
  return new Map(rows.map((r) => [r.id, r]));
}

// Valid VM lifecycle transitions
const LIFECYCLE = {
  start: { allowed: ['STOPPED'], nextState: 'RUNNING', eventType: 'VM_STARTED' },
  stop: { allowed: ['RUNNING', 'PAUSED'], nextState: 'STOPPED', eventType: 'VM_STOPPED' },
  pause: { allowed: ['RUNNING'], nextState: 'PAUSED', eventType: 'VM_PAUSED' },
  resume: { allowed: ['PAUSED'], nextState: 'RUNNING', eventType: 'VM_RESUMED' },
  terminate: { allowed: ['RUNNING', 'STOPPED', 'PAUSED'], nextState: 'TERMINATED', eventType: 'VM_TERMINATED' },
};

export async function handleApiRequest(req, res, urlObj) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': CORS_ORIGIN,
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    });
    res.end();
    return;
  }

  const db = getDb();
  const pathname = urlObj.pathname;
  const method = req.method;

  try {
    // ── Public endpoints ──────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'NimbusLab Mini IaaS Console',
        runtime: `Node ${process.version}`,
        virtualTime: getVirtualNow(db),
        rollSuffix: getVariantFromDb(db).rollSuffixLabel,
      });
    }

    if (method === 'GET' && pathname === '/api/meta') {
      const variant = getVariantFromDb(db);
      return sendJson(res, 200, {
        variant,
        flavors: VM_FLAVORS,
        osImages: [
          { id: 'ubuntu-24.04-lts', label: 'Ubuntu 24.04 LTS' },
          { id: 'ubuntu-22.04-cuda', label: 'Ubuntu 22.04 + CUDA' },
          { id: 'debian-12-slim', label: 'Debian 12 Bookworm' },
          { id: 'alpine-3.20', label: 'Alpine Linux 3.20' },
          { id: 'rocky-9', label: 'Rocky Linux 9' },
        ],
        demoAccounts: [
          { label: 'Cloud Admin', email: 'admin@nimbuslab.local', role: 'admin', pass: 'NmbLab!Adm#26xQ' },
          { label: 'ABES Robotics Club', email: 'robotics@abes.edu', role: 'tenant', pass: 'NmbLab!Tnt#26kR' },
          { label: 'ABES AI & ML Lab', email: 'aiml@abes.edu', role: 'tenant', pass: 'NmbLab!Tnt#26kR' },
          { label: 'ABES Dev Club', email: 'devclub@abes.edu', role: 'tenant', pass: 'NmbLab!Tnt#26kR' },
        ],
      });
    }

    if (method === 'GET' && pathname === '/api/variant/preview') {
      const rr = urlObj.searchParams.get('rr') ?? '42';
      return sendJson(res, 200, computeVariant(rr));
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) throw new HttpError(400, 'Email and password are required');
      const tenant = db.prepare('SELECT * FROM tenants WHERE lower(email) = ?').get(email);
      if (!tenant || !verifyPassword(password, tenant.password_hash)) {
        throw new HttpError(401, 'Invalid email or password');
      }
      const token = signToken({ sub: tenant.id, role: tenant.role, email: tenant.email });
      return sendJson(res, 200, { token, user: sanitizeTenant(tenant) });
    }

    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!name || !email || password.length < 6) {
        throw new HttpError(400, 'Organization name, email, and password (min 6 chars) are required');
      }
      const exists = db.prepare('SELECT id FROM tenants WHERE lower(email) = ? OR lower(name) = ?').get(email, name.toLowerCase());
      if (exists) throw new HttpError(409, 'A tenant with that email or name already exists');

      const variant = getVariantFromDb(db);
      const id = `tnt_${crypto.randomBytes(4).toString('hex')}`;
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || id;
      const palette = ['#38bdf8', '#34d399', '#fbbf24', '#fb7185', '#818cf8', '#2dd4bf', '#f97316'];
      const color = palette[Math.floor(Math.random() * palette.length)];
      const q = variant.defaultTenantQuota;

      db.prepare(`
        INSERT INTO tenants (id, name, slug, email, password_hash, role, color, max_vms, max_vcpu, max_ram_gb, max_storage_gb, monthly_budget, created_at)
        VALUES (?, ?, ?, ?, ?, 'tenant', ?, ?, ?, ?, ?, ?, ?)
      `).run(id, name, `${slug}-${id.slice(-3)}`, email, hashPassword(password), color, q.maxVms, q.maxVcpu, q.maxRamGb, q.maxStorageGb, q.monthlyBudget, getVirtualNow(db));

      appendEvent(db, {
        eventType: 'TENANT_REGISTERED',
        tenantId: id,
        actor: email,
        payload: { name, email, quota: q },
      });

      const created = db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
      const token = signToken({ sub: created.id, role: created.role, email: created.email });
      return sendJson(res, 201, { token, user: sanitizeTenant(created) });
    }

    // ── Authenticated routes ──────────────────────────────────────
    const user = getAuthenticatedUser(req, db);

    if (method === 'GET' && pathname === '/api/auth/me') {
      return sendJson(res, 200, { user: sanitizeTenant(user) });
    }

    // Overview dashboard snapshot
    if (method === 'GET' && pathname === '/api/overview') {
      const variant = getVariantFromDb(db);
      const policy = getPolicyFromDb(db);
      const cluster = getClusterSummary(db);
      const billing = computeBillingReport(db, {
        tenantIdFilter: user.role === 'admin' ? null : user.id,
      });
      const tenantMap = buildTenantMap(db);
      const hostMap = buildHostMap(db);

      const vmQuery = user.role === 'admin'
        ? db.prepare('SELECT * FROM vms ORDER BY updated_at DESC').all()
        : db.prepare('SELECT * FROM vms WHERE tenant_id = ? ORDER BY updated_at DESC').all(user.id);
      const vms = vmQuery.map((v) => enrichVm(v, tenantMap, hostMap));

      const evQuery = user.role === 'admin'
        ? db.prepare('SELECT * FROM event_log ORDER BY seq DESC LIMIT 12').all()
        : db.prepare('SELECT * FROM event_log WHERE tenant_id = ? ORDER BY seq DESC LIMIT 12').all(user.id);

      const activeVms = vms.filter((v) => v.state !== 'TERMINATED');
      const quota = user.role === 'admin' ? null : checkTenantQuota(db, user.id, {});

      return sendJson(res, 200, {
        user: sanitizeTenant(user),
        variant,
        policy,
        virtualTime: getVirtualNow(db),
        virtualOffsetHours: Number(getSetting(db, 'virtual_offset_hours', 0)) || 0,
        cluster,
        vmStats: {
          totalActive: activeVms.length,
          running: activeVms.filter((v) => v.state === 'RUNNING').length,
          paused: activeVms.filter((v) => v.state === 'PAUSED').length,
          stopped: activeVms.filter((v) => v.state === 'STOPPED').length,
          terminated: vms.filter((v) => v.state === 'TERMINATED').length,
        },
        quota,
        billingSummary: {
          totalNetRevenue: billing.totalNetRevenue,
          totalGross: billing.totalGross,
          replayedEventCount: billing.replayedEventCount,
          ledgerIntegrity: billing.ledgerIntegrity,
          tenants: billing.tenants,
        },
        recentEvents: evQuery.map((e) => ({ ...e, payload: JSON.parse(e.payload_json || '{}') })),
        flavors: VM_FLAVORS,
      });
    }

    // ── Virtual Machines ──────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/vms') {
      const tenantMap = buildTenantMap(db);
      const hostMap = buildHostMap(db);
      const includeTerminated = urlObj.searchParams.get('includeTerminated') !== 'false';
      const rows = user.role === 'admin'
        ? db.prepare(`SELECT * FROM vms ${includeTerminated ? '' : "WHERE state != 'TERMINATED'"} ORDER BY created_at DESC`).all()
        : db.prepare(`SELECT * FROM vms WHERE tenant_id = ? ${includeTerminated ? '' : "AND state != 'TERMINATED'"} ORDER BY created_at DESC`).all(user.id);
      return sendJson(res, 200, { vms: rows.map((v) => enrichVm(v, tenantMap, hostMap)) });
    }

    if (method === 'POST' && pathname === '/api/vms/preview') {
      const body = await readJsonBody(req);
      const tenantId = user.role === 'admin' && body.tenantId ? body.tenantId : user.id;
      const vcpu = Number(body.vcpu || 2);
      const ramGb = Number(body.ramGb || 4);
      const storageGb = Number(body.storageGb || 40);
      const comparison = compareAllStrategies(db, {
        vcpu,
        ramGb,
        storageGb,
        tenantId,
        preferredZone: body.preferredZone || null,
      });
      const quota = checkTenantQuota(db, tenantId, { vms: 1, vcpu, ramGb, storageGb });
      return sendJson(res, 200, { comparison, quota });
    }

    if (method === 'POST' && pathname === '/api/vms') {
      const body = await readJsonBody(req);
      const targetTenantId = user.role === 'admin' && body.tenantId ? body.tenantId : user.id;
      assertCanAccessTenant(user, targetTenantId);

      // Admin account creating a VM without choosing a tenant defaults cleanly
      const tenantRow = db.prepare('SELECT * FROM tenants WHERE id = ?').get(targetTenantId);
      if (!tenantRow) throw new HttpError(404, 'Target tenant not found');

      const name = String(body.name || '').trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-').slice(0, 36);
      if (!name) throw new HttpError(400, 'VM name is required');

      const flavorObj = VM_FLAVORS.find((f) => f.id === body.flavor);
      const vcpu = Number(body.vcpu ?? flavorObj?.vcpu ?? 2);
      const ramGb = Number(body.ramGb ?? flavorObj?.ramGb ?? 4);
      const storageGb = Number(body.storageGb ?? flavorObj?.storageGb ?? 40);
      const flavor = flavorObj ? flavorObj.id : 'custom';
      const strategy = ['best-fit', 'first-fit', 'least-loaded', 'spread'].includes(body.strategy)
        ? body.strategy
        : getPolicyFromDb(db).defaultScheduler;
      const osImage = String(body.osImage || 'ubuntu-24.04-lts');
      const preferredHostId = body.preferredHostId || null;
      const preferredZone = body.preferredZone || null;

      if (vcpu < 1 || vcpu > 64 || ramGb < 1 || ramGb > 256 || storageGb < 10 || storageGb > 1000) {
        throw new HttpError(400, 'Requested VM resources are out of allowed range');
      }

      const result = withTransaction(db, () => {
        const quotaCheck = checkTenantQuota(db, targetTenantId, { vms: 1, vcpu, ramGb, storageGb });
        if (!quotaCheck.ok) throw new HttpError(422, quotaCheck.error);

        let decision = selectHost(db, {
          vcpu,
          ramGb,
          storageGb,
          tenantId: targetTenantId,
          strategy,
          preferredHostId,
          preferredZone,
        });

        let autoScaledHost = null;
        if (!decision.selected && body.allowAutoScale !== false) {
          const policy = getPolicyFromDb(db);
          const variant = getVariantFromDb(db);
          const hostCount = db.prepare('SELECT COUNT(*) as c FROM hosts').get().c;
          if (policy.enabled && hostCount < variant.cluster.baseHostCount + policy.maxBurstHosts) {
            autoScaledHost = addBurstHost(db, 'autoscaler', `insufficient_capacity_for_${name}`);
            decision = selectHost(db, { vcpu, ramGb, storageGb, tenantId: targetTenantId, strategy });
          }
        }

        if (!decision.selected) {
          throw new HttpError(409, decision.error || 'No host has sufficient capacity', { trace: decision.trace });
        }

        const vmId = `vm-${crypto.randomBytes(3).toString('hex')}`;
        const ip = generateIp(db);
        const vTime = getVirtualNow(db);
        const cpuLoad = 18 + Math.floor(Math.random() * 48);

        db.prepare(`
          INSERT INTO vms (id, name, tenant_id, host_id, flavor, vcpu, ram_gb, storage_gb, state, scheduler_strategy, os_image, ip_address, cpu_load_pct, asg_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?, NULL, ?, ?)
        `).run(vmId, name, targetTenantId, decision.selected.hostId, flavor, vcpu, ramGb, storageGb, decision.strategy, osImage, ip, cpuLoad, vTime, vTime);

        appendEvent(db, {
          eventType: 'VM_CREATED',
          tenantId: targetTenantId,
          vmId,
          hostId: decision.selected.hostId,
          actor: user.email,
          payload: {
            vmName: name,
            flavor,
            vcpu,
            ramGb,
            storageGb,
            hostId: decision.selected.hostId,
            zone: decision.selected.zone,
            strategy: decision.strategy,
            osImage,
            ipAddress: ip,
            schedulerRationale: decision.selected.rationale,
            autoScaledHost: autoScaledHost ? autoScaledHost.hostId : null,
          },
        });

        const vm = db.prepare('SELECT * FROM vms WHERE id = ?').get(vmId);
        return { vm, decision, autoScaledHost };
      });

      const elasticity = evaluateClusterElasticity(db, 'autoscaler');
      return sendJson(res, 201, {
        vm: enrichVm(result.vm, buildTenantMap(db), buildHostMap(db)),
        schedulerDecision: result.decision,
        autoScaledHost: result.autoScaledHost,
        elasticity: elasticity.action !== 'noop' ? elasticity : null,
      });
    }

    // VM Lifecycle actions: POST /api/vms/:id/(start|stop|pause|resume|terminate)
    const vmActionMatch = pathname.match(/^\/api\/vms\/([^/]+)\/(start|stop|pause|resume|terminate)$/);
    if (method === 'POST' && vmActionMatch) {
      const [, vmId, action] = vmActionMatch;
      const spec = LIFECYCLE[action];
      const result = withTransaction(db, () => {
        const vm = db.prepare('SELECT * FROM vms WHERE id = ?').get(vmId);
        if (!vm) throw new HttpError(404, 'VM not found');
        assertCanAccessTenant(user, vm.tenant_id);

        if (!spec.allowed.includes(vm.state)) {
          throw new HttpError(409, `Cannot ${action} VM while in state '${vm.state}' (allowed: ${spec.allowed.join(', ')})`);
        }

        // If starting a STOPPED VM, verify its host (or reschedule) can accommodate vCPU/RAM again!
        let targetHostId = vm.host_id;
        let rescheduled = false;
        if (action === 'start') {
          const host = db.prepare('SELECT * FROM hosts WHERE id = ?').get(vm.host_id);
          const sameHost = host && host.status === 'active'
            ? selectHost(db, { vcpu: vm.vcpu, ramGb: vm.ram_gb, storageGb: 0, tenantId: vm.tenant_id }, { onlyHostId: host.id })
            : { selected: null };
          if (!sameHost.selected) {
            const alt = selectHost(db, { vcpu: vm.vcpu, ramGb: vm.ram_gb, storageGb: vm.storage_gb, tenantId: vm.tenant_id, strategy: vm.scheduler_strategy });
            if (!alt.selected) {
              throw new HttpError(409, `Cannot start VM: insufficient cluster capacity (${alt.error})`);
            }
            targetHostId = alt.selected.hostId;
            rescheduled = true;
          }
        }

        const vTime = getVirtualNow(db);
        const nextLoad = spec.nextState === 'RUNNING' ? 24 + Math.floor(Math.random() * 44) : 0;
        const terminatedAt = spec.nextState === 'TERMINATED' ? vTime : null;

        db.prepare('UPDATE vms SET state = ?, host_id = ?, cpu_load_pct = ?, updated_at = ?, terminated_at = COALESCE(?, terminated_at) WHERE id = ?')
          .run(spec.nextState, targetHostId, nextLoad, vTime, terminatedAt, vm.id);

        appendEvent(db, {
          eventType: spec.eventType,
          tenantId: vm.tenant_id,
          vmId: vm.id,
          hostId: targetHostId,
          actor: user.email,
          payload: {
            vmName: vm.name,
            previousState: vm.state,
            nextState: spec.nextState,
            hostId: targetHostId,
            rescheduled,
          },
        });

        return db.prepare('SELECT * FROM vms WHERE id = ?').get(vm.id);
      });

      return sendJson(res, 200, { vm: enrichVm(result, buildTenantMap(db), buildHostMap(db)) });
    }

    // VM Live Migration: POST /api/vms/:id/migrate
    const vmMigrateMatch = pathname.match(/^\/api\/vms\/([^/]+)\/migrate$/);
    if (method === 'POST' && vmMigrateMatch) {
      const vmId = vmMigrateMatch[1];
      const body = await readJsonBody(req);
      const result = withTransaction(db, () => {
        const vm = db.prepare('SELECT * FROM vms WHERE id = ?').get(vmId);
        if (!vm) throw new HttpError(404, 'VM not found');
        assertCanAccessTenant(user, vm.tenant_id);

        if (vm.state === 'TERMINATED') {
          throw new HttpError(409, 'Cannot migrate a terminated VM');
        }

        const targetHostId = body.targetHostId || null;
        if (targetHostId && targetHostId === vm.host_id) {
          throw new HttpError(400, 'Target host must differ from current host');
        }

        const needsCompute = vm.state === 'RUNNING' || vm.state === 'PAUSED';
        const decision = selectHost(db, {
          vcpu: needsCompute ? vm.vcpu : 0,
          ramGb: needsCompute ? vm.ram_gb : 0,
          storageGb: vm.storage_gb,
          tenantId: vm.tenant_id,
          strategy: body.strategy || 'least-loaded',
          preferredHostId: targetHostId,
          excludeHostId: vm.host_id,
        });

        if (!decision.selected) {
          throw new HttpError(409, decision.error || 'No suitable migration target host', { trace: decision.trace });
        }

        const rates = getVariantFromDb(db).rateCard;
        const ramTransferredGb = needsCompute ? vm.ram_gb : 0;
        const downtimeMs = vm.state === 'RUNNING' ? Math.round(70 + ramTransferredGb * 4.5 + Math.random() * 45) : 0;
        const migrationFee = Number((rates.migrationBaseFee + ramTransferredGb * rates.migrationPerGbFee).toFixed(2));
        const fromHostId = vm.host_id;
        const toHostId = decision.selected.hostId;
        const vTime = getVirtualNow(db);

        db.prepare('UPDATE vms SET host_id = ?, updated_at = ? WHERE id = ?').run(toHostId, vTime, vm.id);

        appendEvent(db, {
          eventType: 'VM_MIGRATED',
          tenantId: vm.tenant_id,
          vmId: vm.id,
          hostId: toHostId,
          actor: user.email,
          payload: {
            vmName: vm.name,
            vmState: vm.state,
            fromHostId,
            toHostId,
            targetZone: decision.selected.zone,
            ramTransferredGb,
            downtimeMs,
            migrationFee,
            reason: body.reason || 'manual_live_migration',
          },
        });

        return {
          vm: db.prepare('SELECT * FROM vms WHERE id = ?').get(vm.id),
          fromHostId,
          toHostId,
          downtimeMs,
          ramTransferredGb,
          migrationFee,
          decision,
        };
      });

      return sendJson(res, 200, {
        ...result,
        vm: enrichVm(result.vm, buildTenantMap(db), buildHostMap(db)),
      });
    }

    // VM Resize (Vertical Scaling): POST /api/vms/:id/resize
    const vmResizeMatch = pathname.match(/^\/api\/vms\/([^/]+)\/resize$/);
    if (method === 'POST' && vmResizeMatch) {
      const vmId = vmResizeMatch[1];
      const body = await readJsonBody(req);
      const result = withTransaction(db, () => {
        const vm = db.prepare('SELECT * FROM vms WHERE id = ?').get(vmId);
        if (!vm) throw new HttpError(404, 'VM not found');
        assertCanAccessTenant(user, vm.tenant_id);
        if (vm.state === 'TERMINATED') throw new HttpError(409, 'Cannot resize a terminated VM');

        const flavorObj = VM_FLAVORS.find((f) => f.id === body.flavor);
        const newVcpu = Number(body.vcpu ?? flavorObj?.vcpu ?? vm.vcpu);
        const newRamGb = Number(body.ramGb ?? flavorObj?.ramGb ?? vm.ram_gb);
        const newStorageGb = Number(body.storageGb ?? flavorObj?.storageGb ?? vm.storage_gb);
        const newFlavor = flavorObj ? flavorObj.id : 'custom';

        if (newStorageGb < vm.storage_gb) {
          throw new HttpError(400, 'Disk shrink is not supported (must be >= current storage)');
        }

        const quotaCheck = checkTenantQuota(
          db,
          vm.tenant_id,
          { vms: 0, vcpu: newVcpu - vm.vcpu, ramGb: newRamGb - vm.ram_gb, storageGb: newStorageGb - vm.storage_gb }
        );
        if (!quotaCheck.ok) throw new HttpError(422, quotaCheck.error);

        const needsCompute = vm.state === 'RUNNING' || vm.state === 'PAUSED';
        const hostCheck = selectHost(
          db,
          {
            vcpu: needsCompute ? newVcpu : 0,
            ramGb: needsCompute ? newRamGb : 0,
            storageGb: newStorageGb,
            tenantId: vm.tenant_id,
            excludeVmId: vm.id,
          },
          { onlyHostId: vm.host_id }
        );

        if (!hostCheck.selected) {
          throw new HttpError(409, `Host ${vm.host_id} cannot fit resized VM. Migrate first! (${hostCheck.error})`);
        }

        const vTime = getVirtualNow(db);
        db.prepare('UPDATE vms SET flavor = ?, vcpu = ?, ram_gb = ?, storage_gb = ?, updated_at = ? WHERE id = ?')
          .run(newFlavor, newVcpu, newRamGb, newStorageGb, vTime, vm.id);

        appendEvent(db, {
          eventType: 'VM_RESIZED',
          tenantId: vm.tenant_id,
          vmId: vm.id,
          hostId: vm.host_id,
          actor: user.email,
          payload: {
            vmName: vm.name,
            oldFlavor: vm.flavor,
            newFlavor,
            oldVcpu: vm.vcpu,
            newVcpu,
            oldRamGb: vm.ram_gb,
            newRamGb,
            oldStorageGb: vm.storage_gb,
            newStorageGb,
          },
        });

        return db.prepare('SELECT * FROM vms WHERE id = ?').get(vm.id);
      });

      return sendJson(res, 200, { vm: enrichVm(result, buildTenantMap(db), buildHostMap(db)) });
    }

    // Snapshots
    const vmSnapMatch = pathname.match(/^\/api\/vms\/([^/]+)\/snapshots$/);
    if (method === 'POST' && vmSnapMatch) {
      const vmId = vmSnapMatch[1];
      const body = await readJsonBody(req);
      const vm = db.prepare('SELECT * FROM vms WHERE id = ?').get(vmId);
      if (!vm) throw new HttpError(404, 'VM not found');
      assertCanAccessTenant(user, vm.tenant_id);
      if (vm.state === 'TERMINATED') throw new HttpError(409, 'Cannot snapshot a terminated VM');

      const snapId = `snap_${crypto.randomBytes(4).toString('hex')}`;
      const name = String(body.name || `${vm.name}-snap-${Date.now().toString().slice(-4)}`).trim();
      const sizeGb = Number((vm.storage_gb * (0.28 + Math.random() * 0.22)).toFixed(1));
      const vTime = getVirtualNow(db);

      db.prepare('INSERT INTO snapshots (id, vm_id, tenant_id, name, size_gb, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(snapId, vm.id, vm.tenant_id, name, sizeGb, vTime);

      appendEvent(db, {
        eventType: 'SNAPSHOT_CREATED',
        tenantId: vm.tenant_id,
        vmId: vm.id,
        hostId: vm.host_id,
        actor: user.email,
        payload: { snapshotId: snapId, name, sizeGb, vmName: vm.name },
      });

      return sendJson(res, 201, { snapshot: { id: snapId, vm_id: vm.id, tenant_id: vm.tenant_id, name, size_gb: sizeGb, created_at: vTime } });
    }

    if (method === 'GET' && pathname === '/api/snapshots') {
      const rows = user.role === 'admin'
        ? db.prepare('SELECT * FROM snapshots WHERE deleted_at IS NULL ORDER BY created_at DESC').all()
        : db.prepare('SELECT * FROM snapshots WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY created_at DESC').all(user.id);
      return sendJson(res, 200, { snapshots: rows });
    }

    const snapDeleteMatch = pathname.match(/^\/api\/snapshots\/([^/]+)$/);
    if (method === 'DELETE' && snapDeleteMatch) {
      const snap = db.prepare('SELECT * FROM snapshots WHERE id = ? AND deleted_at IS NULL').get(snapDeleteMatch[1]);
      if (!snap) throw new HttpError(404, 'Snapshot not found');
      assertCanAccessTenant(user, snap.tenant_id);
      const vTime = getVirtualNow(db);
      db.prepare('UPDATE snapshots SET deleted_at = ? WHERE id = ?').run(vTime, snap.id);
      appendEvent(db, {
        eventType: 'SNAPSHOT_DELETED',
        tenantId: snap.tenant_id,
        vmId: snap.vm_id,
        actor: user.email,
        payload: { snapshotId: snap.id, name: snap.name, sizeGb: snap.size_gb },
      });
      return sendJson(res, 200, { deleted: true, id: snap.id });
    }

    // ── Hosts Pool ────────────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/hosts') {
      const summary = getClusterSummary(db);
      const tenantMap = buildTenantMap(db);
      // Enrich embedded VM colors/names for stacked visual bars
      const hosts = summary.hosts.map((h) => ({
        ...h,
        vms: h.vms.map((v) => ({
          ...v,
          tenant_color: tenantMap.get(v.tenant_id)?.color || '#38bdf8',
          tenant_name: tenantMap.get(v.tenant_id)?.name || v.tenant_id,
          visible_to_user: user.role === 'admin' || v.tenant_id === user.id,
        })),
      }));
      return sendJson(res, 200, { ...summary, hosts });
    }

    if (method === 'POST' && pathname === '/api/hosts/scale-out') {
      assertAdmin(user);
      const variant = getVariantFromDb(db);
      const policy = getPolicyFromDb(db);
      const count = db.prepare('SELECT COUNT(*) as c FROM hosts').get().c;
      const cap = variant.cluster.baseHostCount + Math.max(4, policy.maxBurstHosts);
      if (count >= cap) {
        throw new HttpError(409, `Maximum cluster host cap (${cap}) reached`);
      }
      const created = addBurstHost(db, user.email, 'manual_scale_out');
      return sendJson(res, 201, { host: created, cluster: getClusterSummary(db) });
    }

    // Put host in maintenance or active (with optional VM drain)
    const hostStatusMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/status$/);
    if (method === 'POST' && hostStatusMatch) {
      assertAdmin(user);
      const hostId = hostStatusMatch[1];
      const body = await readJsonBody(req);
      const nextStatus = body.status;
      if (!['active', 'maintenance'].includes(nextStatus)) {
        throw new HttpError(400, "Status must be 'active' or 'maintenance'");
      }

      const result = withTransaction(db, () => {
        const host = db.prepare('SELECT * FROM hosts WHERE id = ?').get(hostId);
        if (!host) throw new HttpError(404, 'Host not found');

        const evacuated = [];
        const failed = [];

        if (nextStatus === 'maintenance' && body.drain !== false) {
          // Temporarily mark draining so scheduler excludes this host
          db.prepare("UPDATE hosts SET status = 'draining' WHERE id = ?").run(hostId);
          const vms = db.prepare("SELECT * FROM vms WHERE host_id = ? AND state != 'TERMINATED'").all(hostId);
          const rates = getVariantFromDb(db).rateCard;
          const vTime = getVirtualNow(db);

          for (const vm of vms) {
            const needsCompute = vm.state === 'RUNNING' || vm.state === 'PAUSED';
            const decision = selectHost(db, {
              vcpu: needsCompute ? vm.vcpu : 0,
              ramGb: needsCompute ? vm.ram_gb : 0,
              storageGb: vm.storage_gb,
              tenantId: vm.tenant_id,
              strategy: 'least-loaded',
              excludeHostId: hostId,
            });
            if (!decision.selected) {
              failed.push({ vmId: vm.id, vmName: vm.name, reason: decision.error });
              continue;
            }
            const ramTransferredGb = needsCompute ? vm.ram_gb : 0;
            const downtimeMs = vm.state === 'RUNNING' ? Math.round(65 + ramTransferredGb * 4) : 0;
            const migrationFee = Number((rates.migrationBaseFee + ramTransferredGb * rates.migrationPerGbFee).toFixed(2));
            db.prepare('UPDATE vms SET host_id = ?, updated_at = ? WHERE id = ?').run(decision.selected.hostId, vTime, vm.id);
            appendEvent(db, {
              eventType: 'VM_MIGRATED',
              tenantId: vm.tenant_id,
              vmId: vm.id,
              hostId: decision.selected.hostId,
              actor: user.email,
              payload: {
                vmName: vm.name,
                fromHostId: hostId,
                toHostId: decision.selected.hostId,
                ramTransferredGb,
                downtimeMs,
                migrationFee: 0, // waived for host maintenance!
                reason: 'host_maintenance_drain',
              },
            });
            evacuated.push({ vmId: vm.id, vmName: vm.name, toHostId: decision.selected.hostId, downtimeMs });
          }

          if (failed.length > 0) {
            throw new HttpError(409, `Could not drain ${failed.length} VM(s) — add a burst host first`, { failed, evacuated });
          }
        }

        db.prepare('UPDATE hosts SET status = ? WHERE id = ?').run(nextStatus, hostId);
        appendEvent(db, {
          eventType: nextStatus === 'maintenance' ? 'HOST_MAINTENANCE_ENABLED' : 'HOST_ACTIVATED',
          hostId,
          actor: user.email,
          payload: { hostId, status: nextStatus, evacuatedCount: evacuated.length },
        });

        return { hostId, status: nextStatus, evacuated };
      });

      return sendJson(res, 200, { ...result, cluster: getClusterSummary(db) });
    }

    // Rebalance cluster (bin-pack consolidate OR balance)
    if (method === 'POST' && pathname === '/api/hosts/rebalance') {
      assertAdmin(user);
      const body = await readJsonBody(req);
      const mode = body.mode === 'consolidate' ? 'consolidate' : 'balance';

      const moves = withTransaction(db, () => {
        const performed = [];
        const vTime = getVirtualNow(db);
        const hosts = getAllHostsWithUtilization(db).filter((h) => h.status === 'active');

        if (mode === 'consolidate') {
          // Sort hosts ascending by VM load and try moving VMs off the emptiest host(s)
          const sortedAsc = [...hosts].sort((a, b) => a.ram_pct - b.ram_pct || b.is_burst - a.is_burst);
          for (const source of sortedAsc) {
            if (source.vm_count === 0) continue;
            for (const vm of source.vms) {
              const needsCompute = vm.state === 'RUNNING' || vm.state === 'PAUSED';
              const target = selectHost(db, {
                vcpu: needsCompute ? vm.vcpu : 0,
                ramGb: needsCompute ? vm.ram_gb : 0,
                storageGb: vm.storage_gb,
                tenantId: vm.tenant_id,
                strategy: 'best-fit',
                excludeHostId: source.id,
              });
              if (target.selected && target.host === undefined) {
                const srcNow = getAllHostsWithUtilization(db).find((h) => h.id === source.id);
                const tgtNow = getAllHostsWithUtilization(db).find((h) => h.id === target.selected.hostId);
                // Only consolidate onto a host that is already at least as busy (to empty the lighter host)
                if (tgtNow && srcNow && tgtNow.ram_pct >= srcNow.ram_pct) {
                  db.prepare('UPDATE vms SET host_id = ?, updated_at = ? WHERE id = ?').run(tgtNow.id, vTime, vm.id);
                  appendEvent(db, {
                    eventType: 'VM_MIGRATED',
                    tenantId: vm.tenant_id,
                    vmId: vm.id,
                    hostId: tgtNow.id,
                    actor: user.email,
                    payload: {
                      vmName: vm.name,
                      fromHostId: source.id,
                      toHostId: tgtNow.id,
                      ramTransferredGb: needsCompute ? vm.ram_gb : 0,
                      downtimeMs: vm.state === 'RUNNING' ? 95 : 0,
                      migrationFee: 0,
                      reason: 'cluster_consolidate',
                    },
                  });
                  performed.push({ vmId: vm.id, vmName: vm.name, from: source.id, to: tgtNow.id });
                }
              }
            }
          }
        } else {
          // Balance: move VMs off the hottest host if gap > 18%
          for (let step = 0; step < 6; step++) {
            const current = getAllHostsWithUtilization(db).filter((h) => h.status === 'active');
            if (current.length < 2) break;
            current.sort((a, b) => Math.max(b.vcpu_pct, b.ram_pct) - Math.max(a.vcpu_pct, a.ram_pct));
            const hottest = current[0];
            const coolest = current[current.length - 1];
            const gap = Math.max(hottest.vcpu_pct, hottest.ram_pct) - Math.max(coolest.vcpu_pct, coolest.ram_pct);
            if (gap < 15 || !hottest.vms.length) break;

            const candidateVm = hottest.vms.find((v) => v.state === 'RUNNING') || hottest.vms[0];
            const needsCompute = candidateVm.state === 'RUNNING' || candidateVm.state === 'PAUSED';
            const check = selectHost(db, {
              vcpu: needsCompute ? candidateVm.vcpu : 0,
              ramGb: needsCompute ? candidateVm.ram_gb : 0,
              storageGb: candidateVm.storage_gb,
              tenantId: candidateVm.tenant_id,
            }, { onlyHostId: coolest.id });

            if (!check.selected) break;

            db.prepare('UPDATE vms SET host_id = ?, updated_at = ? WHERE id = ?').run(coolest.id, vTime, candidateVm.id);
            appendEvent(db, {
              eventType: 'VM_MIGRATED',
              tenantId: candidateVm.tenant_id,
              vmId: candidateVm.id,
              hostId: coolest.id,
              actor: user.email,
              payload: {
                vmName: candidateVm.name,
                fromHostId: hottest.id,
                toHostId: coolest.id,
                ramTransferredGb: needsCompute ? candidateVm.ram_gb : 0,
                downtimeMs: candidateVm.state === 'RUNNING' ? 88 : 0,
                migrationFee: 0,
                reason: 'cluster_rebalance',
              },
            });
            performed.push({ vmId: candidateVm.id, vmName: candidateVm.name, from: hottest.id, to: coolest.id });
          }
        }
        return performed;
      });

      return sendJson(res, 200, { mode, movedCount: moves.length, moves, cluster: getClusterSummary(db) });
    }

    // ── Elasticity & ASG ──────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/elasticity') {
      const policy = getPolicyFromDb(db);
      const cluster = getClusterSummary(db);
      const tenantMap = buildTenantMap(db);
      const asgRows = user.role === 'admin'
        ? db.prepare('SELECT * FROM auto_scale_groups ORDER BY created_at DESC').all()
        : db.prepare('SELECT * FROM auto_scale_groups WHERE tenant_id = ? ORDER BY created_at DESC').all(user.id);

      const asgs = asgRows.map((a) => {
        const replicas = db.prepare("SELECT id, name, host_id, state, cpu_load_pct FROM vms WHERE asg_id = ? AND state != 'TERMINATED'").all(a.id);
        return {
          ...a,
          tenant_name: tenantMap.get(a.tenant_id)?.name || a.tenant_id,
          current_replicas: replicas.length,
          replicas,
        };
      });

      const scaleEvents = db.prepare(`
        SELECT * FROM event_log
        WHERE event_type IN ('HOST_SCALED_OUT', 'HOST_SCALED_IN', 'ASG_SCALED_OUT', 'ASG_SCALED_IN', 'ASG_CONFIGURED')
        ORDER BY seq DESC LIMIT 20
      `).all().map((e) => ({ ...e, payload: JSON.parse(e.payload_json || '{}') }));

      return sendJson(res, 200, { policy, cluster, asgs, scaleEvents });
    }

    if (method === 'PUT' && pathname === '/api/elasticity/policy') {
      assertAdmin(user);
      const body = await readJsonBody(req);
      const current = getPolicyFromDb(db);
      const updated = {
        ...current,
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : current.enabled,
        scaleOutThresholdPct: Number(body.scaleOutThresholdPct ?? current.scaleOutThresholdPct),
        scaleInThresholdPct: Number(body.scaleInThresholdPct ?? current.scaleInThresholdPct),
        maxBurstHosts: Math.max(0, Math.min(4, Number(body.maxBurstHosts ?? current.maxBurstHosts))),
        defaultScheduler: ['best-fit', 'first-fit', 'least-loaded', 'spread'].includes(body.defaultScheduler)
          ? body.defaultScheduler
          : current.defaultScheduler,
      };
      if (updated.scaleInThresholdPct >= updated.scaleOutThresholdPct) {
        throw new HttpError(400, 'Scale-in threshold must be lower than scale-out threshold');
      }
      setSetting(db, 'elasticity_policy', updated);
      appendEvent(db, {
        eventType: 'POLICY_UPDATED',
        actor: user.email,
        payload: updated,
      });
      return sendJson(res, 200, { policy: updated });
    }

    if (method === 'POST' && pathname === '/api/elasticity/evaluate') {
      assertAdmin(user);
      const result = evaluateClusterElasticity(db, user.email, { force: true });
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && pathname === '/api/elasticity/spike') {
      assertAdmin(user);
      // Spawn a burst of small load VMs for the platform tenant (or first tenant) to showcase auto-scaling
      const firstTenant = db.prepare("SELECT id FROM tenants WHERE role = 'tenant' ORDER BY created_at ASC LIMIT 1").get();
      const targetTenantId = firstTenant ? firstTenant.id : user.id;
      const spawned = [];
      const vTime = getVirtualNow(db);

      for (let i = 0; i < 2; i++) {
        const decision = selectHost(db, { vcpu: 8, ramGb: 16, storageGb: 40, tenantId: targetTenantId, strategy: 'least-loaded' });
        let hostId = decision.selected?.hostId;
        if (!hostId) {
          const burst = addBurstHost(db, 'autoscaler', 'traffic_spike_overflow');
          hostId = burst.hostId;
        }
        const vmId = `vm-spk-${crypto.randomBytes(3).toString('hex')}`;
        const name = `load-burst-${Date.now().toString().slice(-3)}-${i + 1}`;
        db.prepare(`
          INSERT INTO vms (id, name, tenant_id, host_id, flavor, vcpu, ram_gb, storage_gb, state, scheduler_strategy, os_image, ip_address, cpu_load_pct, asg_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'large', 8, 16, 40, 'RUNNING', 'least-loaded', 'alpine-3.20', ?, ?, NULL, ?, ?)
        `).run(vmId, name, targetTenantId, hostId, generateIp(db), 86 + Math.floor(Math.random() * 12), vTime, vTime);

        appendEvent(db, {
          eventType: 'VM_CREATED',
          tenantId: targetTenantId,
          vmId,
          hostId,
          actor: 'traffic-simulator',
          payload: { vmName: name, flavor: 'large', vcpu: 8, ramGb: 16, storageGb: 40, hostId, reason: 'simulated_traffic_spike' },
        });
        spawned.push({ vmId, name, hostId });
      }

      const elasticity = evaluateClusterElasticity(db, 'autoscaler', { force: true });
      return sendJson(res, 200, { spawned, elasticity, cluster: getClusterSummary(db) });
    }

    if (method === 'POST' && pathname === '/api/asg') {
      const body = await readJsonBody(req);
      const targetTenantId = user.role === 'admin' && body.tenantId ? body.tenantId : user.id;
      assertCanAccessTenant(user, targetTenantId);
      const name = String(body.name || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
      if (!name) throw new HttpError(400, 'ASG name is required');
      const flavor = VM_FLAVORS.find((f) => f.id === body.flavor) || VM_FLAVORS[1];
      const minReplicas = Math.max(1, Number(body.minReplicas || 1));
      const maxReplicas = Math.max(minReplicas, Math.min(8, Number(body.maxReplicas || 4)));
      const targetCpuPct = Math.max(30, Math.min(95, Number(body.targetCpuPct || 70)));
      const id = `asg_${crypto.randomBytes(4).toString('hex')}`;
      const vTime = getVirtualNow(db);

      db.prepare(`
        INSERT INTO auto_scale_groups (id, name, tenant_id, flavor, vcpu, ram_gb, storage_gb, min_replicas, max_replicas, target_cpu_pct, current_cpu_pct, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 35, ?)
      `).run(id, name, targetTenantId, flavor.id, flavor.vcpu, flavor.ramGb, flavor.storageGb, minReplicas, maxReplicas, targetCpuPct, vTime);

      appendEvent(db, {
        eventType: 'ASG_CONFIGURED',
        tenantId: targetTenantId,
        actor: user.email,
        payload: { asgId: id, name, flavor: flavor.id, minReplicas, maxReplicas, targetCpuPct },
      });
      return sendJson(res, 201, { id, name, minReplicas, maxReplicas, targetCpuPct });
    }

    const asgSimMatch = pathname.match(/^\/api\/asg\/([^/]+)\/simulate$/);
    if (method === 'POST' && asgSimMatch) {
      const asg = db.prepare('SELECT * FROM auto_scale_groups WHERE id = ?').get(asgSimMatch[1]);
      if (!asg) throw new HttpError(404, 'ASG not found');
      assertCanAccessTenant(user, asg.tenant_id);
      const body = await readJsonBody(req);
      const outcome = evaluateAsgScaling(db, asg.id, body.cpuPct ?? 88, user.email);
      return sendJson(res, 200, outcome);
    }

    // ── Billing & Virtual Clock ───────────────────────────────────
    if (method === 'GET' && pathname === '/api/billing') {
      const requestedTenant = urlObj.searchParams.get('tenantId');
      const filter = user.role === 'admin' ? (requestedTenant || null) : user.id;
      const report = computeBillingReport(db, { tenantIdFilter: filter });
      return sendJson(res, 200, report);
    }

    if (method === 'GET' && pathname === '/api/billing/export.csv') {
      const filter = user.role === 'admin' ? null : user.id;
      const report = computeBillingReport(db, { tenantIdFilter: filter });
      const header = ['Tenant', 'VM Name', 'State', 'vCPU-hrs', 'Paused vCPU-hrs', 'RAM GB-hrs', 'SSD GB-hrs', 'Compute (INR)', 'Memory (INR)', 'Storage (INR)', 'Migration Fees (INR)', 'VM Subtotal (INR)'];
      const lines = [header.join(',')];
      for (const t of report.tenants) {
        for (const vm of t.vmBreakdown) {
          lines.push([
            t.tenantName, vm.vmName, vm.state, vm.vcpuHours, vm.pausedVcpuHours, vm.ramGbHours, vm.storageGbHours,
            vm.computeCost, vm.memoryCost, vm.storageCost, vm.migrationFees, vm.subtotal,
          ].map(csvEscape).join(','));
        }
      }
      return sendCsv(res, 'nimbuslab-billing.csv', lines.join('\n'));
    }

    if (method === 'POST' && pathname === '/api/clock/advance') {
      assertAdmin(user);
      const body = await readJsonBody(req);
      const hours = Math.max(1, Math.min(168, Number(body.hours || 6)));
      const currentOffset = Number(getSetting(db, 'virtual_offset_hours', 0)) || 0;
      const nextOffset = currentOffset + hours;
      setSetting(db, 'virtual_offset_hours', nextOffset);
      appendEvent(db, {
        eventType: 'CLOCK_ADVANCED',
        actor: user.email,
        payload: { addedHours: hours, totalVirtualOffsetHours: nextOffset },
      });
      return sendJson(res, 200, {
        addedHours: hours,
        virtualOffsetHours: nextOffset,
        virtualTime: getVirtualNow(db),
      });
    }

    // ── Event Log (Immutable Audit Trail) ─────────────────────────
    if (method === 'GET' && pathname === '/api/events') {
      const typeFilter = urlObj.searchParams.get('type') || '';
      const search = (urlObj.searchParams.get('q') || '').trim().toLowerCase();
      const limit = Math.min(300, Math.max(10, Number(urlObj.searchParams.get('limit') || 100)));

      const rows = user.role === 'admin'
        ? db.prepare('SELECT * FROM event_log ORDER BY seq DESC LIMIT ?').all(limit)
        : db.prepare('SELECT * FROM event_log WHERE tenant_id = ? ORDER BY seq DESC LIMIT ?').all(user.id, limit);

      const tenantMap = buildTenantMap(db);
      const events = rows
        .map((r) => ({
          ...r,
          tenant_name: r.tenant_id ? (tenantMap.get(r.tenant_id)?.name || r.tenant_id) : 'Cluster / System',
          payload: JSON.parse(r.payload_json || '{}'),
        }))
        .filter((e) => {
          if (typeFilter && e.event_type !== typeFilter) return false;
          if (search) {
            const hay = `${e.id} ${e.event_type} ${e.vm_id || ''} ${e.host_id || ''} ${e.actor} ${e.tenant_name} ${e.payload_json}`.toLowerCase();
            return hay.includes(search);
          }
          return true;
        });

      const integrity = verifyEventChain(db);
      return sendJson(res, 200, { events, integrity });
    }

    if (method === 'GET' && pathname === '/api/events/verify') {
      return sendJson(res, 200, verifyEventChain(db));
    }

    if (method === 'GET' && pathname === '/api/events/export.csv') {
      const rows = user.role === 'admin'
        ? db.prepare('SELECT * FROM event_log ORDER BY seq ASC').all()
        : db.prepare('SELECT * FROM event_log WHERE tenant_id = ? ORDER BY seq ASC').all(user.id);
      const header = ['Seq', 'Event ID', 'Virtual Time', 'Event Type', 'Tenant ID', 'VM ID', 'Host ID', 'Actor', 'Payload', 'Event Hash'];
      const lines = [header.join(',')];
      for (const r of rows) {
        lines.push([r.seq, r.id, r.virtual_time, r.event_type, r.tenant_id, r.vm_id, r.host_id, r.actor, r.payload_json, r.event_hash].map(csvEscape).join(','));
      }
      return sendCsv(res, 'nimbuslab-events.csv', lines.join('\n'));
    }

    // ── Tenants & Roll-Number Variant Studio ──────────────────────
    if (method === 'GET' && pathname === '/api/tenants') {
      assertAdmin(user);
      const rows = db.prepare('SELECT * FROM tenants ORDER BY role ASC, created_at ASC').all();
      const tenants = rows.map((t) => ({
        ...sanitizeTenant(t),
        usage: checkTenantQuota(db, t.id, {}).usage,
      }));
      return sendJson(res, 200, { tenants });
    }

    const tenantPatchMatch = pathname.match(/^\/api\/tenants\/([^/]+)\/quota$/);
    if (method === 'PUT' && tenantPatchMatch) {
      assertAdmin(user);
      const tId = tenantPatchMatch[1];
      const body = await readJsonBody(req);
      const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tId);
      if (!t) throw new HttpError(404, 'Tenant not found');
      const maxVms = Math.max(1, Number(body.maxVms ?? t.max_vms));
      const maxVcpu = Math.max(2, Number(body.maxVcpu ?? t.max_vcpu));
      const maxRamGb = Math.max(4, Number(body.maxRamGb ?? t.max_ram_gb));
      const maxStorageGb = Math.max(40, Number(body.maxStorageGb ?? t.max_storage_gb));
      const monthlyBudget = Math.max(100, Number(body.monthlyBudget ?? t.monthly_budget));

      db.prepare('UPDATE tenants SET max_vms = ?, max_vcpu = ?, max_ram_gb = ?, max_storage_gb = ?, monthly_budget = ? WHERE id = ?')
        .run(maxVms, maxVcpu, maxRamGb, maxStorageGb, monthlyBudget, tId);

      appendEvent(db, {
        eventType: 'QUOTA_UPDATED',
        tenantId: tId,
        actor: user.email,
        payload: { maxVms, maxVcpu, maxRamGb, maxStorageGb, monthlyBudget },
      });

      return sendJson(res, 200, { tenant: sanitizeTenant(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tId)) });
    }

    if (method === 'POST' && pathname === '/api/cluster/reset') {
      assertAdmin(user);
      const body = await readJsonBody(req);
      const rr = Number(body.rollSuffix ?? 42);
      const freshDb = resetCluster(rr);
      const admin = freshDb.prepare("SELECT * FROM tenants WHERE role = 'admin' LIMIT 1").get();
      const token = signToken({ sub: admin.id, role: admin.role, email: admin.email });
      return sendJson(res, 200, {
        reset: true,
        variant: getVariantFromDb(freshDb),
        token,
        user: sanitizeTenant(admin),
      });
    }

    throw new HttpError(404, `API endpoint not found: ${method} ${pathname}`);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    const payload = { error: err.message || 'Internal Server Error' };
    if (err instanceof HttpError && err.details) payload.details = err.details;
    if (status === 500) console.error('[NimbusLab API Error]', err);
    return sendJson(res, status, payload);
  }
}
