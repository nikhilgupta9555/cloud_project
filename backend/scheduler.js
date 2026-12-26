/**
 * NimbusLab VM Placement Scheduler & Host Capacity Calculator.
 * Supports: best-fit (bin packing), first-fit, least-loaded, and spread (anti-affinity).
 */

export function getHostUtilization(db, host, excludeVmId = null) {
  const rows = db.prepare(`
    SELECT id, name, tenant_id, vcpu, ram_gb, storage_gb, state, cpu_load_pct
    FROM vms
    WHERE host_id = ? AND state != 'TERMINATED'
  `).all(host.id);

  let usedVcpu = 0;
  let usedRamGb = 0;
  let usedStorageGb = 0;
  let runningCount = 0;
  let weightedLoadSum = 0;

  const tenantCounts = {};
  const activeVms = [];

  for (const vm of rows) {
    if (excludeVmId && vm.id === excludeVmId) continue;
    activeVms.push(vm);
    tenantCounts[vm.tenant_id] = (tenantCounts[vm.tenant_id] || 0) + 1;
    // Storage stays allocated even when STOPPED or PAUSED
    usedStorageGb += vm.storage_gb;
    // CPU & RAM stay allocated for RUNNING and PAUSED; STOPPED releases compute/memory
    if (vm.state === 'RUNNING' || vm.state === 'PAUSED' || vm.state === 'MIGRATING') {
      usedVcpu += vm.vcpu;
      usedRamGb += vm.ram_gb;
    }
    if (vm.state === 'RUNNING') {
      runningCount += 1;
      weightedLoadSum += (vm.cpu_load_pct || 25) * vm.vcpu;
    }
  }

  const effectiveVcpu = Math.floor(host.total_vcpu * (host.cpu_overcommit || 1.0));
  const freeVcpu = Math.max(0, effectiveVcpu - usedVcpu);
  const freeRamGb = Math.max(0, host.total_ram_gb - usedRamGb);
  const freeStorageGb = Math.max(0, host.total_storage_gb - usedStorageGb);

  const vcpuPct = effectiveVcpu > 0 ? Number(((usedVcpu / effectiveVcpu) * 100).toFixed(1)) : 0;
  const ramPct = host.total_ram_gb > 0 ? Number(((usedRamGb / host.total_ram_gb) * 100).toFixed(1)) : 0;
  const storagePct = host.total_storage_gb > 0 ? Number(((usedStorageGb / host.total_storage_gb) * 100).toFixed(1)) : 0;
  const liveCpuPct = usedVcpu > 0 ? Number(Math.min(100, weightedLoadSum / Math.max(1, usedVcpu)).toFixed(1)) : 0;

  return {
    ...host,
    is_burst: Boolean(host.is_burst),
    effective_vcpu: effectiveVcpu,
    used_vcpu: usedVcpu,
    used_ram_gb: usedRamGb,
    used_storage_gb: usedStorageGb,
    free_vcpu: freeVcpu,
    free_ram_gb: freeRamGb,
    free_storage_gb: freeStorageGb,
    vcpu_pct: vcpuPct,
    ram_pct: ramPct,
    storage_pct: storagePct,
    live_cpu_pct: liveCpuPct,
    vm_count: activeVms.length,
    running_vm_count: runningCount,
    tenant_counts: tenantCounts,
    vms: activeVms,
  };
}

export function getAllHostsWithUtilization(db) {
  const hosts = db.prepare('SELECT * FROM hosts ORDER BY is_burst ASC, name ASC').all();
  return hosts.map((h) => getHostUtilization(db, h));
}

