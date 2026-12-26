/**
 * Pure Event-Sourced Billing Engine.
 * Reconstructs every tenant's exact resource usage and invoice STRICTLY by replaying
 * the immutable append-only `event_log` — never from mutable VM table state.
 */
import { getVariantFromDb, getVirtualNow, verifyEventChain } from './db.js';

function round2(n) {
  return Number((Number(n) || 0).toFixed(2));
}

function round3(n) {
  return Number((Number(n) || 0).toFixed(3));
}

export function computeBillingReport(db, { tenantIdFilter = null } = {}) {
  const variant = getVariantFromDb(db);
  const rates = variant.rateCard;
  const nowIso = getVirtualNow(db);
  const nowMs = Date.parse(nowIso);

  const tenants = db.prepare(`
    SELECT id, name, slug, email, role, color, monthly_budget
    FROM tenants
    WHERE role = 'tenant'
    ORDER BY name ASC
  `).all();

  const tenantMap = new Map();
  for (const t of tenants) {
    if (tenantIdFilter && t.id !== tenantIdFilter) continue;
    tenantMap.set(t.id, {
      tenantId: t.id,
      tenantName: t.name,
      color: t.color,
      monthlyBudget: t.monthly_budget,
      vcpuHours: 0,
      pausedVcpuHours: 0,
      ramGbHours: 0,
      storageGbHours: 0,
      snapshotGbHours: 0,
      migrationCount: 0,
      migrationFees: 0,
      computeCost: 0,
      memoryCost: 0,
      storageCost: 0,
      snapshotCost: 0,
      grossTotal: 0,
      freeTierCreditApplied: 0,
      netTotal: 0,
      budgetUsedPct: 0,
      vmBreakdown: [],
      eventCount: 0,
    });
  }

  const events = db.prepare('SELECT * FROM event_log ORDER BY seq ASC').all();

  // Reconstructed state strictly from events
  const vmStates = new Map(); // vmId -> { tenantId, vmName, state, vcpu, ramGb, storageGb, lastTsMs, vcpuH, pausedVcpuH, ramH, storageH, migFees }
  const snapshotStates = new Map(); // snapId -> { tenantId, sizeGb, createdMs, deletedMs }

  function accrueVm(vm, untilMs) {
    if (!vm || vm.state === 'TERMINATED') return;
    const elapsedHours = Math.max(0, (untilMs - vm.lastTsMs) / 3600000);
    if (elapsedHours <= 0) return;

    // Persistent disk is billed in RUNNING, PAUSED, and STOPPED states
    vm.storageH += vm.storageGb * elapsedHours;

    if (vm.state === 'RUNNING' || vm.state === 'MIGRATING') {
      vm.vcpuH += vm.vcpu * elapsedHours;
      vm.ramH += vm.ramGb * elapsedHours;
    } else if (vm.state === 'PAUSED') {
      vm.pausedVcpuH += vm.vcpu * elapsedHours;
      vm.ramH += vm.ramGb * elapsedHours;
    }
    vm.lastTsMs = untilMs;
  }

  for (const evt of events) {
    const evtMs = Date.parse(evt.virtual_time);
    let payload = {};
    try {
      payload = JSON.parse(evt.payload_json || '{}');
    } catch {
      payload = {};
    }

    if (evt.tenant_id && tenantMap.has(evt.tenant_id)) {
      tenantMap.get(evt.tenant_id).eventCount += 1;
    }

    switch (evt.event_type) {
      case 'VM_CREATED': {
        vmStates.set(evt.vm_id, {
          vmId: evt.vm_id,
          vmName: payload.vmName || evt.vm_id,
          tenantId: evt.tenant_id,
          state: 'RUNNING',
          vcpu: Number(payload.vcpu || 0),
          ramGb: Number(payload.ramGb || 0),
          storageGb: Number(payload.storageGb || 0),
          lastTsMs: evtMs,
          vcpuH: 0,
          pausedVcpuH: 0,
          ramH: 0,
          storageH: 0,
          migFees: 0,
          migCount: 0,
        });
        break;
      }
      case 'VM_STARTED':
      case 'VM_RESUMED': {
        const vm = vmStates.get(evt.vm_id);
        if (vm) {
          accrueVm(vm, evtMs);
          vm.state = 'RUNNING';
        }
        break;
      }
      case 'VM_STOPPED': {
        const vm = vmStates.get(evt.vm_id);
        if (vm) {
          accrueVm(vm, evtMs);
          vm.state = 'STOPPED';
        }
        break;
      }
      case 'VM_PAUSED': {
        const vm = vmStates.get(evt.vm_id);
        if (vm) {
          accrueVm(vm, evtMs);
          vm.state = 'PAUSED';
        }
        break;
      }
      case 'VM_RESIZED': {
        const vm = vmStates.get(evt.vm_id);
        if (vm) {
          accrueVm(vm, evtMs);
          vm.vcpu = Number(payload.newVcpu ?? vm.vcpu);
          vm.ramGb = Number(payload.newRamGb ?? vm.ramGb);
          vm.storageGb = Number(payload.newStorageGb ?? vm.storageGb);
        }
        break;
      }
      case 'VM_MIGRATED': {
        const vm = vmStates.get(evt.vm_id);
        if (vm) {
          accrueVm(vm, evtMs);
          const fee = payload.migrationFee !== undefined
            ? Number(payload.migrationFee)
            : round2(rates.migrationBaseFee + Number(payload.ramTransferredGb || vm.ramGb) * rates.migrationPerGbFee);
          vm.migFees += fee;
          vm.migCount += 1;
        }
        break;
      }
      case 'VM_TERMINATED': {
        const vm = vmStates.get(evt.vm_id);
        if (vm) {
          accrueVm(vm, evtMs);
          vm.state = 'TERMINATED';
        }
        break;
      }
      case 'SNAPSHOT_CREATED': {
        if (payload.snapshotId) {
          snapshotStates.set(payload.snapshotId, {
            tenantId: evt.tenant_id,
            sizeGb: Number(payload.sizeGb || 0),
            createdMs: evtMs,
            deletedMs: null,
          });
        }
        break;
      }
      case 'SNAPSHOT_DELETED': {
        const snap = snapshotStates.get(payload.snapshotId);
        if (snap && snap.deletedMs === null) {
          snap.deletedMs = evtMs;
        }
        break;
      }
      default:
        break;
    }
  }

  // Final accrual up to virtual now
  for (const vm of vmStates.values()) {
    accrueVm(vm, nowMs);
    const summary = tenantMap.get(vm.tenantId);
    if (!summary) continue;

    const computeCost = vm.vcpuH * rates.vcpuHourlyRate + vm.pausedVcpuH * rates.vcpuHourlyRate * rates.pausedCpuDiscount;
    const memoryCost = vm.ramH * rates.ramGbHourlyRate;
    const storageCost = vm.storageH * rates.storageGbHourlyRate;
    const vmTotal = computeCost + memoryCost + storageCost + vm.migFees;

    summary.vcpuHours += vm.vcpuH;
    summary.pausedVcpuHours += vm.pausedVcpuH;
    summary.ramGbHours += vm.ramH;
    summary.storageGbHours += vm.storageH;
    summary.migrationCount += vm.migCount;
    summary.migrationFees += vm.migFees;
    summary.computeCost += computeCost;
    summary.memoryCost += memoryCost;
    summary.storageCost += storageCost;

    summary.vmBreakdown.push({
      vmId: vm.vmId,
      vmName: vm.vmName,
      state: vm.state,
      vcpu: vm.vcpu,
      ramGb: vm.ramGb,
      storageGb: vm.storageGb,
      vcpuHours: round2(vm.vcpuH),
      pausedVcpuHours: round2(vm.pausedVcpuH),
      ramGbHours: round2(vm.ramH),
      storageGbHours: round2(vm.storageH),
      computeCost: round2(computeCost),
      memoryCost: round2(memoryCost),
      storageCost: round2(storageCost),
      migrationFees: round2(vm.migFees),
      subtotal: round2(vmTotal),
    });
  }

  for (const snap of snapshotStates.values()) {
    const summary = tenantMap.get(snap.tenantId);
    if (!summary) continue;
    const endMs = snap.deletedMs ?? nowMs;
    const hours = Math.max(0, (endMs - snap.createdMs) / 3600000);
    const gbHours = snap.sizeGb * hours;
    summary.snapshotGbHours += gbHours;
    summary.snapshotCost += gbHours * rates.snapshotGbHourlyRate;
  }

  let totalClusterRevenue = 0;
  let totalGross = 0;

  const tenantInvoices = Array.from(tenantMap.values()).map((s) => {
    const gross = s.computeCost + s.memoryCost + s.storageCost + s.snapshotCost + s.migrationFees;
    const credit = Math.min(gross, rates.freeTierCredit);
    const net = Math.max(0, gross - credit);
    totalGross += gross;
    totalClusterRevenue += net;

    return {
      ...s,
      vcpuHours: round2(s.vcpuHours),
      pausedVcpuHours: round2(s.pausedVcpuHours),
      ramGbHours: round2(s.ramGbHours),
      storageGbHours: round2(s.storageGbHours),
      snapshotGbHours: round2(s.snapshotGbHours),
      migrationFees: round2(s.migrationFees),
      computeCost: round2(s.computeCost),
      memoryCost: round2(s.memoryCost),
      storageCost: round2(s.storageCost),
      snapshotCost: round2(s.snapshotCost),
      grossTotal: round2(gross),
      freeTierCreditApplied: round2(credit),
      netTotal: round2(net),
      budgetUsedPct: s.monthlyBudget > 0 ? round2((net / s.monthlyBudget) * 100) : 0,
      vmBreakdown: s.vmBreakdown.sort((a, b) => b.subtotal - a.subtotal),
    };
  });

  const chainCheck = verifyEventChain(db);

  return {
    generatedAt: new Date().toISOString(),
    virtualTime: nowIso,
    currency: variant.currency,
    currencySymbol: variant.currencySymbol,
    rateCard: {
      ...rates,
      storageGbHourlyRate: round3(rates.storageGbHourlyRate),
      snapshotGbHourlyRate: round3(rates.snapshotGbHourlyRate),
    },
    replayedEventCount: events.length,
    ledgerIntegrity: chainCheck,
    totalGross: round2(totalGross),
    totalNetRevenue: round2(totalClusterRevenue),
    tenants: tenantInvoices,
  };
}
