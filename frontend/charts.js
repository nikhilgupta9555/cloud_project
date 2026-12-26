/**
 * Lightweight, crisp SVG chart components (zero charting dependencies).
 */

export function renderDonutGauge({ pct = 0, label = '', sub = '', color = '#38bdf8', size = 124 }) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const stroke = 11;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const dash = (clamped / 100) * circ;
  const tone = clamped >= 85 ? '#ef4444' : clamped >= 70 ? '#f59e0b' : color;

  return `
    <div style="display:flex;flex-direction:column;align-items:center;gap:6px;">
      <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
        <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="var(--bg-input)" stroke-width="${stroke}" />
        <circle
          cx="${size / 2}" cy="${size / 2}" r="${r}"
          fill="none" stroke="${tone}" stroke-width="${stroke}"
          stroke-linecap="round"
          stroke-dasharray="${dash.toFixed(2)} ${circ.toFixed(2)}"
          transform="rotate(-90 ${size / 2} ${size / 2})"
        />
        <text x="50%" y="50%" dominant-baseline="central" text-anchor="middle"
              fill="var(--text-strong)" font-size="20" font-weight="700" font-family="var(--font-mono)">
          ${clamped.toFixed(0)}%
        </text>
      </svg>
      <div style="text-align:center;">
        <div style="font-size:12.5px;font-weight:600;color:var(--text-strong);">${label}</div>
        <div style="font-size:11px;color:var(--text-muted);">${sub}</div>
      </div>
    </div>
  `;
}

export function renderCostBreakdownBars(tenants = [], symbol = '₹') {
  if (!tenants.length) {
    return `<div class="empty-state">No metered tenant spend recorded yet.</div>`;
  }
  const maxVal = Math.max(1, ...tenants.map((t) => t.grossTotal));
  return `
    <div style="display:flex;flex-direction:column;gap:14px;">
      ${tenants
        .map((t) => {
          const wCompute = (t.computeCost / maxVal) * 100;
          const wMem = (t.memoryCost / maxVal) * 100;
          const wStore = ((t.storageCost + t.snapshotCost) / maxVal) * 100;
          const wMig = (t.migrationFees / maxVal) * 100;
          return `
            <div>
              <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:5px;">
                <span style="font-size:12.5px;font-weight:600;color:var(--text-strong);display:flex;align-items:center;gap:7px;">
                  <span style="width:9px;height:9px;border-radius:3px;background:${t.color};display:inline-block;"></span>
                  ${t.tenantName}
                </span>
                <span class="mono" style="font-size:12px;color:var(--text-strong);">
                  ${symbol}${t.netTotal.toFixed(2)} <span style="color:var(--text-dim);">net</span>
                </span>
              </div>
              <div class="meter-track" style="height:12px;">
                <div class="meter-seg" style="width:${wCompute}%;background:#38bdf8;" title="Compute: ${symbol}${t.computeCost.toFixed(2)}"></div>
                <div class="meter-seg" style="width:${wMem}%;background:#a78bfa;" title="Memory: ${symbol}${t.memoryCost.toFixed(2)}"></div>
                <div class="meter-seg" style="width:${wStore}%;background:#34d399;" title="Storage + Snapshots: ${symbol}${(t.storageCost + t.snapshotCost).toFixed(2)}"></div>
                <div class="meter-seg" style="width:${wMig}%;background:#f59e0b;" title="Migrations: ${symbol}${t.migrationFees.toFixed(2)}"></div>
              </div>
            </div>
          `;
        })
        .join('')}
      <div style="display:flex;flex-wrap:wrap;gap:14px;font-size:11.5px;color:var(--text-muted);padding-top:4px;">
        <span><span style="color:#38bdf8;">■</span> Compute</span>
        <span><span style="color:#a78bfa;">■</span> Memory</span>
        <span><span style="color:#34d399;">■</span> Storage &amp; Snapshots</span>
        <span><span style="color:#f59e0b;">■</span> Migrations</span>
      </div>
    </div>
  `;
}

export function renderHostComparisonChart(hosts = [], policy = { scaleOutThresholdPct: 75, scaleInThresholdPct: 25 }) {
  if (!hosts.length) return '';
  const w = 540;
  const h = 190;
  const padL = 38;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const groupW = plotW / hosts.length;
  const barW = Math.min(26, groupW * 0.3);

  const yPos = (pct) => padT + plotH - (Math.min(100, Math.max(0, pct)) / 100) * plotH;
  const outY = yPos(policy.scaleOutThresholdPct);
  const inY = yPos(policy.scaleInThresholdPct);

  const bars = hosts
    .map((host, i) => {
      const cx = padL + i * groupW + groupW / 2;
      const cpuY = yPos(host.vcpu_pct);
      const ramY = yPos(host.ram_pct);
      return `
        <g>
          <rect x="${cx - barW - 2}" y="${cpuY}" width="${barW}" height="${padT + plotH - cpuY}" rx="4" fill="#38bdf8" opacity="0.9">
            <title>${host.name} vCPU: ${host.vcpu_pct}%</title>
          </rect>
          <rect x="${cx + 2}" y="${ramY}" width="${barW}" height="${padT + plotH - ramY}" rx="4" fill="#a78bfa" opacity="0.9">
            <title>${host.name} RAM: ${host.ram_pct}%</title>
          </rect>
          <text x="${cx}" y="${h - 14}" text-anchor="middle" fill="var(--text-muted)" font-size="11" font-family="var(--font-mono)">
            ${host.name}${host.is_burst ? '*' : ''}
          </text>
        </g>
      `;
    })
    .join('');

  return `
    <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;display:block;">
      ${[0, 25, 50, 75, 100]
        .map(
          (tick) => `
          <line x1="${padL}" y1="${yPos(tick)}" x2="${w - padR}" y2="${yPos(tick)}" stroke="var(--border)" stroke-width="1" />
          <text x="${padL - 6}" y="${yPos(tick) + 4}" text-anchor="end" fill="var(--text-dim)" font-size="10" font-family="var(--font-mono)">${tick}%</text>
        `
        )
        .join('')}
      <line x1="${padL}" y1="${outY}" x2="${w - padR}" y2="${outY}" stroke="#ef4444" stroke-dasharray="4 4" stroke-width="1.3" />
      <text x="${w - padR}" y="${outY - 4}" text-anchor="end" fill="#ef4444" font-size="10" font-weight="600">scale-out ${policy.scaleOutThresholdPct}%</text>
      <line x1="${padL}" y1="${inY}" x2="${w - padR}" y2="${inY}" stroke="#22c55e" stroke-dasharray="4 4" stroke-width="1.2" />
      <text x="${w - padR}" y="${inY - 4}" text-anchor="end" fill="#22c55e" font-size="10" font-weight="600">scale-in ${policy.scaleInThresholdPct}%</text>
      ${bars}
    </svg>
    <div style="display:flex;gap:14px;font-size:11.5px;color:var(--text-muted);margin-top:4px;">
      <span><span style="color:#38bdf8;">■</span> vCPU Allocated</span>
      <span><span style="color:#a78bfa;">■</span> RAM Allocated</span>
      <span>* Elastic burst host</span>
    </div>
  `;
}