export function getClusterSummary(db) {
  const hosts = getAllHostsWithUtilization(db);
  const activeHosts = hosts.filter((h) => h.status === 'active');

  const totals = activeHosts.reduce(
    (acc, h) => {
      acc.physicalVcpu += h.total_vcpu;
      acc.effectiveVcpu += h.effective_vcpu;
      acc.usedVcpu += h.used_vcpu;
      acc.totalRamGb += h.total_ram_gb;
      acc.usedRamGb += h.used_ram_gb;
      acc.totalStorageGb += h.total_storage_gb;
      acc.usedStorageGb += h.used_storage_gb;
      acc.burstHosts += h.is_burst ? 1 : 0;
      return acc;
    },
    {
      physicalVcpu: 0,
      effectiveVcpu: 0,
      usedVcpu: 0,
      totalRamGb: 0,
      usedRamGb: 0,
      totalStorageGb: 0,
      usedStorageGb: 0,
      burstHosts: 0,
    }
  );

  const vcpuPct = totals.effectiveVcpu > 0 ? Number(((totals.usedVcpu / totals.effectiveVcpu) * 100).toFixed(1)) : 0;
  const ramPct = totals.totalRamGb > 0 ? Number(((totals.usedRamGb / totals.totalRamGb) * 100).toFixed(1)) : 0;
  const storagePct = totals.totalStorageGb > 0 ? Number(((totals.usedStorageGb / totals.totalStorageGb) * 100).toFixed(1)) : 0;
  const pressurePct = Number(Math.max(vcpuPct, ramPct).toFixed(1));

  // Fragmentation metric: 1 - (largest free RAM chunk / total free RAM)
  const totalFreeRam = Math.max(0, totals.totalRamGb - totals.usedRamGb);
  const largestFreeRam = activeHosts.reduce((m, h) => Math.max(m, h.free_ram_gb), 0);
  const fragmentationPct = totalFreeRam > 0 ? Number(((1 - largestFreeRam / totalFreeRam) * 100).toFixed(1)) : 0;

  return {
    totalHosts: hosts.length,
    activeHosts: activeHosts.length,
    maintenanceHosts: hosts.filter((h) => h.status === 'maintenance' || h.status === 'draining').length,
    burstHosts: totals.burstHosts,
    ...totals,
    freeVcpu: Math.max(0, totals.effectiveVcpu - totals.usedVcpu),
    freeRamGb: totalFreeRam,
    freeStorageGb: Math.max(0, totals.totalStorageGb - totals.usedStorageGb),
    vcpuPct,
    ramPct,
    storagePct,
    pressurePct,
    fragmentationPct,
    hosts,
  };
}

/**
 * Evaluate candidate hosts and return the chosen host plus a full scheduling trace.
 */
export function selectHost(db, request, options = {}) {
  const {
    vcpu,
    ramGb,
    storageGb,
    tenantId,
    strategy = 'best-fit',
    preferredHostId = null,
    excludeHostId = null,
    excludeVmId = null,
    preferredZone = null,
  } = request;

  const hosts = getAllHostsWithUtilization(db);
  const trace = [];
  const eligible = [];

  for (const h of hosts) {
    if (options.onlyHostId && h.id !== options.onlyHostId) continue;
    if (h.status !== 'active') {
      trace.push({ hostId: h.id, zone: h.zone, accepted: false, reason: `host status is '${h.status}'` });
      continue;
    }
    if (excludeHostId && h.id === excludeHostId) {
      trace.push({ hostId: h.id, zone: h.zone, accepted: false, reason: 'excluded source host' });
      continue;
    }
    if (preferredZone && h.zone !== preferredZone) {
      trace.push({ hostId: h.id, zone: h.zone, accepted: false, reason: `zone mismatch (${h.zone} != ${preferredZone})` });
      continue;
    }

    // Recompute free space excluding excludeVmId if moving/resizing
    const hu = excludeVmId ? getHostUtilization(db, h, excludeVmId) : h;

    if (hu.free_vcpu < vcpu) {
      trace.push({ hostId: h.id, zone: h.zone, accepted: false, reason: `insufficient vCPU (need ${vcpu}, free ${hu.free_vcpu})` });
      continue;
    }
    if (hu.free_ram_gb < ramGb) {
      trace.push({ hostId: h.id, zone: h.zone, accepted: false, reason: `insufficient RAM (need ${ramGb} GB, free ${hu.free_ram_gb} GB)` });
      continue;
    }
    if (hu.free_storage_gb < storageGb) {
      trace.push({ hostId: h.id, zone: h.zone, accepted: false, reason: `insufficient SSD (need ${storageGb} GB, free ${hu.free_storage_gb} GB)` });
      continue;
    }

    // Compute normalized score (lower is better for internal sort)
    const afterRamFreeRatio = (hu.free_ram_gb - ramGb) / Math.max(1, hu.total_ram_gb);
    const afterCpuFreeRatio = (hu.free_vcpu - vcpu) / Math.max(1, hu.effective_vcpu);
    const currentUtilRatio = Math.max(hu.vcpu_pct, hu.ram_pct) / 100;
    const sameTenantCount = (tenantId && hu.tenant_counts[tenantId]) || 0;

    let score = 0;
    let rationale = '';
    if (strategy === 'best-fit') {
      score = (afterRamFreeRatio * 0.6 + afterCpuFreeRatio * 0.4) * 100;
      rationale = `leaves ${(afterRamFreeRatio * 100).toFixed(0)}% RAM & ${(afterCpuFreeRatio * 100).toFixed(0)}% vCPU slack`;
    } else if (strategy === 'least-loaded') {
      score = currentUtilRatio * 100;
      rationale = `current peak utilization ${Math.max(hu.vcpu_pct, hu.ram_pct).toFixed(1)}%`;
    } else if (strategy === 'spread') {
      score = sameTenantCount * 100 + currentUtilRatio * 30;
      rationale = `${sameTenantCount} same-tenant VM(s), util ${Math.max(hu.vcpu_pct, hu.ram_pct).toFixed(1)}%`;
    } else {
      // first-fit
      score = eligible.length;
      rationale = 'first healthy host with sufficient capacity';
    }

    const candidate = {
      hostId: h.id,
      zone: h.zone,
      accepted: true,
      score: Number(score.toFixed(2)),
      rationale,
      freeVcpuAfter: hu.free_vcpu - vcpu,
      freeRamAfter: hu.free_ram_gb - ramGb,
      freeStorageAfter: hu.free_storage_gb - storageGb,
      host: hu,
    };
    eligible.push(candidate);
    trace.push({
      hostId: h.id,
      zone: h.zone,
      accepted: true,
      score: candidate.score,
      reason: rationale,
      freeVcpu: hu.free_vcpu,
      freeRamGb: hu.free_ram_gb,
      freeStorageGb: hu.free_storage_gb,
    });
  }

  if (preferredHostId) {
    const pinned = eligible.find((c) => c.hostId === preferredHostId);
    if (!pinned) {
      const existingTrace = trace.find((t) => t.hostId === preferredHostId);
      return {
        selected: null,
        strategy: 'pinned',
        trace,
        error: existingTrace ? `Preferred host ${preferredHostId} rejected: ${existingTrace.reason}` : `Host ${preferredHostId} not found`,
      };
    }
    return { selected: pinned, strategy: 'pinned', trace };
  }

  if (!eligible.length) {
    return {
      selected: null,
      strategy,
      trace,
      error: `No eligible host can fit ${vcpu} vCPU / ${ramGb} GB RAM / ${storageGb} GB SSD`,
    };
  }

  if (strategy !== 'first-fit') {
    eligible.sort((a, b) => a.score - b.score || a.hostId.localeCompare(b.hostId));
  }

  return { selected: eligible[0], strategy, trace };
}

