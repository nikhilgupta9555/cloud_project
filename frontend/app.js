/**
 * NimbusLab Mini IaaS Cloud Console — Main SPA Controller.
 */
import { apiFetch, downloadCsv, getToken, setToken } from './api.js';
import { renderCostBreakdownBars, renderDonutGauge, renderHostComparisonChart } from './charts.js';

const state = {
  meta: null,
  metaStatus: 'loading',
  metaError: '',
  user: null,
  displayName: localStorage.getItem('nimbuslab_display_name') || '',
  authTab: 'login',
  view: 'overview',
  theme: localStorage.getItem('nimbuslab_theme') || 'dark',
  mobileNavOpen: false,

  overview: null,
  vms: [],
  vmFilterState: 'ACTIVE',
  vmSearch: '',
  hostsData: null,
  elasticityData: null,
  billingData: null,
  eventsData: null,
  eventFilterType: '',
  eventSearch: '',
  expandedEventSeq: null,
  snapshots: [],
  tenants: [],
  variantPreview: null,
  variantInputRr: 42,
  schedulerSim: null,
  schedulerSimReq: { vcpu: 4, ramGb: 8, storageGb: 80, preferredZone: '' },
};

const NAV_ITEMS = [
  { id: 'overview', label: 'Overview', group: 'Console', icon: '◈' },
  { id: 'vms', label: 'Virtual Machines', group: 'Console', icon: '⬡' },
  { id: 'hosts', label: 'Host Pool', group: 'Infrastructure', icon: '▤' },
  { id: 'scheduler', label: 'Scheduler & Migrate', group: 'Infrastructure', icon: '⇄' },
  { id: 'elasticity', label: 'Elasticity & ASG', group: 'Infrastructure', icon: '⟰' },
  { id: 'billing', label: 'Billing & Metering', group: 'Governance', icon: '₹' },
  { id: 'events', label: 'Event Log', group: 'Governance', icon: '☰' },
  { id: 'tenants', label: 'Tenants & Variant', group: 'Governance', icon: '⚙' },
];

// ── Utilities ─────────────────────────────────────────────
function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function fmtMoney(n, sym = '₹') {
  return `${sym}${Number(n || 0).toFixed(2)}`;
}

function statePill(s) {
  const map = {
    RUNNING: 'pill-green',
    PAUSED: 'pill-amber',
    STOPPED: 'pill-blue',
    MIGRATING: 'pill-violet',
    TERMINATED: 'pill-red',
    active: 'pill-green',
    maintenance: 'pill-amber',
    draining: 'pill-red',
  };
  return `<span class="pill ${map[s] || ''}"><span class="dot"></span>${esc(s)}</span>`;
}

function meterClass(pct) {
  if (pct >= 85) return 'danger';
  if (pct >= 70) return 'warn';
  return '';
}

function eventPill(type) {
  if (type.includes('TERMINAT') || type.includes('DELETED')) return 'pill-red';
  if (type.includes('MIGRAT')) return 'pill-violet';
  if (type.includes('SCALED') || type.includes('CLOCK')) return 'pill-amber';
  if (type.includes('CREATED') || type.includes('STARTED') || type.includes('RESUMED') || type.includes('ACTIVATED')) return 'pill-green';
  return 'pill-blue';
}

function showToast(message, type = 'info') {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<span style="font-weight:700;">${type === 'success' ? '✓' : type === 'error' ? '!' : 'i'}</span><span>${esc(message)}</span>`;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function closeModal() {
  const root = document.getElementById('modal-root');
  if (root) root.innerHTML = '';
}

function openModal({ title, bodyHtml, footerHtml = '', size = '' }) {
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal ${size}" role="dialog" aria-modal="true">
        <div class="modal-header">
          <h3>${esc(title)}</h3>
          <button class="btn btn-ghost btn-sm" id="modal-close-btn" aria-label="Close">✕</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
        ${footerHtml ? `<div class="modal-footer">${footerHtml}</div>` : ''}
      </div>
    </div>
  `;
  document.getElementById('modal-close-btn')?.addEventListener('click', closeModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });
}

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('nimbuslab_theme', theme);
}

// ── Data Loading ──────────────────────────────────────────
async function refreshCurrentView({ silent = false } = {}) {
  if (!state.user) return;
  try {
    const [overview, vmsRes] = await Promise.all([
      apiFetch('/api/overview'),
      apiFetch('/api/vms'),
    ]);
    state.overview = overview;
    state.vms = vmsRes.vms || [];
    state.variantInputRr = overview.variant.rollSuffix;

    if (state.view === 'hosts' || state.view === 'scheduler') {
      state.hostsData = await apiFetch('/api/hosts');
    }
    if (state.view === 'scheduler') {
      const [ev, sim] = await Promise.all([
        apiFetch('/api/events?type=VM_MIGRATED&limit=40'),
        apiFetch('/api/vms/preview', { method: 'POST', body: state.schedulerSimReq }),
      ]);
      state.eventsData = ev;
      state.schedulerSim = sim;
    }
    if (state.view === 'elasticity') {
      state.elasticityData = await apiFetch('/api/elasticity');
    }
    if (state.view === 'billing') {
      const [bill, snaps] = await Promise.all([
        apiFetch('/api/billing'),
        apiFetch('/api/snapshots'),
      ]);
      state.billingData = bill;
      state.snapshots = snaps.snapshots || [];
    }
    if (state.view === 'events') {
      const params = new URLSearchParams({ limit: '150' });
      if (state.eventFilterType) params.set('type', state.eventFilterType);
      if (state.eventSearch) params.set('q', state.eventSearch);
      state.eventsData = await apiFetch(`/api/events?${params.toString()}`);
    }
    if (state.view === 'tenants') {
      if (state.user.role === 'admin') {
        const res = await apiFetch('/api/tenants');
        state.tenants = res.tenants || [];
      }
      state.variantPreview = await apiFetch(`/api/variant/preview?rr=${state.variantInputRr}`);
    }
    render();
  } catch (err) {
    if (err.status === 401) {
      setToken('');
      state.user = null;
      render();
      return;
    }
    if (!silent) showToast(err.message, 'error');
  }
}

async function switchView(viewId) {
  state.view = viewId;
  state.mobileNavOpen = false;
  await refreshCurrentView();
}

// ── Auth View ─────────────────────────────────────────────
function renderAuth() {
  const demoAccounts = state.meta?.demoAccounts || [];
  const defaultDemo = demoAccounts[0] || { email: '', pass: '' };
  const variant = state.meta?.variant;
  return `
    <div class="auth-shell">
      <section class="auth-hero">
        <div>
          <div class="brand-row">
            <div class="brand-logo">N</div>
            <div>
              <div class="brand-name">NimbusLab</div>
              <div class="brand-tag">Mini IaaS Cloud Console</div>
            </div>
          </div>
          <h1>Operate a real <span>simulated cloud</span> from bare-metal pools to metered billing.</h1>
          <p>
            Place virtual machines with bin-packing schedulers, orchestrate live migrations, enforce
            multi-tenant quotas, trigger elastic auto-scaling, and audit every rupee directly from a
            cryptographically hash-chained immutable event log.
          </p>
          <div class="concept-grid">
            <div class="concept-pill"><strong>Resource Pooling &amp; Virtualization</strong><span>Overcommitted hosts, AZs &amp; 4 schedulers</span></div>
            <div class="concept-pill"><strong>Multi-Tenancy &amp; RBAC</strong><span>Isolated quotas, JWT-style HMAC auth</span></div>
            <div class="concept-pill"><strong>Measured Service Billing</strong><span>Replayed strictly from SQLite event_log</span></div>
            <div class="concept-pill"><strong>Elasticity &amp; Auto-Scaling</strong><span>Burst hosts + horizontal VM ASG groups</span></div>
          </div>
        </div>
        <div style="font-size:12px;color:var(--text-dim);margin-top:32px;">
          ${variant ? `Active Roll-Number Variant: <strong class="mono" style="color:var(--accent);">RR=${variant.rollSuffixLabel}</strong> · ${variant.cluster.baseHostCount} base hosts · ${variant.cluster.hostVcpu} vCPU / ${variant.cluster.hostRamGb} GB RAM per node · Default scheduler: <span class="mono">${variant.cluster.defaultScheduler}</span>` : 'Loading cluster metadata...'}
        </div>
      </section>

      <section class="auth-panel">
        <div class="auth-card">
          <div class="auth-tabs">
            <button class="auth-tab ${state.authTab === 'login' ? 'active' : ''}" data-auth-tab="login">Quick Login</button>
            <button class="auth-tab ${state.authTab === 'email' ? 'active' : ''}" data-auth-tab="email">Email Sign In</button>
          </div>

          ${state.authTab === 'login' ? `
            <form id="quick-login-form" autocomplete="off">
              <div class="field">
                <label for="quick-name">Your Name</label>
                <input class="input" id="quick-name" type="text" autocomplete="off" required maxlength="40" value="${esc(state.displayName)}" placeholder="Enter your name (e.g. Nikhil)" autofocus />
              </div>
              <div class="field">
                <label for="quick-club">Choose Club / Workspace</label>
                <select class="select" id="quick-club">
                  ${demoAccounts.length
                    ? demoAccounts.map((acc) => `
                      <option value="${esc(acc.email)}">${esc(acc.label)} — ${acc.role === 'admin' ? 'All Clubs & Admin Ops' : 'Pre-loaded Club VMs'}</option>
                    `).join('')
                    : state.metaStatus === 'loading'
                      ? `<option value="__loading__" disabled>Loading clubs from backend…</option>`
                      : ''
                  }
                  <option value="__personal__" ${demoAccounts.length ? '' : 'selected'}>Personal Workspace — New Empty Tenant</option>
                </select>
                ${!demoAccounts.length && state.metaStatus === 'loading'
                  ? `<div style="margin-top:6px;font-size:11.5px;color:var(--text-dim);">Waking up backend server to load club accounts…</div>`
                  : ''}
                ${!demoAccounts.length && state.metaStatus === 'error'
                  ? `<div style="margin-top:6px;font-size:11.5px;color:var(--amber,#fbbf24);display:flex;align-items:center;justify-content:space-between;gap:8px;">
                      <span>Couldn't load clubs (${esc(state.metaError || 'backend unavailable')}).</span>
                      <button type="button" class="btn btn-sm" id="retry-meta-btn" style="padding:3px 10px;font-size:11px;">Retry</button>
                    </div>`
                  : ''}
              </div>
              <button class="btn btn-primary" style="width:100%;" type="submit" id="quick-login-btn">Enter Console →</button>
              <div style="margin-top:8px;font-size:11.5px;color:var(--text-dim);text-align:center;">
                No password required — pick any club or your own personal workspace.
              </div>
            </form>
            <div style="margin-top:20px;">
              <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:var(--text-dim);font-weight:600;">One-Click Demo Accounts</div>
              ${demoAccounts.length ? `
                <div class="demo-grid">
                  ${demoAccounts.map((acc) => `
                    <button class="demo-btn" type="button" data-demo-email="${esc(acc.email)}" data-demo-pass="${esc(acc.pass)}">
                      <strong>${esc(acc.label)}</strong>
                      <span>${esc(acc.role === 'admin' ? 'Cluster Admin' : 'Isolated Tenant')}</span>
                    </button>
                  `).join('')}
                </div>
              ` : `
                <div style="margin-top:10px;font-size:12px;color:var(--text-dim);">
                  ${state.metaStatus === 'loading'
                    ? 'Loading club accounts from backend server… (first load may take a few seconds if Render is waking up.)'
                    : 'Club accounts unavailable right now. Click Retry above or refresh the page once the backend is awake.'}
                </div>
              `}
            </div>
          ` : `
            <form id="login-form" autocomplete="off">
              <div class="field">
                <label for="login-email">Email</label>
                <input class="input" id="login-email" type="email" autocomplete="off" required value="${esc(defaultDemo.email)}" placeholder="you@abes.edu" />
              </div>
              <div class="field">
                <label for="login-password">Password</label>
                <input class="input" id="login-password" type="password" autocomplete="new-password" required value="${esc(defaultDemo.pass)}" />
              </div>
              <button class="btn btn-primary" style="width:100%;" type="submit">Sign In with Email</button>
            </form>
          `}
        </div>
      </section>
    </div>
  `;
}

