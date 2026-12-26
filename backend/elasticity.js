/**
 * Elasticity & Auto-Scaling Engine.
 * Evaluates both physical host pool elasticity (burst hosts) and VM Auto-Scaling Groups (ASG).
 */
import crypto from 'node:crypto';
import { appendEvent, getPolicyFromDb, getVariantFromDb, getVirtualNow, setSetting } from './db.js';
import { getClusterSummary, selectHost } from './scheduler.js';

export function addBurstHost(db, actor = 'autoscaler', reason = 'auto_scale_out') {
  const variant = getVariantFromDb(db);
  const existing = db.prepare('SELECT id, name FROM hosts ORDER BY name ASC').all();
  const maxNum = existing.reduce((m, h) => {
    const match = String(h.name).match(/(\d+)$/);
    return match ? Math.max(m, Number(match[1])) : m;
  }, 0);
  const nextNum = maxNum + 1;
  const hostId = `host-${String(nextNum).padStart(2, '0')}`;
  const zone = variant.cluster.zones[(nextNum - 1) % variant.cluster.zones.length];
  const vTime = getVirtualNow(db);

  db.prepare(`
    INSERT INTO hosts (id, name, zone, total_vcpu, total_ram_gb, total_storage_gb, cpu_overcommit, status, is_burst, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 1, ?)
  `).run(
    hostId,
    hostId,
    zone,
    variant.cluster.hostVcpu,
    variant.cluster.hostRamGb,
    variant.cluster.hostStorageGb,
    variant.cluster.cpuOvercommit,
    vTime
  );

  appendEvent(db, {
    eventType: 'HOST_SCALED_OUT',
    hostId,
    actor,
    payload: {
      hostId,
      zone,
      totalVcpu: variant.cluster.hostVcpu,
      totalRamGb: variant.cluster.hostRamGb,
      totalStorageGb: variant.cluster.hostStorageGb,
      isBurst: true,
      reason,
    },
  });

  return { hostId, zone, isBurst: true };
}

export function evaluateClusterElasticity(db, actor = 'autoscaler', { force = false } = {}) {
  const policy = getPolicyFromDb(db);
  const summary = getClusterSummary(db);
  const variant = getVariantFromDb(db);
  const maxHosts = variant.cluster.baseHostCount + Number(policy.maxBurstHosts || 2);

  if (!policy.enabled && !force) {
    return { action: 'noop', reason: 'Auto-scaling policy is disabled', summary };
  }

  const peakPct = summary.pressurePct;

  // SCALE OUT: pressure above threshold and we can add burst hosts
  if (peakPct >= policy.scaleOutThresholdPct && summary.totalHosts < maxHosts) {
    const created = addBurstHost(db, actor, `pressure ${peakPct}% >= ${policy.scaleOutThresholdPct}%`);
    policy.lastScaleActionAt = getVirtualNow(db);
    setSetting(db, 'elasticity_policy', policy);
    return {
      action: 'scale_out',
      reason: `Cluster pressure ${peakPct}% exceeded scale-out threshold ${policy.scaleOutThresholdPct}%`,
      host: created,
      summary: getClusterSummary(db),
    };
  }

  // SCALE IN: pressure below threshold and there is an empty burst host we can retire
  if (peakPct <= policy.scaleInThresholdPct && summary.burstHosts > 0) {
    const emptyBurst = summary.hosts.find((h) => h.is_burst && h.status === 'active' && h.vm_count === 0);
    if (emptyBurst) {
      db.prepare('DELETE FROM hosts WHERE id = ?').run(emptyBurst.id);
      appendEvent(db, {
        eventType: 'HOST_SCALED_IN',
        hostId: emptyBurst.id,
        actor,
        payload: {
          hostId: emptyBurst.id,
          reason: `pressure ${peakPct}% <= ${policy.scaleInThresholdPct}% and host was empty`,
        },
      });
      policy.lastScaleActionAt = getVirtualNow(db);
      setSetting(db, 'elasticity_policy', policy);
      return {
        action: 'scale_in',
        reason: `Cluster pressure ${peakPct}% below threshold ${policy.scaleInThresholdPct}%; retired idle burst host ${emptyBurst.id}`,
        host: { hostId: emptyBurst.id },
        summary: getClusterSummary(db),
      };
    }
    return {
      action: 'noop',
      reason: `Pressure ${peakPct}% is low, but burst host still carries VMs. Run Rebalance/Consolidate first.`,
      summary,
    };
  }

  return {
    action: 'noop',
    reason: `Cluster pressure ${peakPct}% is within optimal band (${policy.scaleInThresholdPct}%–${policy.scaleOutThresholdPct}%)`,
    summary,
  };
}