export function compareAllStrategies(db, request) {
  const strategies = ['best-fit', 'first-fit', 'least-loaded', 'spread'];
  return strategies.map((strategy) => {
    const res = selectHost(db, { ...request, strategy, preferredHostId: null });
    return {
      strategy,
      selectedHostId: res.selected ? res.selected.hostId : null,
      selectedZone: res.selected ? res.selected.zone : null,
      score: res.selected ? res.selected.score : null,
      rationale: res.selected ? res.selected.rationale : res.error,
      trace: res.trace,
    };
  });
}

export function checkTenantQuota(db, tenantId, delta, excludeVmId = null) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) return { ok: false, error: 'Tenant not found' };

  const active = db.prepare(`
    SELECT id, vcpu, ram_gb, storage_gb
    FROM vms
    WHERE tenant_id = ? AND state != 'TERMINATED'
  `).all(tenantId);

  let vmCount = 0;
  let usedVcpu = 0;
  let usedRamGb = 0;
  let usedStorageGb = 0;

  for (const vm of active) {
    if (excludeVmId && vm.id === excludeVmId) continue;
    vmCount += 1;
    usedVcpu += vm.vcpu;
    usedRamGb += vm.ram_gb;
    usedStorageGb += vm.storage_gb;
  }

  const nextVms = vmCount + (delta.vms || 0);
  const nextVcpu = usedVcpu + (delta.vcpu || 0);
  const nextRam = usedRamGb + (delta.ramGb || 0);
  const nextStorage = usedStorageGb + (delta.storageGb || 0);

  if (nextVms > tenant.max_vms) {
    return { ok: false, error: `Tenant VM quota exceeded (${nextVms}/${tenant.max_vms})` };
  }
  if (nextVcpu > tenant.max_vcpu) {
    return { ok: false, error: `Tenant vCPU quota exceeded (${nextVcpu}/${tenant.max_vcpu} vCPU)` };
  }
  if (nextRam > tenant.max_ram_gb) {
    return { ok: false, error: `Tenant RAM quota exceeded (${nextRam}/${tenant.max_ram_gb} GB)` };
  }
  if (nextStorage > tenant.max_storage_gb) {
    return { ok: false, error: `Tenant storage quota exceeded (${nextStorage}/${tenant.max_storage_gb} GB)` };
  }

  return {
    ok: true,
    usage: { vmCount, usedVcpu, usedRamGb, usedStorageGb },
    limits: {
      maxVms: tenant.max_vms,
      maxVcpu: tenant.max_vcpu,
      maxRamGb: tenant.max_ram_gb,
      maxStorageGb: tenant.max_storage_gb,
    },
  };
}
