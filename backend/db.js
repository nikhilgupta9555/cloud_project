/**
 * Relational SQLite storage powered by Node.js built-in node:sqlite.
 * Features an immutable, hash-chained append-only event_log table enforced by SQLite triggers.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { computeVariant } from './variant.js';
import { hashPassword } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDbPath = path.join(__dirname, 'data', 'nimbuslab.db');
export const DB_PATH = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : defaultDbPath;

let dbInstance = null;

export function getDb() {
  if (!dbInstance) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    dbInstance = new DatabaseSync(DB_PATH);
    dbInstance.exec('PRAGMA journal_mode = WAL;');
    dbInstance.exec('PRAGMA foreign_keys = ON;');
    initSchema(dbInstance);
    const hasMeta = dbInstance.prepare("SELECT value FROM settings WHERE key = 'roll_suffix'").get();
    if (!hasMeta) {
      seedCluster(dbInstance, Number(process.env.ROLL_SUFFIX || 42));
    }
  }
  return dbInstance;
}

export function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'tenant')),
      color TEXT NOT NULL DEFAULT '#38bdf8',
      max_vms INTEGER NOT NULL DEFAULT 6,
      max_vcpu INTEGER NOT NULL DEFAULT 24,
      max_ram_gb INTEGER NOT NULL DEFAULT 64,
      max_storage_gb INTEGER NOT NULL DEFAULT 400,
      monthly_budget REAL NOT NULL DEFAULT 2000,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hosts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      zone TEXT NOT NULL,
      total_vcpu INTEGER NOT NULL,
      total_ram_gb INTEGER NOT NULL,
      total_storage_gb INTEGER NOT NULL,
      cpu_overcommit REAL NOT NULL DEFAULT 1.0,
      status TEXT NOT NULL CHECK(status IN ('active', 'maintenance', 'draining', 'offline')),
      is_burst INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS vms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      host_id TEXT,
      flavor TEXT NOT NULL,
      vcpu INTEGER NOT NULL,
      ram_gb INTEGER NOT NULL,
      storage_gb INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('RUNNING', 'STOPPED', 'PAUSED', 'MIGRATING', 'TERMINATED')),
      scheduler_strategy TEXT NOT NULL DEFAULT 'best-fit',
      os_image TEXT NOT NULL DEFAULT 'ubuntu-24.04-lts',
      ip_address TEXT,
      cpu_load_pct REAL NOT NULL DEFAULT 22,
      asg_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      terminated_at TEXT,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (host_id) REFERENCES hosts(id)
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id TEXT PRIMARY KEY,
      vm_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      size_gb REAL NOT NULL,
      created_at TEXT NOT NULL,
      deleted_at TEXT,
      FOREIGN KEY (vm_id) REFERENCES vms(id),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS auto_scale_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      flavor TEXT NOT NULL,
      vcpu INTEGER NOT NULL,
      ram_gb INTEGER NOT NULL,
      storage_gb INTEGER NOT NULL,
      min_replicas INTEGER NOT NULL,
      max_replicas INTEGER NOT NULL,
      target_cpu_pct INTEGER NOT NULL DEFAULT 70,
      current_cpu_pct REAL NOT NULL DEFAULT 32,
      created_at TEXT NOT NULL,
      FOREIGN KEY (tenant_id) REFERENCES tenants(id)
    );

    CREATE TABLE IF NOT EXISTS event_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      timestamp TEXT NOT NULL,
      virtual_time TEXT NOT NULL,
      event_type TEXT NOT NULL,
      tenant_id TEXT,
      vm_id TEXT,
      host_id TEXT,
      actor TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      event_hash TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_vms_tenant ON vms(tenant_id);
    CREATE INDEX IF NOT EXISTS idx_vms_host ON vms(host_id);
    CREATE INDEX IF NOT EXISTS idx_vms_state ON vms(state);
    CREATE INDEX IF NOT EXISTS idx_events_tenant ON event_log(tenant_id);
    CREATE INDEX IF NOT EXISTS idx_events_type ON event_log(event_type);
    CREATE INDEX IF NOT EXISTS idx_events_vm ON event_log(vm_id);

    CREATE TRIGGER IF NOT EXISTS trg_event_log_no_update
    BEFORE UPDATE ON event_log
    BEGIN
      SELECT RAISE(ABORT, 'event_log is immutable: UPDATE is forbidden');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_event_log_no_delete
    BEFORE DELETE ON event_log
    BEGIN
      SELECT RAISE(ABORT, 'event_log is immutable: DELETE is forbidden');
    END;
  `);
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

export function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
}

export function getVirtualNow(db) {
  const offsetHours = Number(getSetting(db, 'virtual_offset_hours', 0)) || 0;
  return new Date(Date.now() + offsetHours * 3600 * 1000).toISOString();
}

export function getVariantFromDb(db) {
  const rr = Number(getSetting(db, 'roll_suffix', 42));
  return computeVariant(rr);
}

export function getPolicyFromDb(db) {
  const variant = getVariantFromDb(db);
  return getSetting(db, 'elasticity_policy', {
    enabled: true,
    scaleOutThresholdPct: variant.cluster.scaleOutThresholdPct,
    scaleInThresholdPct: variant.cluster.scaleInThresholdPct,
    maxBurstHosts: variant.cluster.maxBurstHosts,
    cooldownSeconds: 30,
    defaultScheduler: variant.cluster.defaultScheduler,
    lastScaleActionAt: null,
  });
}

export function computeEventHash({ seq, id, virtual_time, event_type, tenant_id, vm_id, host_id, payload_json, prev_hash }) {
  return crypto
    .createHash('sha256')
    .update(
      `${seq}|${id}|${virtual_time}|${event_type}|${tenant_id ?? ''}|${vm_id ?? ''}|${host_id ?? ''}|${payload_json}|${prev_hash}`
    )
    .digest('hex');
}

export function appendEvent(db, {
  eventType,
  tenantId = null,
  vmId = null,
  hostId = null,
  actor = 'system',
  payload = {},
  virtualTime = null,
}) {
  const last = db.prepare('SELECT seq, event_hash FROM event_log ORDER BY seq DESC LIMIT 1').get();
  const prevHash = last ? last.event_hash : '0'.repeat(64);
  const nextSeq = last ? Number(last.seq) + 1 : 1;
  const id = `evt_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();
  const vTime = virtualTime || getVirtualNow(db);
  const payloadJson = JSON.stringify(payload);
  const eventHash = computeEventHash({
    seq: nextSeq,
    id,
    virtual_time: vTime,
    event_type: eventType,
    tenant_id: tenantId,
    vm_id: vmId,
    host_id: hostId,
    payload_json: payloadJson,
    prev_hash: prevHash,
  });

  db.prepare(`
    INSERT INTO event_log (seq, id, timestamp, virtual_time, event_type, tenant_id, vm_id, host_id, actor, payload_json, prev_hash, event_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(nextSeq, id, now, vTime, eventType, tenantId, vmId, hostId, actor, payloadJson, prevHash, eventHash);

  return { seq: nextSeq, id, timestamp: now, virtual_time: vTime, event_type: eventType, event_hash: eventHash, prev_hash: prevHash };
}

export function verifyEventChain(db) {
  const rows = db.prepare('SELECT * FROM event_log ORDER BY seq ASC').all();
  let expectedPrev = '0'.repeat(64);
  for (const row of rows) {
    if (row.prev_hash !== expectedPrev) {
      return { valid: false, totalEvents: rows.length, brokenAtSeq: row.seq, reason: 'prev_hash mismatch' };
    }
    const recomputed = computeEventHash({
      seq: row.seq,
      id: row.id,
      virtual_time: row.virtual_time,
      event_type: row.event_type,
      tenant_id: row.tenant_id,
      vm_id: row.vm_id,
      host_id: row.host_id,
      payload_json: row.payload_json,
      prev_hash: row.prev_hash,
    });
    if (recomputed !== row.event_hash) {
      return { valid: false, totalEvents: rows.length, brokenAtSeq: row.seq, reason: 'event_hash tampered' };
    }
    expectedPrev = row.event_hash;
  }
  return {
    valid: true,
    totalEvents: rows.length,
    headHash: rows.length ? rows[rows.length - 1].event_hash : expectedPrev,
    verifiedAt: new Date().toISOString(),
  };
}

export function seedCluster(db, rollSuffix = 42) {
  const variant = computeVariant(rollSuffix);
  const now = new Date();
  const hoursAgo = (h) => new Date(now.getTime() - h * 3600 * 1000).toISOString();

  setSetting(db, 'roll_suffix', variant.rollSuffix);
  setSetting(db, 'virtual_offset_hours', 0);
  setSetting(db, 'elasticity_policy', {
    enabled: true,
    scaleOutThresholdPct: variant.cluster.scaleOutThresholdPct,
    scaleInThresholdPct: variant.cluster.scaleInThresholdPct,
    maxBurstHosts: variant.cluster.maxBurstHosts,
    cooldownSeconds: 30,
    defaultScheduler: variant.cluster.defaultScheduler,
    lastScaleActionAt: null,
  });

  // Seed tenants (Admin + 3 ABES clubs/labs)
  const adminPass = hashPassword('NmbLab!Adm#26xQ');
  const tenantPass = hashPassword('NmbLab!Tnt#26kR');
  const q = variant.defaultTenantQuota;

  const tenants = [
    {
      id: 'tnt_admin',
      name: 'NimbusLab Platform Admin',
      slug: 'platform-admin',
      email: 'admin@nimbuslab.local',
      password_hash: adminPass,
      role: 'admin',
      color: '#a78bfa',
      max_vms: 50,
      max_vcpu: 500,
      max_ram_gb: 2048,
      max_storage_gb: 20000,
      monthly_budget: 25000,
      created_at: hoursAgo(72),
    },
    {
      id: 'tnt_robotics',
      name: 'ABES Robotics Club',
      slug: 'robotics-club',
      email: 'robotics@abes.edu',
      password_hash: tenantPass,
      role: 'tenant',
      color: '#38bdf8',
      max_vms: q.maxVms,
      max_vcpu: q.maxVcpu,
      max_ram_gb: q.maxRamGb,
      max_storage_gb: q.maxStorageGb,
      monthly_budget: q.monthlyBudget,
      created_at: hoursAgo(64),
    },
    {
      id: 'tnt_aiml',
      name: 'ABES AI & ML Lab',
      slug: 'aiml-lab',
      email: 'aiml@abes.edu',
      password_hash: tenantPass,
      role: 'tenant',
      color: '#34d399',
      max_vms: q.maxVms,
      max_vcpu: q.maxVcpu,
      max_ram_gb: q.maxRamGb,
      max_storage_gb: q.maxStorageGb,
      monthly_budget: q.monthlyBudget + 500,
      created_at: hoursAgo(60),
    },
    {
      id: 'tnt_devclub',
      name: 'ABES Dev Club',
      slug: 'dev-club',
      email: 'devclub@abes.edu',
      password_hash: tenantPass,
      role: 'tenant',
      color: '#fbbf24',
      max_vms: q.maxVms,
      max_vcpu: q.maxVcpu,
      max_ram_gb: q.maxRamGb,
      max_storage_gb: q.maxStorageGb,
      monthly_budget: q.monthlyBudget,
      created_at: hoursAgo(56),
    },
  ];

  const insertTenant = db.prepare(`
    INSERT INTO tenants (id, name, slug, email, password_hash, role, color, max_vms, max_vcpu, max_ram_gb, max_storage_gb, monthly_budget, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const t of tenants) {
    insertTenant.run(
      t.id, t.name, t.slug, t.email, t.password_hash, t.role, t.color,
      t.max_vms, t.max_vcpu, t.max_ram_gb, t.max_storage_gb, t.monthly_budget, t.created_at
    );
  }

  // Seed physical host pool derived from roll-number variant
  const insertHost = db.prepare(`
    INSERT INTO hosts (id, name, zone, total_vcpu, total_ram_gb, total_storage_gb, cpu_overcommit, status, is_burst, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const hosts = [];
  for (let i = 1; i <= variant.cluster.baseHostCount; i++) {
    const id = `host-${String(i).padStart(2, '0')}`;
    const zone = variant.cluster.zones[(i - 1) % variant.cluster.zones.length];
    insertHost.run(
      id,
      id,
      zone,
      variant.cluster.hostVcpu,
      variant.cluster.hostRamGb,
      variant.cluster.hostStorageGb,
      variant.cluster.cpuOvercommit,
      'active',
      0,
      hoursAgo(72)
    );
    hosts.push({ id, zone });
  }

  appendEvent(db, {
    eventType: 'CLUSTER_INITIALIZED',
    actor: 'system',
    virtualTime: hoursAgo(72),
    payload: {
      rollSuffix: variant.rollSuffixLabel,
      hostCount: variant.cluster.baseHostCount,
      hostVcpu: variant.cluster.hostVcpu,
      hostRamGb: variant.cluster.hostRamGb,
      hostStorageGb: variant.cluster.hostStorageGb,
      cpuOvercommit: variant.cluster.cpuOvercommit,
      defaultScheduler: variant.cluster.defaultScheduler,
    },
  });

  // Seed realistic VMs across tenants and hosts with full event history for rich initial billing
  const hostId = (idx) => hosts[idx % hosts.length].id;
  const seedVms = [
    {
      id: 'vm-ros-ctrl',
      name: 'ros2-controller',
      tenant_id: 'tnt_robotics',
      host_id: hostId(0),
      flavor: 'medium',
      vcpu: 4,
      ram_gb: 8,
      storage_gb: 80,
      state: 'RUNNING',
      scheduler_strategy: 'best-fit',
      os_image: 'ubuntu-24.04-lts',
      ip_address: '10.20.1.11',
      cpu_load_pct: 58,
      startedAgoHours: 36,
    },
    {
      id: 'vm-sim-gz',
      name: 'gazebo-sim-01',
      tenant_id: 'tnt_robotics',
      host_id: hostId(1),
      flavor: 'large',
      vcpu: 8,
      ram_gb: 16,
      storage_gb: 120,
      state: 'STOPPED',
      scheduler_strategy: 'least-loaded',
      os_image: 'ubuntu-22.04-cuda',
      ip_address: '10.20.1.12',
      cpu_load_pct: 0,
      startedAgoHours: 28,
      stoppedAgoHours: 6,
    },
    {
      id: 'vm-ml-train',
      name: 'pytorch-trainer',
      tenant_id: 'tnt_aiml',
      host_id: hostId(0),
      flavor: 'large',
      vcpu: 8,
      ram_gb: 16,
      storage_gb: 160,
      state: 'RUNNING',
      scheduler_strategy: 'best-fit',
      os_image: 'ubuntu-22.04-cuda',
      ip_address: '10.20.2.21',
      cpu_load_pct: 79,
      startedAgoHours: 42,
    },
    {
      id: 'vm-rag-api',
      name: 'rag-inference-api',
      tenant_id: 'tnt_aiml',
      host_id: hostId(2),
      flavor: 'medium',
      vcpu: 4,
      ram_gb: 8,
      storage_gb: 80,
      state: 'RUNNING',
      scheduler_strategy: 'spread',
      os_image: 'debian-12-slim',
      ip_address: '10.20.2.22',
      cpu_load_pct: 46,
      startedAgoHours: 22,
    },
    {
      id: 'vm-portal-web',
      name: 'hackathon-portal',
      tenant_id: 'tnt_devclub',
      host_id: hostId(1),
      flavor: 'small',
      vcpu: 2,
      ram_gb: 4,
      storage_gb: 40,
      state: 'RUNNING',
      scheduler_strategy: 'first-fit',
      os_image: 'alpine-3.20',
      ip_address: '10.20.3.31',
      cpu_load_pct: 34,
      startedAgoHours: 30,
    },
    {
      id: 'vm-ci-runner',
      name: 'ci-build-runner',
      tenant_id: 'tnt_devclub',
      host_id: hostId(2),
      flavor: 'small',
      vcpu: 2,
      ram_gb: 4,
      storage_gb: 40,
      state: 'PAUSED',
      scheduler_strategy: 'least-loaded',
      os_image: 'ubuntu-24.04-lts',
      ip_address: '10.20.3.32',
      cpu_load_pct: 0,
      startedAgoHours: 18,
      pausedAgoHours: 4,
    },
  ];

  const insertVm = db.prepare(`
    INSERT INTO vms (id, name, tenant_id, host_id, flavor, vcpu, ram_gb, storage_gb, state, scheduler_strategy, os_image, ip_address, cpu_load_pct, asg_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
  `);

  for (const vm of seedVms) {
    const createdAt = hoursAgo(vm.startedAgoHours);
    const updatedAt = vm.stoppedAgoHours
      ? hoursAgo(vm.stoppedAgoHours)
      : vm.pausedAgoHours
        ? hoursAgo(vm.pausedAgoHours)
        : createdAt;

    insertVm.run(
      vm.id, vm.name, vm.tenant_id, vm.host_id, vm.flavor,
      vm.vcpu, vm.ram_gb, vm.storage_gb, vm.state, vm.scheduler_strategy,
      vm.os_image, vm.ip_address, vm.cpu_load_pct, createdAt, updatedAt
    );

    appendEvent(db, {
      eventType: 'VM_CREATED',
      tenantId: vm.tenant_id,
      vmId: vm.id,
      hostId: vm.host_id,
      actor: 'seed',
      virtualTime: createdAt,
      payload: {
        vmName: vm.name,
        flavor: vm.flavor,
        vcpu: vm.vcpu,
        ramGb: vm.ram_gb,
        storageGb: vm.storage_gb,
        hostId: vm.host_id,
        strategy: vm.scheduler_strategy,
        osImage: vm.os_image,
      },
    });

    if (vm.stoppedAgoHours) {
      appendEvent(db, {
        eventType: 'VM_STOPPED',
        tenantId: vm.tenant_id,
        vmId: vm.id,
        hostId: vm.host_id,
        actor: 'seed',
        virtualTime: hoursAgo(vm.stoppedAgoHours),
        payload: { vmName: vm.name, reason: 'idle_schedule' },
      });
    } else if (vm.pausedAgoHours) {
      appendEvent(db, {
        eventType: 'VM_PAUSED',
        tenantId: vm.tenant_id,
        vmId: vm.id,
        hostId: vm.host_id,
        actor: 'seed',
        virtualTime: hoursAgo(vm.pausedAgoHours),
        payload: { vmName: vm.name, reason: 'checkpoint' },
      });
    }
  }

  // Record one historical live migration so the Migration & Billing logs showcase it immediately
  if (hosts.length >= 2) {
    appendEvent(db, {
      eventType: 'VM_MIGRATED',
      tenantId: 'tnt_aiml',
      vmId: 'vm-ml-train',
      hostId: hosts[0].id,
      actor: 'admin@nimbuslab.local',
      virtualTime: hoursAgo(10),
      payload: {
        vmName: 'pytorch-trainer',
        fromHostId: hosts[1].id,
        toHostId: hosts[0].id,
        ramTransferredGb: 16,
        downtimeMs: 142,
        reason: 'rebalance_consolidation',
        migrationFee: Number((variant.rateCard.migrationBaseFee + 16 * variant.rateCard.migrationPerGbFee).toFixed(2)),
      },
    });
  }

  // Seed one snapshot
  db.prepare(`
    INSERT INTO snapshots (id, vm_id, tenant_id, name, size_gb, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('snap_ros_base', 'vm-ros-ctrl', 'tnt_robotics', 'pre-competition-v1', 24.5, hoursAgo(16));

  appendEvent(db, {
    eventType: 'SNAPSHOT_CREATED',
    tenantId: 'tnt_robotics',
    vmId: 'vm-ros-ctrl',
    hostId: hostId(0),
    actor: 'robotics@abes.edu',
    virtualTime: hoursAgo(16),
    payload: { snapshotId: 'snap_ros_base', name: 'pre-competition-v1', sizeGb: 24.5 },
  });

  // Seed one Auto-Scaling Group
  db.prepare(`
    INSERT INTO auto_scale_groups (id, name, tenant_id, flavor, vcpu, ram_gb, storage_gb, min_replicas, max_replicas, target_cpu_pct, current_cpu_pct, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('asg_web_edge', 'portal-edge-asg', 'tnt_devclub', 'small', 2, 4, 40, 1, 4, 70, 38, hoursAgo(20));

  appendEvent(db, {
    eventType: 'ASG_CONFIGURED',
    tenantId: 'tnt_devclub',
    actor: 'devclub@abes.edu',
    virtualTime: hoursAgo(20),
    payload: { asgId: 'asg_web_edge', name: 'portal-edge-asg', minReplicas: 1, maxReplicas: 4, targetCpuPct: 70 },
  });
}

export function resetCluster(rollSuffix = 42) {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore close errors
    }
    dbInstance = null;
  }
  for (const ext of ['', '-wal', '-shm']) {
    const file = DB_PATH + ext;
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  }
  const db = getDb();
  if (Number(getSetting(db, 'roll_suffix', -1)) !== Number(rollSuffix % 100)) {
    // Re-seed explicitly with requested suffix
    db.exec('DROP TRIGGER IF EXISTS trg_event_log_no_delete;');
    db.exec('DROP TRIGGER IF EXISTS trg_event_log_no_update;');
    db.exec('DELETE FROM event_log; DELETE FROM snapshots; DELETE FROM auto_scale_groups; DELETE FROM vms; DELETE FROM hosts; DELETE FROM tenants; DELETE FROM settings;');
    initSchema(db);
    seedCluster(db, rollSuffix);
  }
  return db;
}