// ── View 1: Overview ──────────────────────────────────────
function renderOverview() {
  const ov = state.overview;
  if (!ov) return `<div class="empty-state">Loading cluster overview…</div>`;
  const { cluster, vmStats, billingSummary, variant, policy, quota } = ov;
  const sym = variant.currencySymbol;
  const isAdmin = state.user.role === 'admin';
  const myInvoice = billingSummary.tenants[0];

  return `
    <div class="kpi-grid">
      <div class="card kpi-card">
        <div class="kpi-label">Active Virtual Machines <span class="pill pill-green">${vmStats.running} running</span></div>
        <div class="kpi-value">${vmStats.totalActive}</div>
        <div class="kpi-foot">${vmStats.paused} paused · ${vmStats.stopped} stopped · ${vmStats.terminated} terminated</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Cluster Host Pool <span class="pill pill-blue">${cluster.burstHosts} burst</span></div>
        <div class="kpi-value">${cluster.activeHosts}<span style="font-size:16px;color:var(--text-dim);"> / ${cluster.totalHosts}</span></div>
        <div class="kpi-foot">Pressure ${cluster.pressurePct}% · Frag ${cluster.fragmentationPct}%</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">${isAdmin ? 'Metered Revenue (Net)' : 'Your Metered Bill (Net)'} <span class="pill pill-violet">event-sourced</span></div>
        <div class="kpi-value">${fmtMoney(isAdmin ? billingSummary.totalNetRevenue : (myInvoice?.netTotal || 0), sym)}</div>
        <div class="kpi-foot">${billingSummary.replayedEventCount} events replayed · gross ${fmtMoney(billingSummary.totalGross, sym)}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">Ledger Integrity <span class="pill ${billingSummary.ledgerIntegrity.valid ? 'pill-green' : 'pill-red'}">${billingSummary.ledgerIntegrity.valid ? 'VERIFIED' : 'ALERT'}</span></div>
        <div class="kpi-value" style="font-size:22px;font-family:var(--font-mono);padding-top:4px;">${billingSummary.ledgerIntegrity.valid ? 'SHA-256 OK' : 'MISMATCH'}</div>
        <div class="kpi-foot mono">${esc((billingSummary.ledgerIntegrity.headHash || '').slice(0, 16))}…</div>
      </div>
    </div>

    ${!isAdmin && quota ? `
      <div class="card mb-20">
        <div class="card-header">
          <div>
            <h3 class="card-title">Your Tenant Quota Usage</h3>
            <p class="card-sub">Multi-tenant hard limits enforced atomically on every VM launch and resize</p>
          </div>
          <span class="pill pill-blue">Budget ${myInvoice ? myInvoice.budgetUsedPct.toFixed(1) : 0}% used</span>
        </div>
        <div class="grid-3">
          ${renderMeter('VM Instances', quota.usage.vmCount, quota.limits.maxVms, '')}
          ${renderMeter('vCPU Quota', quota.usage.usedVcpu, quota.limits.maxVcpu, ' vCPU')}
          ${renderMeter('RAM Quota', quota.usage.usedRamGb, quota.limits.maxRamGb, ' GB')}
        </div>
      </div>
    ` : ''}

    <div class="grid-asymm mb-20">
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Resource Pool Capacity</h3>
            <p class="card-sub">Variant RR=${variant.rollSuffixLabel} · CPU overcommit ${variant.cluster.cpuOvercommit}× · Default scheduler <span class="mono">${policy.defaultScheduler}</span></p>
          </div>
          <button class="btn btn-sm" data-goto="hosts">Inspect Hosts →</button>
        </div>
        <div class="grid-3" style="padding:8px 0;">
          ${renderDonutGauge({ pct: cluster.vcpuPct, label: 'vCPU Allocated', sub: `${cluster.usedVcpu} / ${cluster.effectiveVcpu} vCPU`, color: '#38bdf8' })}
          ${renderDonutGauge({ pct: cluster.ramPct, label: 'Memory Allocated', sub: `${cluster.usedRamGb} / ${cluster.totalRamGb} GB`, color: '#a78bfa' })}
          ${renderDonutGauge({ pct: cluster.storagePct, label: 'SSD Allocated', sub: `${cluster.usedStorageGb} / ${cluster.totalStorageGb} GB`, color: '#34d399' })}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Event-Sourced Spend Breakdown</h3>
            <p class="card-sub">Recomputed from append-only event log</p>
          </div>
          <button class="btn btn-sm" data-goto="billing">Billing →</button>
        </div>
        ${renderCostBreakdownBars(billingSummary.tenants, sym)}
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Host Utilization vs Auto-Scale Band</h3>
            <p class="card-sub">Scale-out ≥ ${policy.scaleOutThresholdPct}% · Scale-in ≤ ${policy.scaleInThresholdPct}%</p>
          </div>
          ${isAdmin ? `<button class="btn btn-sm btn-success" id="ov-spike-btn">Simulate Spike</button>` : ''}
        </div>
        ${renderHostComparisonChart(cluster.hosts, policy)}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Recent Immutable Events</h3>
            <p class="card-sub">Virtual clock: <span class="mono">${fmtTime(ov.virtualTime)}</span>${ov.virtualOffsetHours ? ` (+${ov.virtualOffsetHours}h)` : ''}</p>
          </div>
          <button class="btn btn-sm" data-goto="events">Full Log →</button>
        </div>
        <div>
          ${ov.recentEvents.slice(0, 6).map((e) => `
            <div class="event-row">
              <div class="event-body">
                <div class="event-title">
                  <span class="pill ${eventPill(e.event_type)}" style="margin-right:6px;">${esc(e.event_type)}</span>
                  ${esc(e.payload?.vmName || e.host_id || '')}
                </div>
                <div class="event-meta">#${e.seq} · ${fmtTime(e.virtual_time)} · ${esc(e.actor)}</div>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}

function renderMeter(label, used, max, unit) {
  const pct = max > 0 ? Math.min(100, (used / max) * 100) : 0;
  return `
    <div class="meter">
      <div class="meter-head"><span>${esc(label)}</span><span>${used}${unit} / ${max}${unit} (${pct.toFixed(0)}%)</span></div>
      <div class="meter-track"><div class="meter-fill ${meterClass(pct)}" style="width:${pct}%"></div></div>
    </div>
  `;
}

// ── View 2: Virtual Machines ──────────────────────────────
function renderVms() {
  const filtered = state.vms.filter((v) => {
    if (state.vmFilterState === 'ACTIVE' && v.state === 'TERMINATED') return false;
    if (state.vmFilterState !== 'ALL' && state.vmFilterState !== 'ACTIVE' && v.state !== state.vmFilterState) return false;
    if (state.vmSearch) {
      const hay = `${v.name} ${v.id} ${v.host_name} ${v.tenant_name} ${v.flavor} ${v.ip_address}`.toLowerCase();
      if (!hay.includes(state.vmSearch.toLowerCase())) return false;
    }
    return true;
  });

  return `
    <div class="card">
      <div class="toolbar">
        <div class="toolbar-group">
          <input class="input" id="vm-search" style="width:240px;" placeholder="Search VM, host, tenant, IP…" value="${esc(state.vmSearch)}" />
          <select class="select" id="vm-filter-state" style="width:160px;">
            <option value="ACTIVE" ${state.vmFilterState === 'ACTIVE' ? 'selected' : ''}>Active (non-terminated)</option>
            <option value="ALL" ${state.vmFilterState === 'ALL' ? 'selected' : ''}>All VMs</option>
            <option value="RUNNING" ${state.vmFilterState === 'RUNNING' ? 'selected' : ''}>RUNNING</option>
            <option value="PAUSED" ${state.vmFilterState === 'PAUSED' ? 'selected' : ''}>PAUSED</option>
            <option value="STOPPED" ${state.vmFilterState === 'STOPPED' ? 'selected' : ''}>STOPPED</option>
            <option value="TERMINATED" ${state.vmFilterState === 'TERMINATED' ? 'selected' : ''}>TERMINATED</option>
          </select>
        </div>
        <button class="btn btn-primary" id="open-create-vm-btn">+ Launch Virtual Machine</button>
      </div>

      ${filtered.length ? `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Instance</th>
                <th>State</th>
                <th>Tenant</th>
                <th>Resources</th>
                <th>Host / Zone</th>
                <th>Strategy</th>
                <th>Lifecycle Actions</th>
              </tr>
            </thead>
            <tbody>
              ${filtered.map((vm) => `
                <tr>
                  <td>
                    <div style="font-weight:600;color:var(--text-strong);">${esc(vm.name)}</div>
                    <div class="mono" style="font-size:11px;color:var(--text-dim);">${esc(vm.id)} · ${esc(vm.ip_address || '—')}</div>
                  </td>
                  <td>
                    ${statePill(vm.state)}
                    ${vm.state === 'RUNNING' ? `<div class="mono" style="font-size:10.5px;color:var(--text-dim);margin-top:3px;">CPU ${vm.cpu_load_pct}%</div>` : ''}
                  </td>
                  <td>
                    <span style="display:inline-flex;align-items:center;gap:6px;">
                      <span style="width:8px;height:8px;border-radius:2px;background:${vm.tenant_color};"></span>
                      ${esc(vm.tenant_name)}
                    </span>
                  </td>
                  <td class="mono" style="font-size:12px;">
                    ${vm.vcpu} vCPU · ${vm.ram_gb} GB · ${vm.storage_gb} GB
                    <div style="font-size:10.5px;color:var(--text-dim);">${esc(vm.flavor)} · ${esc(vm.os_image)}</div>
                  </td>
                  <td class="mono" style="font-size:12px;">
                    ${esc(vm.host_name || '—')}
                    <div style="font-size:10.5px;color:var(--text-dim);">${esc(vm.host_zone)}</div>
                  </td>
                  <td><span class="pill">${esc(vm.scheduler_strategy)}</span></td>
                  <td>
                    ${vm.state === 'TERMINATED' ? `<span style="font-size:11.5px;color:var(--text-dim);">Terminated</span>` : `
                      <div class="actions-row">
                        ${vm.state === 'STOPPED' ? `<button class="btn btn-sm btn-success" data-vm-action="start" data-vm-id="${esc(vm.id)}">Start</button>` : ''}
                        ${vm.state === 'RUNNING' ? `<button class="btn btn-sm" data-vm-action="pause" data-vm-id="${esc(vm.id)}">Pause</button>` : ''}
                        ${vm.state === 'PAUSED' ? `<button class="btn btn-sm btn-success" data-vm-action="resume" data-vm-id="${esc(vm.id)}">Resume</button>` : ''}
                        ${(vm.state === 'RUNNING' || vm.state === 'PAUSED') ? `<button class="btn btn-sm" data-vm-action="stop" data-vm-id="${esc(vm.id)}">Stop</button>` : ''}
                        <button class="btn btn-sm" data-open-migrate="${esc(vm.id)}">Migrate</button>
                        <button class="btn btn-sm" data-open-resize="${esc(vm.id)}">Resize</button>
                        <button class="btn btn-sm" data-vm-snap="${esc(vm.id)}">Snap</button>
                        <button class="btn btn-sm btn-danger" data-vm-action="terminate" data-vm-id="${esc(vm.id)}">Terminate</button>
                      </div>
                    `}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : `<div class="empty-state">No virtual machines match the current filter.</div>`}
    </div>
  `;
}

// ── View 3: Host Pool ─────────────────────────────────────
function renderHosts() {
  const hd = state.hostsData;
  if (!hd) return `<div class="empty-state">Loading physical host pool…</div>`;
  const isAdmin = state.user.role === 'admin';

  return `
    <div class="toolbar">
      <div class="toolbar-group">
        <span class="pill pill-blue">${hd.activeHosts} active hosts</span>
        <span class="pill pill-violet">${hd.burstHosts} elastic burst</span>
        <span class="pill ${hd.fragmentationPct > 35 ? 'pill-amber' : 'pill-green'}">Fragmentation ${hd.fragmentationPct}%</span>
      </div>
      ${isAdmin ? `
        <div class="toolbar-group">
          <button class="btn" id="rebalance-btn">Balance Load</button>
          <button class="btn" id="consolidate-btn">Consolidate (Bin-Pack)</button>
          <button class="btn btn-primary" id="add-burst-host-btn">+ Scale Out Burst Host</button>
        </div>
      ` : ''}
    </div>

    <div class="grid-2">
      ${hd.hosts.map((host) => `
        <div class="card host-card ${host.status === 'maintenance' ? 'maintenance' : ''}">
          <div class="card-header" style="margin-bottom:0;">
            <div>
              <h3 class="card-title mono" style="display:flex;align-items:center;gap:8px;">
                ${esc(host.name)}
                <span class="pill">${esc(host.zone)}</span>
                ${host.is_burst ? `<span class="pill pill-violet">burst</span>` : ''}
              </h3>
              <p class="card-sub">Overcommit ${host.cpu_overcommit}× · ${host.vm_count} VM(s) (${host.running_vm_count} running) · Live CPU ${host.live_cpu_pct}%</p>
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              ${statePill(host.status)}
              ${isAdmin ? `
                <button class="btn btn-sm" data-host-toggle="${esc(host.id)}" data-host-next="${host.status === 'active' ? 'maintenance' : 'active'}">
                  ${host.status === 'active' ? 'Drain & Maint.' : 'Activate'}
                </button>
              ` : ''}
            </div>
          </div>

          <div>
            ${renderStackedBar('vCPU', host.used_vcpu, host.effective_vcpu, ' vCPU', host.vms, 'vcpu')}
            ${renderStackedBar('RAM', host.used_ram_gb, host.total_ram_gb, ' GB', host.vms, 'ram_gb')}
            ${renderStackedBar('SSD Storage', host.used_storage_gb, host.total_storage_gb, ' GB', host.vms, 'storage_gb')}
          </div>

          <div>
            <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.07em;color:var(--text-dim);margin-bottom:6px;font-weight:600;">
              Hosted Virtual Machines
            </div>
            <div class="host-vms">
              ${host.vms.length ? host.vms.map((v) => `
                <span class="vm-chip" title="${esc(v.tenant_name)} · ${v.state} · ${v.vcpu}vCPU/${v.ram_gb}GB">
                  <span class="vm-chip-dot" style="background:${v.tenant_color};"></span>
                  ${esc(v.visible_to_user ? v.name : 'isolated-vm')}
                  <span style="color:var(--text-dim);">${v.state === 'STOPPED' ? 'disk' : `${v.vcpu}c/${v.ram_gb}G`}</span>
                </span>
              `).join('') : `<span style="font-size:12px;color:var(--text-dim);">Host is idle (0 VMs placed)</span>`}
            </div>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderStackedBar(label, used, total, unit, vms, field) {
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  const segs = vms
    .filter((v) => field === 'storage_gb' || v.state !== 'STOPPED')
    .map((v) => {
      const segPct = total > 0 ? (v[field] / total) * 100 : 0;
      return `<div class="meter-seg" style="width:${segPct}%;background:${v.tenant_color};" title="${esc(v.name)}: ${v[field]}${unit}"></div>`;
    })
    .join('');

  return `
    <div class="meter">
      <div class="meter-head"><span>${label}</span><span>${used}${unit} / ${total}${unit} (${pct.toFixed(1)}%)</span></div>
      <div class="meter-track">${segs}</div>
    </div>
  `;
}

// ── View 4: Scheduler & Migration Planner ─────────────────
function renderScheduler() {
  const sim = state.schedulerSim;
  const migEvents = (state.eventsData?.events || []).filter((e) => e.event_type === 'VM_MIGRATED');
  const req = state.schedulerSimReq;

  return `
    <div class="card mb-20">
      <div class="card-header">
        <div>
          <h3 class="card-title">Placement Strategy Comparator (Dry-Run Simulator)</h3>
          <p class="card-sub">Compare how all 4 scheduling algorithms pick a physical host for the exact same VM request</p>
        </div>
      </div>

      <div class="grid-3" style="grid-template-columns: repeat(4, minmax(0, 1fr)); align-items:end; gap:12px;">
        <div class="field" style="margin:0;">
          <label>vCPU</label>
          <input class="input" id="sim-vcpu" type="number" min="1" max="32" value="${req.vcpu}" />
        </div>
        <div class="field" style="margin:0;">
          <label>RAM (GB)</label>
          <input class="input" id="sim-ram" type="number" min="1" max="128" value="${req.ramGb}" />
        </div>
        <div class="field" style="margin:0;">
          <label>Storage (GB)</label>
          <input class="input" id="sim-ssd" type="number" min="10" max="500" value="${req.storageGb}" />
        </div>
        <button class="btn btn-primary" id="run-sim-btn">Simulate Placement</button>
      </div>

      ${sim?.comparison ? `
        <div class="grid-2 mt-16">
          ${sim.comparison.map((c) => `
            <div class="card" style="background:var(--bg-input);padding:14px;">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                <strong class="mono" style="font-size:13px;color:var(--text-strong);">${esc(c.strategy)}</strong>
                ${c.selectedHostId
                  ? `<span class="pill pill-green">→ ${esc(c.selectedHostId)} (${esc(c.selectedZone)})</span>`
                  : `<span class="pill pill-red">REJECTED</span>`}
              </div>
              <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px;">${esc(c.rationale)}</div>
              <div style="font-size:11px;font-family:var(--font-mono);color:var(--text-dim);">
                ${c.trace.map((t) => `${t.accepted ? '✓' : '✗'} ${t.hostId}: ${t.reason}`).join('<br/>')}
              </div>
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Live Migration Audit History</h3>
          <p class="card-sub">Every VM migration records downtime, RAM transferred, and billing fee in the immutable event log</p>
        </div>
        <button class="btn btn-sm" data-goto="vms">Migrate a VM →</button>
      </div>
      ${migEvents.length ? `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>VM</th>
                <th>Route</th>
                <th>RAM Moved</th>
                <th>Downtime</th>
                <th>Reason</th>
                <th>Fee</th>
              </tr>
            </thead>
            <tbody>
              ${migEvents.map((e) => `
                <tr>
                  <td class="mono" style="font-size:11.5px;">${fmtTime(e.virtual_time)}</td>
                  <td style="font-weight:600;color:var(--text-strong);">${esc(e.payload.vmName || e.vm_id)}</td>
                  <td class="mono">${esc(e.payload.fromHostId)} → <strong>${esc(e.payload.toHostId)}</strong></td>
                  <td class="mono">${e.payload.ramTransferredGb ?? 0} GB</td>
                  <td class="mono">${e.payload.downtimeMs ?? 0} ms</td>
                  <td><span class="pill">${esc(e.payload.reason || 'manual')}</span></td>
                  <td class="mono">₹${Number(e.payload.migrationFee || 0).toFixed(2)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : `<div class="empty-state">No migrations recorded yet.</div>`}
    </div>
  `;
}

// ── View 5: Elasticity & ASG ──────────────────────────────
function renderElasticity() {
  const ed = state.elasticityData;
  if (!ed) return `<div class="empty-state">Loading elasticity telemetry…</div>`;
  const { policy, cluster, asgs, scaleEvents } = ed;
  const isAdmin = state.user.role === 'admin';

  return `
    <div class="grid-asymm mb-20">
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Cluster Auto-Scaling Telemetry</h3>
            <p class="card-sub">Current peak pressure: <strong>${cluster.pressurePct}%</strong> · Active hosts: ${cluster.activeHosts} (${cluster.burstHosts} burst)</p>
          </div>
          ${isAdmin ? `
            <div class="toolbar-group">
              <button class="btn btn-sm" id="eval-elastic-btn">Run Evaluator</button>
              <button class="btn btn-sm btn-primary" id="sim-spike-btn">Simulate Traffic Spike</button>
            </div>
          ` : ''}
        </div>
        ${renderHostComparisonChart(cluster.hosts, policy)}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Elasticity Policy</h3>
            <p class="card-sub">${isAdmin ? 'Tune thresholds & default placement strategy' : 'Admin-managed cluster scaling thresholds'}</p>
          </div>
          <span class="pill ${policy.enabled ? 'pill-green' : 'pill-amber'}">${policy.enabled ? 'ENABLED' : 'PAUSED'}</span>
        </div>
        <form id="policy-form">
          <div class="grid-2">
            <div class="field">
              <label>Scale-Out Threshold (%)</label>
              <input class="input" id="pol-out" type="number" min="40" max="98" value="${policy.scaleOutThresholdPct}" ${isAdmin ? '' : 'disabled'} />
            </div>
            <div class="field">
              <label>Scale-In Threshold (%)</label>
              <input class="input" id="pol-in" type="number" min="5" max="60" value="${policy.scaleInThresholdPct}" ${isAdmin ? '' : 'disabled'} />
            </div>
          </div>
          <div class="grid-2">
            <div class="field">
              <label>Max Burst Hosts</label>
              <input class="input" id="pol-burst" type="number" min="0" max="4" value="${policy.maxBurstHosts}" ${isAdmin ? '' : 'disabled'} />
            </div>
            <div class="field">
              <label>Default Scheduler</label>
              <select class="select" id="pol-sched" ${isAdmin ? '' : 'disabled'}>
                ${['best-fit', 'first-fit', 'least-loaded', 'spread'].map((s) => `<option value="${s}" ${policy.defaultScheduler === s ? 'selected' : ''}>${s}</option>`).join('')}
              </select>
            </div>
          </div>
          ${isAdmin ? `
            <label style="display:flex;align-items:center;gap:8px;margin-bottom:14px;font-size:12.5px;color:var(--text-muted);cursor:pointer;">
              <input type="checkbox" id="pol-enabled" ${policy.enabled ? 'checked' : ''} />
              Enable automatic burst host provisioning
            </label>
            <button class="btn btn-primary" type="submit" style="width:100%;">Save Policy</button>
          ` : ''}
        </form>
      </div>
    </div>

    <div class="card mb-20">
      <div class="card-header">
        <div>
          <h3 class="card-title">Horizontal VM Auto-Scaling Groups (ASG)</h3>
          <p class="card-sub">Simulate CPU load spikes to automatically launch or terminate replica VMs</p>
        </div>
        <button class="btn btn-sm btn-primary" id="open-create-asg-btn">+ New ASG</button>
      </div>
      ${asgs.length ? `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Group</th>
                <th>Flavor</th>
                <th>Replicas</th>
                <th>Target / Current CPU</th>
                <th>Simulate Load</th>
              </tr>
            </thead>
            <tbody>
              ${asgs.map((a) => `
                <tr>
                  <td>
                    <strong style="color:var(--text-strong);">${esc(a.name)}</strong>
                    <div style="font-size:11px;color:var(--text-dim);">${esc(a.tenant_name)}</div>
                  </td>
                  <td class="mono">${esc(a.flavor)} (${a.vcpu}c/${a.ram_gb}G)</td>
                  <td class="mono"><strong>${a.current_replicas}</strong> / [${a.min_replicas}..${a.max_replicas}]</td>
                  <td class="mono">Target ${a.target_cpu_pct}% · Now <strong>${a.current_cpu_pct}%</strong></td>
                  <td>
                    <div class="actions-row">
                      <button class="btn btn-sm btn-danger" data-asg-sim="${esc(a.id)}" data-asg-cpu="90">Spike 90% CPU</button>
                      <button class="btn btn-sm btn-success" data-asg-sim="${esc(a.id)}" data-asg-cpu="18">Cool 18% CPU</button>
                    </div>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : `<div class="empty-state">No auto-scaling groups configured.</div>`}
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Elasticity Event Timeline</h3>
      </div>
      ${scaleEvents.length ? scaleEvents.map((e) => `
        <div class="event-row">
          <div class="event-body">
            <div class="event-title"><span class="pill ${eventPill(e.event_type)}" style="margin-right:8px;">${esc(e.event_type)}</span>${esc(e.payload.reason || e.payload.name || e.host_id || '')}</div>
            <div class="event-meta">#${e.seq} · ${fmtTime(e.virtual_time)} · ${esc(e.actor)}</div>
          </div>
        </div>
      `).join('') : `<div class="empty-state">No scaling events yet. Click "Simulate Traffic Spike" to trigger elasticity!</div>`}
    </div>
  `;
}

// ── View 6: Billing & Metering ────────────────────────────
function renderBilling() {
  const b = state.billingData;
  if (!b) return `<div class="empty-state">Replaying immutable event log…</div>`;
  const sym = b.currencySymbol;
  const isAdmin = state.user.role === 'admin';
  const rc = b.rateCard;

  return `
    <div class="callout ${b.ledgerIntegrity.valid ? 'callout-green' : 'callout-warn'} mb-16" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
      <div>
        <strong>Event-Sourced Billing Engine:</strong>
        Computed purely by replaying <strong>${b.replayedEventCount}</strong> immutable events (zero mutable counters).
        SHA-256 chain status: <strong>${b.ledgerIntegrity.valid ? 'VERIFIED' : 'INVALID'}</strong>
      </div>
      <div class="toolbar-group">
        ${isAdmin ? `
          <button class="btn btn-sm" data-clock-add="1">+1h Clock</button>
          <button class="btn btn-sm" data-clock-add="6">+6h Clock</button>
          <button class="btn btn-sm" data-clock-add="24">+24h Clock</button>
        ` : ''}
        <button class="btn btn-sm btn-primary" id="billing-export-csv">Export CSV</button>
      </div>
    </div>

    <div class="grid-asymm mb-20">
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Tenant Invoices (Net After Free-Tier Credit)</h3>
            <p class="card-sub">Virtual billing timestamp: <span class="mono">${fmtTime(b.virtualTime)}</span></p>
          </div>
          <span class="pill pill-violet">Total ${fmtMoney(b.totalNetRevenue, sym)}</span>
        </div>
        ${renderCostBreakdownBars(b.tenants, sym)}
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">ABES Cloud Rate Card</h3>
          <span class="pill">RR Variant</span>
        </div>
        <div class="table-wrap">
          <table>
            <tbody>
              <tr><td>vCPU (RUNNING)</td><td class="mono" style="text-align:right;">${sym}${rc.vcpuHourlyRate.toFixed(2)} / vCPU-hr</td></tr>
              <tr><td>vCPU (PAUSED)</td><td class="mono" style="text-align:right;">50% discount</td></tr>
              <tr><td>Memory (RAM)</td><td class="mono" style="text-align:right;">${sym}${rc.ramGbHourlyRate.toFixed(2)} / GB-hr</td></tr>
              <tr><td>SSD Storage (all states)</td><td class="mono" style="text-align:right;">${sym}${rc.storageGbHourlyRate.toFixed(3)} / GB-hr</td></tr>
              <tr><td>Snapshots</td><td class="mono" style="text-align:right;">${sym}${rc.snapshotGbHourlyRate.toFixed(3)} / GB-hr</td></tr>
              <tr><td>Live Migration</td><td class="mono" style="text-align:right;">${sym}${rc.migrationBaseFee.toFixed(2)} + ${sym}${rc.migrationPerGbFee.toFixed(2)}/GB</td></tr>
              <tr><td>Free-Tier Credit</td><td class="mono" style="text-align:right;color:var(--green);">−${sym}${rc.freeTierCredit.toFixed(2)} / tenant</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    ${b.tenants.map((t) => `
      <div class="card mb-16">
        <div class="card-header">
          <div>
            <h3 class="card-title" style="display:flex;align-items:center;gap:8px;">
              <span style="width:10px;height:10px;border-radius:3px;background:${t.color};"></span>
              ${esc(t.tenantName)}
            </h3>
            <p class="card-sub">${t.eventCount} events · ${t.vcpuHours} vCPU-hrs · ${t.ramGbHours} RAM GB-hrs · ${t.storageGbHours} SSD GB-hrs · ${t.migrationCount} migration(s)</p>
          </div>
          <div style="text-align:right;">
            <div class="mono" style="font-size:20px;font-weight:700;color:var(--text-strong);">${fmtMoney(t.netTotal, sym)}</div>
            <div style="font-size:11px;color:var(--text-muted);">Gross ${fmtMoney(t.grossTotal, sym)} − Credit ${fmtMoney(t.freeTierCreditApplied, sym)}</div>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>VM</th>
                <th>State</th>
                <th>vCPU-hrs</th>
                <th>RAM GB-hrs</th>
                <th>SSD GB-hrs</th>
                <th>Compute</th>
                <th>Memory</th>
                <th>Storage</th>
                <th>Migration</th>
                <th>Subtotal</th>
              </tr>
            </thead>
            <tbody>
              ${t.vmBreakdown.map((vm) => `
                <tr>
                  <td style="font-weight:600;color:var(--text-strong);">${esc(vm.vmName)}</td>
                  <td>${statePill(vm.state)}</td>
                  <td class="mono">${vm.vcpuHours}</td>
                  <td class="mono">${vm.ramGbHours}</td>
                  <td class="mono">${vm.storageGbHours}</td>
                  <td class="mono">${fmtMoney(vm.computeCost, sym)}</td>
                  <td class="mono">${fmtMoney(vm.memoryCost, sym)}</td>
                  <td class="mono">${fmtMoney(vm.storageCost, sym)}</td>
                  <td class="mono">${fmtMoney(vm.migrationFees, sym)}</td>
                  <td class="mono" style="font-weight:600;">${fmtMoney(vm.subtotal, sym)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `).join('')}

    ${state.snapshots.length ? `
      <div class="card">
        <div class="card-header"><h3 class="card-title">Active Metered Snapshots</h3></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Snapshot</th><th>VM ID</th><th>Size</th><th>Created</th><th>Action</th></tr></thead>
            <tbody>
              ${state.snapshots.map((s) => `
                <tr>
                  <td class="mono" style="font-weight:600;">${esc(s.name)}</td>
                  <td class="mono">${esc(s.vm_id)}</td>
                  <td class="mono">${s.size_gb} GB</td>
                  <td class="mono" style="font-size:11.5px;">${fmtTime(s.created_at)}</td>
                  <td><button class="btn btn-sm btn-danger" data-del-snap="${esc(s.id)}">Delete</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    ` : ''}
  `;
}

// ── View 7: Immutable Event Log ───────────────────────────
function renderEvents() {
  const ed = state.eventsData;
  if (!ed) return `<div class="empty-state">Loading audit trail…</div>`;
  const { events, integrity } = ed;
  const types = [
    '', 'VM_CREATED', 'VM_STARTED', 'VM_STOPPED', 'VM_PAUSED', 'VM_RESUMED',
    'VM_MIGRATED', 'VM_RESIZED', 'VM_TERMINATED', 'SNAPSHOT_CREATED', 'SNAPSHOT_DELETED',
    'HOST_SCALED_OUT', 'HOST_SCALED_IN', 'HOST_MAINTENANCE_ENABLED', 'HOST_ACTIVATED',
    'ASG_SCALED_OUT', 'ASG_SCALED_IN', 'CLOCK_ADVANCED', 'POLICY_UPDATED', 'QUOTA_UPDATED',
  ];

  return `
    <div class="card">
      <div class="toolbar">
        <div class="toolbar-group">
          <input class="input" id="event-search" style="width:230px;" placeholder="Search event, actor, host, VM…" value="${esc(state.eventSearch)}" />
          <select class="select" id="event-type-filter" style="width:210px;">
            ${types.map((t) => `<option value="${t}" ${state.eventFilterType === t ? 'selected' : ''}>${t || 'All Event Types'}</option>`).join('')}
          </select>
        </div>
        <div class="toolbar-group">
          <span class="pill ${integrity.valid ? 'pill-green' : 'pill-red'}">
            ${integrity.valid ? `✓ Chain Verified (${integrity.totalEvents})` : '✗ Tamper Detected'}
          </span>
          <button class="btn btn-sm" id="verify-chain-btn">Verify Hash Chain</button>
          <button class="btn btn-sm btn-primary" id="events-export-csv">Export CSV</button>
        </div>
      </div>

      <div>
        ${events.length ? events.map((e) => `
          <div class="event-row">
            <div class="event-body">
              <div class="event-title" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span class="mono" style="color:var(--text-dim);font-size:11.5px;">#${e.seq}</span>
                <span class="pill ${eventPill(e.event_type)}">${esc(e.event_type)}</span>
                <span>${esc(e.tenant_name)}</span>
                ${e.vm_id ? `<span class="mono" style="font-size:11.5px;color:var(--accent);">${esc(e.vm_id)}</span>` : ''}
                ${e.host_id ? `<span class="mono" style="font-size:11.5px;color:var(--text-muted);">@${esc(e.host_id)}</span>` : ''}
              </div>
              <div class="event-meta">
                ${fmtTime(e.virtual_time)} · actor: ${esc(e.actor)} · hash: ${esc(e.event_hash.slice(0, 14))}…
              </div>
              ${state.expandedEventSeq === e.seq ? `<pre class="payload-pre">${esc(JSON.stringify({ id: e.id, prev_hash: e.prev_hash, event_hash: e.event_hash, payload: e.payload }, null, 2))}</pre>` : ''}
            </div>
            <button class="btn btn-sm btn-ghost" data-toggle-evt="${e.seq}">${state.expandedEventSeq === e.seq ? 'Hide JSON' : 'Inspect'}</button>
          </div>
        `).join('') : `<div class="empty-state">No events match your filter.</div>`}
      </div>
    </div>
  `;
}

// ── View 8: Tenants & Roll-Number Variant Studio ──────────
function renderTenants() {
  const isAdmin = state.user.role === 'admin';
  const vp = state.variantPreview || state.overview?.variant;

  return `
    ${isAdmin ? `
      <div class="card mb-20">
        <div class="card-header">
          <div>
            <h3 class="card-title">Multi-Tenant Directory &amp; Quotas</h3>
            <p class="card-sub">Edit hard resource quotas and monthly budget ceilings per club or department</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Tenant</th>
                <th>Role</th>
                <th>VM Quota</th>
                <th>vCPU Quota</th>
                <th>RAM Quota</th>
                <th>SSD Quota</th>
                <th>Budget</th>
                <th>Edit</th>
              </tr>
            </thead>
            <tbody>
              ${state.tenants.map((t) => `
                <tr>
                  <td>
                    <div style="display:flex;align-items:center;gap:8px;">
                      <span style="width:10px;height:10px;border-radius:3px;background:${t.color};"></span>
                      <div>
                        <strong style="color:var(--text-strong);">${esc(t.name)}</strong>
                        <div class="mono" style="font-size:11px;color:var(--text-dim);">${esc(t.email)}</div>
                      </div>
                    </div>
                  </td>
                  <td><span class="pill ${t.role === 'admin' ? 'pill-violet' : 'pill-blue'}">${esc(t.role)}</span></td>
                  <td class="mono">${t.usage.vmCount} / ${t.max_vms}</td>
                  <td class="mono">${t.usage.usedVcpu} / ${t.max_vcpu}</td>
                  <td class="mono">${t.usage.usedRamGb} / ${t.max_ram_gb} GB</td>
                  <td class="mono">${t.usage.usedStorageGb} / ${t.max_storage_gb} GB</td>
                  <td class="mono">₹${t.monthly_budget}</td>
                  <td><button class="btn btn-sm" data-edit-quota="${esc(t.id)}">Edit</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    ` : ''}

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Personal Roll-Number Variant Studio (RR)</h3>
          <p class="card-sub">Deterministically derives host pool size, capacities, overcommit, quotas, and ABES Cloud rate card from the last 2 digits of your roll number</p>
        </div>
      </div>

      <div class="toolbar">
        <div class="toolbar-group">
          <label for="rr-input" style="font-size:12.5px;color:var(--text-muted);">Last 2 digits of Roll No:</label>
          <input class="input mono" id="rr-input" type="number" min="0" max="99" style="width:96px;" value="${state.variantInputRr}" />
          <button class="btn" id="preview-rr-btn">Preview Parameters</button>
        </div>
        ${isAdmin ? `<button class="btn btn-danger" id="reset-rr-btn">Reset &amp; Re-seed Cluster with RR=${String(state.variantInputRr).padStart(2, '0')}</button>` : ''}
      </div>

      ${vp ? `
        <div class="grid-3">
          <div class="card" style="background:var(--bg-input);">
            <strong style="color:var(--text-strong);">Cluster Pool (RR=${vp.rollSuffixLabel})</strong>
            <div class="mono" style="font-size:12px;color:var(--text-muted);margin-top:8px;line-height:1.8;">
              Base hosts: <strong>${vp.cluster.baseHostCount}</strong> (+${vp.cluster.maxBurstHosts} burst)<br/>
              Per host: <strong>${vp.cluster.hostVcpu} vCPU</strong> · ${vp.cluster.hostRamGb} GB RAM · ${vp.cluster.hostStorageGb} GB SSD<br/>
              CPU overcommit: <strong>${vp.cluster.cpuOvercommit}×</strong><br/>
              Default scheduler: <strong>${vp.cluster.defaultScheduler}</strong>
            </div>
          </div>
          <div class="card" style="background:var(--bg-input);">
            <strong style="color:var(--text-strong);">Default Tenant Quota</strong>
            <div class="mono" style="font-size:12px;color:var(--text-muted);margin-top:8px;line-height:1.8;">
              Max VMs: <strong>${vp.defaultTenantQuota.maxVms}</strong><br/>
              Max vCPU: <strong>${vp.defaultTenantQuota.maxVcpu}</strong><br/>
              Max RAM: <strong>${vp.defaultTenantQuota.maxRamGb} GB</strong><br/>
              Max Storage: <strong>${vp.defaultTenantQuota.maxStorageGb} GB</strong>
            </div>
          </div>
          <div class="card" style="background:var(--bg-input);">
            <strong style="color:var(--text-strong);">Derived ABES Cloud Rates</strong>
            <div class="mono" style="font-size:12px;color:var(--text-muted);margin-top:8px;line-height:1.8;">
              vCPU: <strong>₹${vp.rateCard.vcpuHourlyRate}/hr</strong><br/>
              RAM: <strong>₹${vp.rateCard.ramGbHourlyRate}/GB-hr</strong><br/>
              Storage: <strong>₹${vp.rateCard.storageGbHourlyRate}/GB-hr</strong><br/>
              Free credit: <strong>₹${vp.rateCard.freeTierCredit}/tenant</strong>
            </div>
          </div>
        </div>
      ` : ''}
    </div>
  `;
}

// ── Modals ────────────────────────────────────────────────
function openCreateVmModal() {
  const flavors = state.overview?.flavors || [];
  const osImages = state.meta?.osImages || [{ id: 'ubuntu-24.04-lts', label: 'Ubuntu 24.04 LTS' }];
  const defaultStrat = state.overview?.policy?.defaultScheduler || 'best-fit';
  const tenantOptions = state.user.role === 'admin'
    ? (state.overview?.billingSummary?.tenants || [])
    : [];

  let selFlavor = flavors[1] || flavors[0];

  openModal({
    title: 'Launch New Virtual Machine',
    bodyHtml: `
      <form id="create-vm-form">
        <div class="grid-2">
          <div class="field">
            <label>VM Name</label>
            <input class="input" id="cvm-name" required placeholder="e.g. api-gateway-01" />
          </div>
          <div class="field">
            <label>OS Image</label>
            <select class="select" id="cvm-os">
              ${osImages.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('')}
            </select>
          </div>
        </div>

        ${tenantOptions.length ? `
          <div class="field">
            <label>Target Tenant</label>
            <select class="select" id="cvm-tenant">
              ${tenantOptions.map((t) => `<option value="${esc(t.tenantId)}">${esc(t.tenantName)}</option>`).join('')}
            </select>
          </div>
        ` : ''}

        <div class="field">
          <label>Select Flavor</label>
          <div class="flavor-grid">
            ${flavors.map((f, i) => `
              <button type="button" class="flavor-card ${i === 1 ? 'active' : ''}" data-pick-flavor="${f.id}">
                <strong>${esc(f.label)}</strong>
                <span>${f.vcpu}c · ${f.ramGb}G</span>
                <span>${f.storageGb}G SSD</span>
              </button>
            `).join('')}
          </div>
        </div>

        <div class="grid-3">
          <div class="field">
            <label>vCPU</label>
            <input class="input mono" id="cvm-vcpu" type="number" min="1" max="32" value="${selFlavor.vcpu}" />
          </div>
          <div class="field">
            <label>RAM (GB)</label>
            <input class="input mono" id="cvm-ram" type="number" min="1" max="128" value="${selFlavor.ramGb}" />
          </div>
          <div class="field">
            <label>SSD (GB)</label>
            <input class="input mono" id="cvm-ssd" type="number" min="10" max="500" value="${selFlavor.storageGb}" />
          </div>
        </div>

        <div class="grid-2">
          <div class="field">
            <label>Scheduler Strategy</label>
            <select class="select" id="cvm-strategy">
              ${['best-fit', 'first-fit', 'least-loaded', 'spread'].map((s) => `<option value="${s}" ${s === defaultStrat ? 'selected' : ''}>${s}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>Availability Zone</label>
            <select class="select" id="cvm-zone">
              <option value="">Any Zone (Recommended)</option>
              <option value="az-a">az-a</option>
              <option value="az-b">az-b</option>
            </select>
          </div>
        </div>

        <div id="cvm-preview-box" class="callout">Click "Preview Placement" or launch directly to see the scheduler trace.</div>
      </form>
    `,
    footerHtml: `
      <button class="btn" type="button" id="cvm-preview-btn">Preview Placement</button>
      <button class="btn" type="button" id="cvm-cancel-btn">Cancel</button>
      <button class="btn btn-primary" type="button" id="cvm-submit-btn">Provision VM</button>
    `,
  });

  document.getElementById('cvm-cancel-btn')?.addEventListener('click', closeModal);
  document.querySelectorAll('[data-pick-flavor]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-pick-flavor]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const f = flavors.find((x) => x.id === btn.dataset.pickFlavor);
      if (f) {
        selFlavor = f;
        document.getElementById('cvm-vcpu').value = f.vcpu;
        document.getElementById('cvm-ram').value = f.ramGb;
        document.getElementById('cvm-ssd').value = f.storageGb;
      }
    });
  });

  const getPayload = () => ({
    name: document.getElementById('cvm-name').value.trim(),
    osImage: document.getElementById('cvm-os').value,
    tenantId: document.getElementById('cvm-tenant')?.value || undefined,
    flavor: selFlavor?.id,
    vcpu: Number(document.getElementById('cvm-vcpu').value),
    ramGb: Number(document.getElementById('cvm-ram').value),
    storageGb: Number(document.getElementById('cvm-ssd').value),
    strategy: document.getElementById('cvm-strategy').value,
    preferredZone: document.getElementById('cvm-zone').value || null,
  });

  document.getElementById('cvm-preview-btn')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/vms/preview', { method: 'POST', body: getPayload() });
      const chosen = res.comparison.find((c) => c.strategy === document.getElementById('cvm-strategy').value);
      const box = document.getElementById('cvm-preview-box');
      box.className = `callout ${res.quota.ok && chosen?.selectedHostId ? 'callout-green' : 'callout-warn'}`;
      box.innerHTML = res.quota.ok
        ? `<strong>${esc(chosen?.strategy)}:</strong> ${chosen?.selectedHostId ? `places on <code>${esc(chosen.selectedHostId)}</code> (${esc(chosen.selectedZone)}) — ${esc(chosen.rationale)}` : esc(chosen?.rationale)}`
        : `<strong>Quota Block:</strong> ${esc(res.quota.error)}`;
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('cvm-submit-btn')?.addEventListener('click', async () => {
    const payload = getPayload();
    if (!payload.name) {
      showToast('Please enter a VM name', 'error');
      return;
    }
    try {
      const res = await apiFetch('/api/vms', { method: 'POST', body: payload });
      closeModal();
      showToast(
        `Launched ${res.vm.name} on ${res.vm.host_name}${res.autoScaledHost ? ` (auto-scaled ${res.autoScaledHost.hostId}!)` : ''}`,
        'success'
      );
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function openMigrateModal(vmId) {
  const vm = state.vms.find((v) => v.id === vmId);
  if (!vm) return;
  const hosts = await apiFetch('/api/hosts');
  const candidates = hosts.hosts.filter((h) => h.id !== vm.host_id && h.status === 'active');

  openModal({
    title: `Live Migrate: ${vm.name}`,
    size: 'modal-sm',
    bodyHtml: `
      <div class="callout mb-16">
        Currently on <strong class="mono">${esc(vm.host_name)}</strong> (${esc(vm.host_zone)}) · State: <strong>${esc(vm.state)}</strong> · RAM to transfer: <strong>${vm.state === 'STOPPED' ? 0 : vm.ram_gb} GB</strong>
      </div>
      <div class="field">
        <label>Target Physical Host</label>
        <select class="select" id="mig-target">
          <option value="">Auto-pick best host (least-loaded)</option>
          ${candidates.map((h) => `<option value="${esc(h.id)}">${esc(h.name)} (${esc(h.zone)}) — Free: ${h.free_vcpu}c / ${h.free_ram_gb}G / ${h.free_storage_gb}G</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label>Migration Reason (logged in audit trail)</label>
        <input class="input" id="mig-reason" value="manual_live_migration" />
      </div>
    `,
    footerHtml: `
      <button class="btn" id="mig-cancel">Cancel</button>
      <button class="btn btn-primary" id="mig-confirm">Execute Live Migration</button>
    `,
  });

  document.getElementById('mig-cancel')?.addEventListener('click', closeModal);
  document.getElementById('mig-confirm')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch(`/api/vms/${vm.id}/migrate`, {
        method: 'POST',
        body: {
          targetHostId: document.getElementById('mig-target').value || null,
          reason: document.getElementById('mig-reason').value.trim() || 'manual_live_migration',
        },
      });
      closeModal();
      showToast(`Migrated ${vm.name}: ${res.fromHostId} → ${res.toHostId} (${res.downtimeMs} ms downtime, ₹${res.migrationFee})`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openResizeModal(vmId) {
  const vm = state.vms.find((v) => v.id === vmId);
  if (!vm) return;
  openModal({
    title: `Vertical Resize: ${vm.name}`,
    size: 'modal-sm',
    bodyHtml: `
      <div class="grid-3">
        <div class="field"><label>vCPU</label><input class="input mono" id="rsz-vcpu" type="number" min="1" max="32" value="${vm.vcpu}" /></div>
        <div class="field"><label>RAM (GB)</label><input class="input mono" id="rsz-ram" type="number" min="1" max="128" value="${vm.ram_gb}" /></div>
        <div class="field"><label>SSD (GB)</label><input class="input mono" id="rsz-ssd" type="number" min="${vm.storage_gb}" max="500" value="${vm.storage_gb}" /></div>
      </div>
      <div class="callout">Disk cannot shrink below ${vm.storage_gb} GB. Host <strong class="mono">${esc(vm.host_name)}</strong> must have free headroom (otherwise migrate first).</div>
    `,
    footerHtml: `
      <button class="btn" id="rsz-cancel">Cancel</button>
      <button class="btn btn-primary" id="rsz-confirm">Apply Resize</button>
    `,
  });
  document.getElementById('rsz-cancel')?.addEventListener('click', closeModal);
  document.getElementById('rsz-confirm')?.addEventListener('click', async () => {
    try {
      await apiFetch(`/api/vms/${vm.id}/resize`, {
        method: 'POST',
        body: {
          vcpu: Number(document.getElementById('rsz-vcpu').value),
          ramGb: Number(document.getElementById('rsz-ram').value),
          storageGb: Number(document.getElementById('rsz-ssd').value),
        },
      });
      closeModal();
      showToast(`Resized ${vm.name} successfully`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openCreateAsgModal() {
  openModal({
    title: 'Create Auto-Scaling Group (ASG)',
    size: 'modal-sm',
    bodyHtml: `
      <div class="field"><label>ASG Name</label><input class="input" id="asg-name" placeholder="e.g. api-workers" /></div>
      <div class="field">
        <label>Instance Flavor</label>
        <select class="select" id="asg-flavor">
          ${(state.overview?.flavors || []).map((f) => `<option value="${f.id}">${f.label} (${f.vcpu}c / ${f.ramGb}G)</option>`).join('')}
        </select>
      </div>
      <div class="grid-3">
        <div class="field"><label>Min</label><input class="input mono" id="asg-min" type="number" min="1" max="4" value="1" /></div>
        <div class="field"><label>Max</label><input class="input mono" id="asg-max" type="number" min="1" max="8" value="4" /></div>
        <div class="field"><label>Target CPU%</label><input class="input mono" id="asg-cpu" type="number" min="35" max="95" value="70" /></div>
      </div>
    `,
    footerHtml: `
      <button class="btn" id="asg-cancel">Cancel</button>
      <button class="btn btn-primary" id="asg-confirm">Create ASG</button>
    `,
  });
  document.getElementById('asg-cancel')?.addEventListener('click', closeModal);
  document.getElementById('asg-confirm')?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/asg', {
        method: 'POST',
        body: {
          name: document.getElementById('asg-name').value.trim(),
          flavor: document.getElementById('asg-flavor').value,
          minReplicas: Number(document.getElementById('asg-min').value),
          maxReplicas: Number(document.getElementById('asg-max').value),
          targetCpuPct: Number(document.getElementById('asg-cpu').value),
        },
      });
      closeModal();
      showToast('Auto-scaling group created', 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openEditQuotaModal(tenantId) {
  const t = state.tenants.find((x) => x.id === tenantId);
  if (!t) return;
  openModal({
    title: `Edit Quotas: ${t.name}`,
    size: 'modal-sm',
    bodyHtml: `
      <div class="grid-2">
        <div class="field"><label>Max VMs</label><input class="input mono" id="qt-vms" type="number" value="${t.max_vms}" /></div>
        <div class="field"><label>Max vCPU</label><input class="input mono" id="qt-vcpu" type="number" value="${t.max_vcpu}" /></div>
        <div class="field"><label>Max RAM (GB)</label><input class="input mono" id="qt-ram" type="number" value="${t.max_ram_gb}" /></div>
        <div class="field"><label>Max SSD (GB)</label><input class="input mono" id="qt-ssd" type="number" value="${t.max_storage_gb}" /></div>
      </div>
      <div class="field"><label>Monthly Budget (INR)</label><input class="input mono" id="qt-budget" type="number" value="${t.monthly_budget}" /></div>
    `,
    footerHtml: `
      <button class="btn" id="qt-cancel">Cancel</button>
      <button class="btn btn-primary" id="qt-save">Save Quotas</button>
    `,
  });
  document.getElementById('qt-cancel')?.addEventListener('click', closeModal);
  document.getElementById('qt-save')?.addEventListener('click', async () => {
    try {
      await apiFetch(`/api/tenants/${t.id}/quota`, {
        method: 'PUT',
        body: {
          maxVms: Number(document.getElementById('qt-vms').value),
          maxVcpu: Number(document.getElementById('qt-vcpu').value),
          maxRamGb: Number(document.getElementById('qt-ram').value),
          maxStorageGb: Number(document.getElementById('qt-ssd').value),
          monthlyBudget: Number(document.getElementById('qt-budget').value),
        },
      });
      closeModal();
      showToast(`Updated quotas for ${t.name}`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ── Main Shell Render ─────────────────────────────────────
function renderConsole() {
  const activeNav = NAV_ITEMS.find((n) => n.id === state.view) || NAV_ITEMS[0];
  const vmCount = state.vms.filter((v) => v.state !== 'TERMINATED').length;
  const groups = ['Console', 'Infrastructure', 'Governance'];
  const rrLabel = state.overview?.variant?.rollSuffixLabel || '42';

  let viewHtml = '';
  if (state.view === 'overview') viewHtml = renderOverview();
  else if (state.view === 'vms') viewHtml = renderVms();
  else if (state.view === 'hosts') viewHtml = renderHosts();
  else if (state.view === 'scheduler') viewHtml = renderScheduler();
  else if (state.view === 'elasticity') viewHtml = renderElasticity();
  else if (state.view === 'billing') viewHtml = renderBilling();
  else if (state.view === 'events') viewHtml = renderEvents();
  else if (state.view === 'tenants') viewHtml = renderTenants();

  return `
    <div class="console-shell">
      <aside class="sidebar ${state.mobileNavOpen ? 'open' : ''}">
        <div class="sidebar-brand">
          <div class="brand-row">
            <div class="brand-logo" style="width:32px;height:32px;font-size:15px;">N</div>
            <div>
              <div class="brand-name" style="font-size:16px;">NimbusLab</div>
              <div class="brand-tag">IaaS Console · RR=${rrLabel}</div>
            </div>
          </div>
        </div>

        <nav class="nav-list">
          ${groups.map((g) => `
            <div class="nav-group-label">${g}</div>
            ${NAV_ITEMS.filter((n) => n.group === g).map((n) => `
              <button class="nav-item ${state.view === n.id ? 'active' : ''}" data-nav="${n.id}">
                <span class="nav-icon">${n.icon}</span>
                <span>${esc(n.label)}</span>
                ${n.id === 'vms' ? `<span class="nav-badge">${vmCount}</span>` : ''}
              </button>
            `).join('')}
          `).join('')}
        </nav>

        <div class="sidebar-footer">
          <div class="user-chip">
            <div class="user-dot" style="background:${state.user.color || '#38bdf8'};">${esc(((state.displayName || state.user.name) || 'U')[0].toUpperCase())}</div>
            <div class="user-meta">
              <strong>${esc(state.displayName ? `${state.displayName}` : state.user.name)}</strong>
              <span>${esc(state.user.role === 'admin' ? 'Cloud Admin · All Clubs' : state.user.name)}</span>
            </div>
          </div>
          ${(state.meta?.demoAccounts || []).length ? `
            <div class="field" style="margin-bottom:8px;">
              <label for="switch-club-select" style="font-size:10.5px;text-transform:uppercase;letter-spacing:0.06em;">Switch Club / Role</label>
              <select class="select" id="switch-club-select" style="padding:6px 8px;font-size:12px;">
                ${(state.meta?.demoAccounts || []).map((acc) => `
                  <option value="${esc(acc.email)}" ${state.user.email === acc.email ? 'selected' : ''}>${esc(acc.label)}</option>
                `).join('')}
                ${!(state.meta?.demoAccounts || []).some((acc) => acc.email === state.user.email)
                  ? `<option value="__current__" selected>${esc(state.user.name)} (Personal)</option>`
                  : ''}
              </select>
            </div>
          ` : ''}
          <button class="btn btn-sm" id="logout-btn" style="width:100%;">Sign Out</button>
        </div>
      </aside>

      <div class="main-area">
        <header class="topbar">
          <div class="topbar-left">
            <button class="btn icon-btn mobile-menu-btn" id="mobile-menu-btn" aria-label="Menu">☰</button>
            <h1 class="topbar-title">${esc(activeNav.label)}</h1>
            <span class="pill pill-blue mono">RR=${rrLabel}</span>
          </div>
          <div class="topbar-right">
            <button class="btn btn-sm" id="refresh-btn" title="Refresh data">↻ Refresh</button>
            <button class="btn btn-sm" id="theme-toggle-btn">${state.theme === 'dark' ? '☀ Light' : '☾ Dark'}</button>
            <button class="btn btn-sm btn-primary" id="top-launch-vm-btn">+ Launch VM</button>
          </div>
        </header>

        <main class="content">
          ${viewHtml}
        </main>
      </div>
    </div>
  `;
}

// ── Render & Event Binding ────────────────────────────────
function render() {
  const app = document.getElementById('app');
  if (!state.user) {
    app.innerHTML = renderAuth();
    bindAuthEvents();
    return;
  }
  app.innerHTML = renderConsole();
  bindConsoleEvents();
}

function bindAuthEvents() {
  document.getElementById('quick-name')?.addEventListener('input', (e) => {
    state.displayName = e.target.value;
  });

  document.getElementById('retry-meta-btn')?.addEventListener('click', async () => {
    await loadMeta({ retries: 2, delayMs: 2000 });
  });

  document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.authTab = btn.dataset.authTab;
      render();
    });
  });

  document.querySelectorAll('[data-demo-email]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/auth/login', {
          method: 'POST',
          auth: false,
          body: { email: btn.dataset.demoEmail, password: btn.dataset.demoPass },
        });
        setToken(res.token);
        state.user = res.user;
        state.view = 'overview';
        showToast(`Signed in as ${res.user.name}`, 'success');
        await refreshCurrentView();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.getElementById('quick-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const rawName = document.getElementById('quick-name').value.trim();
    const selectedClub = document.getElementById('quick-club')?.value || '__personal__';
    if (!rawName) {
      showToast('Please enter your name', 'error');
      return;
    }
    state.displayName = rawName;
    localStorage.setItem('nimbuslab_display_name', rawName);

    const submitBtn = document.getElementById('quick-login-btn');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Entering Console…';
    }

    // If user chose an existing club or Cloud Admin, sign straight into that club workspace
    const demoAcc = (state.meta?.demoAccounts || []).find((a) => a.email === selectedClub);
    if (demoAcc) {
      try {
        const res = await apiFetch('/api/auth/login', {
          method: 'POST',
          auth: false,
          body: { email: demoAcc.email, password: demoAcc.pass },
        });
        setToken(res.token);
        state.user = res.user;
        state.view = 'overview';
        showToast(`Welcome, ${rawName} · ${res.user.name}`, 'success');
        await refreshCurrentView();
        return;
      } catch (err) {
        showToast(err.message, 'error');
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Enter Console →';
        }
        return;
      }
    }

    const GUEST_KEY = 'nimbuslab_guest_creds';
    let store = {};
    try { store = JSON.parse(localStorage.getItem(GUEST_KEY) || '{}'); } catch { store = {}; }
    const slug = rawName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'guest';

    const makeSecret = () => {
      const bytes = new Uint8Array(18);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    };

    try {
      // Reuse saved browser-local tenant credentials so returning with the same name restores your workspace
      const saved = store[slug];
      if (saved && saved.email && saved.password) {
        try {
          const loginRes = await apiFetch('/api/auth/login', {
            method: 'POST',
            auth: false,
            body: { email: saved.email, password: saved.password },
          });
          setToken(loginRes.token);
          state.user = loginRes.user;
          state.view = 'overview';
          showToast(`Welcome back, ${loginRes.user.name}!`, 'success');
          await refreshCurrentView();
          return;
        } catch {
          // Saved workspace no longer exists (e.g. after cluster reset) — fall through to re-create cleanly
        }
      }

      const password = makeSecret();
      let workspaceName = rawName;
      let email = `${slug}@guest.nimbuslab.local`;
      let regRes = null;

      try {
        regRes = await apiFetch('/api/auth/register', {
          method: 'POST',
          auth: false,
          body: { name: workspaceName, email, password },
        });
      } catch (regErr) {
        if (regErr.status !== 409) throw regErr;
        // Name already taken on another device/browser — create a fresh unique workspace instantly
        const tag = makeSecret().slice(0, 4);
        workspaceName = `${rawName} (${tag})`;
        email = `${slug}-${tag}@guest.nimbuslab.local`;
        regRes = await apiFetch('/api/auth/register', {
          method: 'POST',
          auth: false,
          body: { name: workspaceName, email, password },
        });
      }

      store[slug] = { email, password };
      localStorage.setItem(GUEST_KEY, JSON.stringify(store));
      setToken(regRes.token);
      state.user = regRes.user;
      state.view = 'overview';
      showToast(`Welcome, ${regRes.user.name}!`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Enter Console →';
      }
    }
  });

  document.getElementById('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;
    try {
      const res = await apiFetch('/api/auth/login', {
        method: 'POST',
        auth: false,
        body: { email, password },
      });
      setToken(res.token);
      state.user = res.user;
      state.view = 'overview';
      showToast(`Welcome back, ${res.user.name}`, 'success');
      await refreshCurrentView();
    } catch (err) {
      // If email is not registered yet, automatically provision a new tenant workspace
      // Existing accounts (including Admin) remain strictly password-protected.
      if (err.status === 401 && email && password.length >= 6) {
        const [rawUser = 'Tenant', rawDomain = 'workspace'] = email.split('@');
        const prettyUser = rawUser
          .replace(/[._-]+/g, ' ')
          .replace(/\b\w/g, (c) => c.toUpperCase())
          .trim() || 'Tenant';
        const autoName = `${prettyUser} (${rawDomain.toLowerCase()})`;
        try {
          const reg = await apiFetch('/api/auth/register', {
            method: 'POST',
            auth: false,
            body: { name: autoName, email, password },
          });
          setToken(reg.token);
          state.user = reg.user;
          state.view = 'overview';
          showToast(`Workspace created & signed in as ${reg.user.name}`, 'success');
          await refreshCurrentView();
          return;
        } catch (regErr) {
          if (regErr.status === 409) {
            showToast('Account already exists — incorrect password (or use a One-Click Demo button)', 'error');
            return;
          }
          showToast(regErr.message, 'error');
          return;
        }
      }
      showToast(err.message, 'error');
    }
  });

  document.getElementById('register-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiFetch('/api/auth/register', {
        method: 'POST',
        auth: false,
        body: {
          name: document.getElementById('reg-name').value.trim(),
          email: document.getElementById('reg-email').value.trim(),
          password: document.getElementById('reg-password').value,
        },
      });
      setToken(res.token);
      state.user = res.user;
      state.view = 'overview';
      showToast(`Tenant workspace created for ${res.user.name}`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function bindConsoleEvents() {
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.nav));
  });
  document.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.goto));
  });
  document.getElementById('mobile-menu-btn')?.addEventListener('click', () => {
    state.mobileNavOpen = !state.mobileNavOpen;
    render();
  });
  document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    render();
  });
  document.getElementById('refresh-btn')?.addEventListener('click', () => refreshCurrentView());
  document.getElementById('switch-club-select')?.addEventListener('change', async (e) => {
    const email = e.target.value;
    const acc = (state.meta?.demoAccounts || []).find((a) => a.email === email);
    if (!acc) return;
    try {
      const res = await apiFetch('/api/auth/login', {
        method: 'POST',
        auth: false,
        body: { email: acc.email, password: acc.pass },
      });
      setToken(res.token);
      state.user = res.user;
      showToast(`Switched to ${res.user.name}`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  document.getElementById('logout-btn')?.addEventListener('click', () => {
    setToken('');
    state.user = null;
    state.overview = null;
    render();
  });
  document.getElementById('top-launch-vm-btn')?.addEventListener('click', openCreateVmModal);
  document.getElementById('open-create-vm-btn')?.addEventListener('click', openCreateVmModal);

  // Overview spike shortcut
  document.getElementById('ov-spike-btn')?.addEventListener('click', triggerSpike);

  // VM filters & actions
  const vmSearch = document.getElementById('vm-search');
  if (vmSearch) {
    vmSearch.addEventListener('input', (e) => {
      state.vmSearch = e.target.value;
      render();
      const restored = document.getElementById('vm-search');
      if (restored) { restored.focus(); restored.setSelectionRange(state.vmSearch.length, state.vmSearch.length); }
    });
  }
  document.getElementById('vm-filter-state')?.addEventListener('change', (e) => {
    state.vmFilterState = e.target.value;
    render();
  });
  document.querySelectorAll('[data-vm-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.vmAction;
      const vmId = btn.dataset.vmId;
      try {
        const res = await apiFetch(`/api/vms/${vmId}/${action}`, { method: 'POST' });
        showToast(`VM ${res.vm.name} → ${res.vm.state}`, 'success');
        await refreshCurrentView();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
  document.querySelectorAll('[data-open-migrate]').forEach((btn) => {
    btn.addEventListener('click', () => openMigrateModal(btn.dataset.openMigrate));
  });
  document.querySelectorAll('[data-open-resize]').forEach((btn) => {
    btn.addEventListener('click', () => openResizeModal(btn.dataset.openResize));
  });
  document.querySelectorAll('[data-vm-snap]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/vms/${btn.dataset.vmSnap}/snapshots`, { method: 'POST', body: {} });
        showToast(`Snapshot ${res.snapshot.name} (${res.snapshot.size_gb} GB) created`, 'success');
        await refreshCurrentView();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Hosts controls
  document.getElementById('add-burst-host-btn')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/hosts/scale-out', { method: 'POST' });
      showToast(`Provisioned elastic burst host ${res.host.hostId} (${res.host.zone})`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  document.getElementById('rebalance-btn')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/hosts/rebalance', { method: 'POST', body: { mode: 'balance' } });
      showToast(`Load balancer completed: ${res.movedCount} VM(s) migrated`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  document.getElementById('consolidate-btn')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/hosts/rebalance', { method: 'POST', body: { mode: 'consolidate' } });
      showToast(`Consolidation completed: ${res.movedCount} VM(s) packed`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  document.querySelectorAll('[data-host-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/hosts/${btn.dataset.hostToggle}/status`, {
          method: 'POST',
          body: { status: btn.dataset.hostNext, drain: true },
        });
        showToast(
          res.status === 'maintenance'
            ? `Host ${res.hostId} in maintenance (drained ${res.evacuated.length} VM(s))`
            : `Host ${res.hostId} is active again`,
          'success'
        );
        await refreshCurrentView();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Scheduler simulator
  document.getElementById('run-sim-btn')?.addEventListener('click', async () => {
    state.schedulerSimReq = {
      vcpu: Number(document.getElementById('sim-vcpu').value),
      ramGb: Number(document.getElementById('sim-ram').value),
      storageGb: Number(document.getElementById('sim-ssd').value),
      preferredZone: '',
    };
    state.schedulerSim = await apiFetch('/api/vms/preview', { method: 'POST', body: state.schedulerSimReq });
    render();
  });

  // Elasticity & ASG
  document.getElementById('eval-elastic-btn')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/elasticity/evaluate', { method: 'POST' });
      showToast(`Auto-scaler: ${res.action.toUpperCase()} — ${res.reason}`, res.action === 'noop' ? 'info' : 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  document.getElementById('sim-spike-btn')?.addEventListener('click', triggerSpike);
  document.getElementById('policy-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/elasticity/policy', {
        method: 'PUT',
        body: {
          enabled: document.getElementById('pol-enabled').checked,
          scaleOutThresholdPct: Number(document.getElementById('pol-out').value),
          scaleInThresholdPct: Number(document.getElementById('pol-in').value),
          maxBurstHosts: Number(document.getElementById('pol-burst').value),
          defaultScheduler: document.getElementById('pol-sched').value,
        },
      });
      showToast('Elasticity policy saved', 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  document.getElementById('open-create-asg-btn')?.addEventListener('click', openCreateAsgModal);
  document.querySelectorAll('[data-asg-sim]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch(`/api/asg/${btn.dataset.asgSim}/simulate`, {
          method: 'POST',
          body: { cpuPct: Number(btn.dataset.asgCpu) },
        });
        showToast(
          res.action === 'scale_out' ? `ASG scaled OUT → ${res.vmName} on ${res.hostId} (${res.replicas} replicas)`
          : res.action === 'scale_in' ? `ASG scaled IN → terminated ${res.vmName} (${res.replicas} replicas)`
          : res.reason,
          res.action === 'steady' ? 'info' : 'success'
        );
        await refreshCurrentView();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Billing & virtual clock
  document.querySelectorAll('[data-clock-add]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/clock/advance', {
          method: 'POST',
          body: { hours: Number(btn.dataset.clockAdd) },
        });
        showToast(`Virtual clock advanced +${res.addedHours}h (total +${res.virtualOffsetHours}h). Bills recomputed!`, 'success');
        await refreshCurrentView();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
  document.getElementById('billing-export-csv')?.addEventListener('click', () => {
    downloadCsv('/api/billing/export.csv', 'nimbuslab-billing.csv').catch((e) => showToast(e.message, 'error'));
  });
  document.querySelectorAll('[data-del-snap]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/snapshots/${btn.dataset.delSnap}`, { method: 'DELETE' });
        showToast('Snapshot deleted and stopped metering', 'success');
        await refreshCurrentView();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Event log
  const evSearch = document.getElementById('event-search');
  if (evSearch) {
    evSearch.addEventListener('change', async (e) => {
      state.eventSearch = e.target.value;
      await refreshCurrentView();
    });
  }
  document.getElementById('event-type-filter')?.addEventListener('change', async (e) => {
    state.eventFilterType = e.target.value;
    await refreshCurrentView();
  });
  document.getElementById('verify-chain-btn')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/events/verify');
      showToast(res.valid ? `Hash chain verified across all ${res.totalEvents} immutable events!` : `Broken at #${res.brokenAtSeq}`, res.valid ? 'success' : 'error');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  document.getElementById('events-export-csv')?.addEventListener('click', () => {
    downloadCsv('/api/events/export.csv', 'nimbuslab-events.csv').catch((e) => showToast(e.message, 'error'));
  });
  document.querySelectorAll('[data-toggle-evt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const seq = Number(btn.dataset.toggleEvt);
      state.expandedEventSeq = state.expandedEventSeq === seq ? null : seq;
      render();
    });
  });

  // Tenants & Variant Studio
  document.querySelectorAll('[data-edit-quota]').forEach((btn) => {
    btn.addEventListener('click', () => openEditQuotaModal(btn.dataset.editQuota));
  });
  document.getElementById('preview-rr-btn')?.addEventListener('click', async () => {
    state.variantInputRr = Math.max(0, Math.min(99, Number(document.getElementById('rr-input').value) || 0));
    state.variantPreview = await apiFetch(`/api/variant/preview?rr=${state.variantInputRr}`);
    render();
  });
  document.getElementById('reset-rr-btn')?.addEventListener('click', async () => {
    const rr = Math.max(0, Math.min(99, Number(document.getElementById('rr-input').value) || 0));
    try {
      const res = await apiFetch('/api/cluster/reset', { method: 'POST', body: { rollSuffix: rr } });
      setToken(res.token);
      state.user = res.user;
      state.variantInputRr = res.variant.rollSuffix;
      showToast(`Cluster re-seeded with Roll-Number Variant RR=${res.variant.rollSuffixLabel}!`, 'success');
      await refreshCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function triggerSpike() {
  try {
    const res = await apiFetch('/api/elasticity/spike', { method: 'POST' });
    const msg = res.elasticity.action === 'scale_out'
      ? `Spike spawned ${res.spawned.length} load VMs → Auto-scaled OUT ${res.elasticity.host.hostId}!`
      : `Spike spawned ${res.spawned.length} load VMs (pressure ${res.cluster.pressurePct}%)`;
    showToast(msg, 'success');
    await refreshCurrentView();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ── Boot ──────────────────────────────────────────────────
function preserveAuthFocusAndRender() {
  const nameEl = document.getElementById('quick-name');
  if (nameEl) state.displayName = nameEl.value;
  const wasNameFocused = document.activeElement === nameEl;
  const selStart = wasNameFocused ? nameEl.selectionStart : null;
  const selEnd = wasNameFocused ? nameEl.selectionEnd : null;
  render();
  if (wasNameFocused) {
    const nextEl = document.getElementById('quick-name');
    if (nextEl) {
      nextEl.focus();
      if (selStart !== null && selEnd !== null) nextEl.setSelectionRange(selStart, selEnd);
    }
  }
}

async function loadMeta({ retries = 3, delayMs = 2500 } = {}) {
  state.metaStatus = 'loading';
  state.metaError = '';
  if (!state.user) preserveAuthFocusAndRender();

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      state.meta = await apiFetch('/api/meta', { auth: false });
      state.metaStatus = 'ready';
      state.metaError = '';
      if (!state.user) preserveAuthFocusAndRender();
      return state.meta;
    } catch (err) {
      state.metaError = err.message || 'Network error';
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
      }
    }
  }

  state.metaStatus = 'error';
  if (!state.user) preserveAuthFocusAndRender();
  return null;
}

async function boot() {
  applyTheme(state.theme);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
  });

  const meta = await loadMeta({ retries: 3, delayMs: 2500 });
  if (meta && getToken()) {
    try {
      const me = await apiFetch('/api/auth/me');
      state.user = me.user;
      await refreshCurrentView({ silent: true });
      return;
    } catch {
      setToken('');
      state.user = null;
    }
  }
  if (!state.user) preserveAuthFocusAndRender();
}

boot();
