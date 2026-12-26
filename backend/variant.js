/**
 * Personal Variant Calculator derived deterministically from the
 * last two digits of the student's roll number (RR = 00..99).
 */

export function normalizeRollSuffix(input) {
  const n = Number.parseInt(String(input ?? 42).replace(/\D/g, ''), 10);
  if (Number.isNaN(n)) return 42;
  return Math.max(0, Math.min(99, n % 100));
}

export function computeVariant(rollSuffixInput = 42) {
  const rr = normalizeRollSuffix(rollSuffixInput);
  const baseHostCount = 3 + (rr % 3); // 3, 4, or 5 initial physical servers
  const maxBurstHosts = 2 + (rr % 2); // 2 or 3 extra elastic hosts
  const hostVcpu = 16 + (rr % 3) * 8; // 16, 24, or 32 vCPU per host
  const hostRamGb = 64 + (rr % 4) * 32; // 64, 96, 128, or 160 GB RAM per host
  const hostStorageGb = 500 + (rr % 3) * 250; // 500, 750, or 1000 GB SSD per host
  const overcommitOptions = [1.0, 1.25, 1.5];
  const cpuOvercommit = overcommitOptions[rr % overcommitOptions.length];

  const totalBaseVcpu = baseHostCount * hostVcpu;
  const totalBaseRamGb = baseHostCount * hostRamGb;
  const totalBaseStorageGb = baseHostCount * hostStorageGb;

  const tenantMaxVms = 4 + (rr % 5); // 4..8 VMs per default tenant
  const tenantMaxVcpu = Math.max(8, Math.floor(totalBaseVcpu * 0.45));
  const tenantMaxRamGb = Math.max(16, Math.floor(totalBaseRamGb * 0.45));
  const tenantMaxStorageGb = Math.max(120, Math.floor(totalBaseStorageGb * 0.45));

  // Rate card in ABES Cloud INR (₹) per hour / unit
  const vcpuHourlyRate = Number((1.2 + (rr % 5) * 0.15).toFixed(2));
  const ramGbHourlyRate = Number((0.45 + (rr % 4) * 0.05).toFixed(2));
  const storageGbHourlyRate = Number((0.02 + (rr % 3) * 0.005).toFixed(3));
  const snapshotGbHourlyRate = Number((storageGbHourlyRate * 0.6).toFixed(3));
  const migrationBaseFee = Number((4 + (rr % 4) * 1.5).toFixed(2));
  const migrationPerGbFee = Number((0.25 + (rr % 3) * 0.1).toFixed(2));

  const scaleOutThresholdPct = 70 + (rr % 3) * 5; // 70, 75, or 80%
  const scaleInThresholdPct = 20 + (rr % 3) * 5; // 20, 25, or 30%

  const defaultStrategies = ['best-fit', 'first-fit', 'least-loaded', 'spread'];
  const defaultScheduler = defaultStrategies[rr % defaultStrategies.length];

  return {
    rollSuffix: rr,
    rollSuffixLabel: String(rr).padStart(2, '0'),
    currency: 'INR',
    currencySymbol: '₹',
    cluster: {
      baseHostCount,
      maxBurstHosts,
      maxTotalHosts: baseHostCount + maxBurstHosts,
      hostVcpu,
      hostRamGb,
      hostStorageGb,
      cpuOvercommit,
      zones: ['az-a', 'az-b'],
      defaultScheduler,
      scaleOutThresholdPct,
      scaleInThresholdPct,
    },
    defaultTenantQuota: {
      maxVms: tenantMaxVms,
      maxVcpu: tenantMaxVcpu,
      maxRamGb: tenantMaxRamGb,
      maxStorageGb: tenantMaxStorageGb,
      monthlyBudget: 1500 + (rr % 6) * 250,
    },
    rateCard: {
      vcpuHourlyRate,
      ramGbHourlyRate,
      storageGbHourlyRate,
      snapshotGbHourlyRate,
      migrationBaseFee,
      migrationPerGbFee,
      pausedCpuDiscount: 0.5, // 50% discount on vCPU while paused (memory stays reserved)
      freeTierCredit: 50 + (rr % 5) * 10, // ₹50–₹90 monthly credit per tenant
    },
  };
}

export const VM_FLAVORS = [
  { id: 'nano', label: 'n1.nano', vcpu: 1, ramGb: 2, storageGb: 20, desc: 'Micro services & bots' },
  { id: 'small', label: 's1.small', vcpu: 2, ramGb: 4, storageGb: 40, desc: 'Web APIs & staging' },
  { id: 'medium', label: 'm1.medium', vcpu: 4, ramGb: 8, storageGb: 80, desc: 'App servers & queues' },
  { id: 'large', label: 'l1.large', vcpu: 8, ramGb: 16, storageGb: 160, desc: 'Databases & analytics' },
  { id: 'xlarge', label: 'x1.xlarge', vcpu: 12, ramGb: 32, storageGb: 250, desc: 'ML training & heavy compute' },
];