export function evaluateAsgScaling(db, asgId, simulatedCpuPct, actor = 'autoscaler') {
  const asg = db.prepare('SELECT * FROM auto_scale_groups WHERE id = ?').get(asgId);
  if (!asg) return { error: 'Auto-scaling group not found' };

  const cpu = Math.max(5, Math.min(100, Number(simulatedCpuPct)));
  db.prepare('UPDATE auto_scale_groups SET current_cpu_pct = ? WHERE id = ?').run(cpu, asgId);

  const activeReplicas = db.prepare(`
    SELECT * FROM vms
    WHERE asg_id = ? AND state != 'TERMINATED'
    ORDER BY created_at DESC
  `).all(asgId);

  const vTime = getVirtualNow(db);

  // Scale out if avg CPU > target and below max_replicas
  if (cpu > asg.target_cpu_pct && activeReplicas.length < asg.max_replicas) {
    const decision = selectHost(db, {
      vcpu: asg.vcpu,
      ramGb: asg.ram_gb,
      storageGb: asg.storage_gb,
      tenantId: asg.tenant_id,
      strategy: 'least-loaded',
    });
    if (!decision.selected) {
      return { action: 'blocked', reason: decision.error, cpuPct: cpu, replicas: activeReplicas.length };
    }

    const vmId = `vm-asg-${crypto.randomBytes(3).toString('hex')}`;
    const vmName = `${asg.name}-${activeReplicas.length + 1}`;
    const ip = `10.20.9.${10 + Math.floor(Math.random() * 200)}`;
    db.prepare(`
      INSERT INTO vms (id, name, tenant_id, host_id, flavor, vcpu, ram_gb, storage_gb, state, scheduler_strategy, os_image, ip_address, cpu_load_pct, asg_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', 'least-loaded', 'alpine-3.20', ?, ?, ?, ?, ?)
    `).run(
      vmId, vmName, asg.tenant_id, decision.selected.hostId, asg.flavor,
      asg.vcpu, asg.ram_gb, asg.storage_gb, ip, Math.max(25, Math.round(cpu * 0.7)), asg.id, vTime, vTime
    );

    appendEvent(db, {
      eventType: 'VM_CREATED',
      tenantId: asg.tenant_id,
      vmId,
      hostId: decision.selected.hostId,
      actor,
      payload: {
        vmName,
        flavor: asg.flavor,
        vcpu: asg.vcpu,
        ramGb: asg.ram_gb,
        storageGb: asg.storage_gb,
        hostId: decision.selected.hostId,
        strategy: 'least-loaded',
        asgId: asg.id,
        triggerCpuPct: cpu,
      },
    });

    appendEvent(db, {
      eventType: 'ASG_SCALED_OUT',
      tenantId: asg.tenant_id,
      vmId,
      hostId: decision.selected.hostId,
      actor,
      payload: { asgId: asg.id, name: asg.name, cpuPct: cpu, targetCpuPct: asg.target_cpu_pct, replicas: activeReplicas.length + 1 },
    });

    return {
      action: 'scale_out',
      vmId,
      vmName,
      hostId: decision.selected.hostId,
      cpuPct: cpu,
      replicas: activeReplicas.length + 1,
    };
  }

  // Scale in if CPU < 40% of target and above min_replicas
  const scaleInCpu = Math.max(15, asg.target_cpu_pct * 0.45);
  if (cpu < scaleInCpu && activeReplicas.length > asg.min_replicas) {
    const victim = activeReplicas[0];
    db.prepare("UPDATE vms SET state = 'TERMINATED', terminated_at = ?, updated_at = ?, cpu_load_pct = 0 WHERE id = ?")
      .run(vTime, vTime, victim.id);

    appendEvent(db, {
      eventType: 'VM_TERMINATED',
      tenantId: victim.tenant_id,
      vmId: victim.id,
      hostId: victim.host_id,
      actor,
      payload: { vmName: victim.name, asgId: asg.id, reason: 'asg_scale_in', cpuPct: cpu },
    });
    appendEvent(db, {
      eventType: 'ASG_SCALED_IN',
      tenantId: victim.tenant_id,
      vmId: victim.id,
      hostId: victim.host_id,
      actor,
      payload: { asgId: asg.id, name: asg.name, cpuPct: cpu, replicas: activeReplicas.length - 1 },
    });
    return {
      action: 'scale_in',
      vmId: victim.id,
      vmName: victim.name,
      cpuPct: cpu,
      replicas: activeReplicas.length - 1,
    };
  }

  return {
    action: 'steady',
    cpuPct: cpu,
    replicas: activeReplicas.length,
    reason: `CPU ${cpu}% does not breach ASG scale band (${Math.round(scaleInCpu)}%–${asg.target_cpu_pct}%)`,
  };
}
