'use strict';
// Dashboard: plain JavaScript, no build step. Polls the API every 5 seconds.

const COLORS = { amazon: 'var(--amazon)', walmart: 'var(--walmart)', shopify: 'var(--shopify)' };
const NAMES = { amazon: 'Amazon', walmart: 'Walmart', shopify: 'Shopify' };
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (cents) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const ago = (iso) => {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body.data;
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- renderers ----------
function renderKpis(s) {
  $('k-rev').textContent = money(s.revenue_7d_cents);
  $('k-units').textContent = s.units_7d.toLocaleString();
  $('k-orders').textContent = s.orders_7d.toLocaleString();
  $('k-conf').textContent = s.open_conflicts;
  $('k-conf-box').classList.toggle('alert', s.open_conflicts > 0);
  $('k-queue').textContent = s.dead_jobs ? `${s.queued_jobs} · ${s.dead_jobs} dead` : `${s.queued_jobs} queued`;
}

function renderChannels(status) {
  $('channels').innerHTML = status.channels.map((c) => {
    const run = c.last_run;
    const stats = run?.stats || {};
    const line = run?.kind === 'reconcile'
      ? `checked ${stats.checked ?? 0} · drift ${stats.drifted ?? 0}`
      : `fetched ${stats.fetched ?? 0} · new ${stats.created ?? 0} · dup ${stats.duplicate ?? 0}`;
    return `<div class="channel">
      <span class="swatch" style="background:${COLORS[c.code]}"></span>
      <div class="name">${esc(c.name)} <span class="mode">${c.ingest_mode === 'webhook' ? 'webhooks + backfill' : 'polling'}</span></div>
      <div class="meta"><span class="dot ${c.last_error ? 'bad' : ''}"></span>synced ${ago(c.last_success_at)} · ${line}</div>
      ${c.last_error ? `<div class="err">${esc(c.last_error).slice(0, 120)}</div>` : '<div class="meta">&nbsp;</div>'}
    </div>`;
  }).join('');
}

function renderStock(products) {
  const max = Math.max(...products.map((p) => p.on_hand), 1);
  $('stock').innerHTML = products.map((p) => {
    const chips = ['amazon', 'walmart', 'shopify'].map((ch) => {
      const c = p.channels[ch];
      if (!c) return '';
      const shown = c.lastPushedQty;
      const off = shown !== null && shown !== p.available_to_sell;
      return `<span class="chip ${off ? 'off' : ''}" style="${off ? '' : `color:${COLORS[ch]}`}" title="${NAMES[ch]} · ${esc(c.channelSku)}">
        <span>${ch[0].toUpperCase()}</span>${shown ?? '–'}</span>`;
    }).join('');
    return `<tr>
      <td><div class="sku">${esc(p.sku)}</div><div class="title">${esc(p.title)}</div></td>
      <td class="num">${p.on_hand}<div class="bar"><i style="width:${(p.on_hand / max) * 100}%"></i><b style="left:${((p.on_hand - p.reserved) / max) * 100}%;width:${(p.reserved / max) * 100}%"></b></div></td>
      <td class="num">${p.reserved}</td>
      <td class="num">${p.safety_buffer}</td>
      <td class="num avail ${p.available_to_sell === 0 ? 'zero' : ''}">${p.available_to_sell}</td>
      <td><div class="chips">${chips}</div></td>
      <td class="num"><button class="btn ghost small" data-restock="${esc(p.sku)}" type="button">Restock</button></td>
    </tr>`;
  }).join('');
}

function renderConflicts(list) {
  if (!list.length) {
    $('conflicts').innerHTML = '<li class="empty">Nothing needs you. Every order has stock behind it.</li>';
    return;
  }
  $('conflicts').innerHTML = list.map((c) => {
    const d = c.details || {};
    let why = '';
    if (c.type === 'oversell') why = `${NAMES[c.channel]} order ${esc(c.external_order_id)} wants ${d.requested}, only ${d.free} free.`;
    else if (c.type === 'unknown_sku') why = `${NAMES[c.channel]} sold SKU ${esc((d.channelSkus || []).join(', '))}, which isn't mapped to a product.`;
    else why = esc(JSON.stringify(d));
    const actions = c.type === 'oversell'
      ? `<button class="btn small" data-resolve="${c.id}" data-action="cancel_order" type="button">Cancel on ${NAMES[c.channel]}</button>
         <button class="btn ghost small" data-resolve="${c.id}" data-action="reserve_now" type="button">Reserve after restock</button>`
      : `<button class="btn ghost small" data-resolve="${c.id}" data-action="dismiss" type="button">Dismiss</button>`;
    return `<li>
      <div class="what"><span class="tag">${c.type.replace('_', ' ')}</span>${esc(c.sku || '')}</div>
      <div class="why">${why} <span class="muted">${ago(c.created_at)}</span></div>
      <div class="actions">${actions}</div>
    </li>`;
  }).join('');
}

function renderChart(byDay, byChannel) {
  const days = [];
  for (let i = 13; i >= 0; i--) days.push(new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10));
  const map = new Map(byDay.map((d) => [d.key, d.revenue_cents]));
  const vals = days.map((d) => map.get(d) || 0);
  const max = Math.max(...vals, 1);
  const W = 420; const H = 120; const pad = 16; const bw = (W - 4) / days.length;
  const bars = vals.map((v, i) => {
    const h = Math.max(1, ((H - pad - 4) * v) / max);
    const isToday = i === days.length - 1;
    return `<rect x="${i * bw + 2}" y="${H - pad - h}" width="${bw - 4}" height="${h}" fill="${isToday ? 'var(--signal)' : 'var(--ink)'}"><title>${days[i]} · ${money(v)}</title></rect>`;
  }).join('');
  $('chart').innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Revenue per day">
    <line x1="0" x2="${W}" y1="${H - pad}" y2="${H - pad}" stroke="var(--rule)"/>
    ${bars}
    <text class="axis" x="2" y="${H - 2}">${days[0].slice(5)}</text>
    <text class="axis" x="${W - 2}" y="${H - 2}" text-anchor="end">today</text>
  </svg>`;
  const total = byChannel.reduce((s, c) => s + c.revenue_cents, 0) || 1;
  $('split').innerHTML = byChannel.map((c) => `<div style="width:${(c.revenue_cents / total) * 100}%;background:${COLORS[c.key]}" title="${NAMES[c.key]}"></div>`).join('');
  const legend = byChannel.map((c) => `<span><i style="background:${COLORS[c.key]}"></i>${NAMES[c.key]} ${money(c.revenue_cents)}</span>`).join('');
  let el = document.getElementById('legend');
  if (!el) { el = document.createElement('div'); el.id = 'legend'; el.className = 'legend'; $('split').after(el); }
  el.innerHTML = legend;
}

function renderOrders(list) {
  $('orders').innerHTML = list.map((o) => `<li>
    <span class="pip" style="background:${COLORS[o.channel]}"></span>
    <div><div class="who">${esc(o.skus || '?')} × ${o.units}</div><div class="when">${NAMES[o.channel]} · ${esc(o.external_order_id)} · ${ago(o.ordered_at)}</div></div>
    <span class="status ${o.status}">${o.status.replace('_', ' ')}</span>
  </li>`).join('') || '<li class="empty">No orders yet.</li>';
}

// ---------- refresh loop ----------
async function refresh() {
  try {
    const from = new Date(Date.now() - 14 * 86400_000).toISOString().slice(0, 10);
    const [summary, status, products, conflicts, byDay, byChannel, orders] = await Promise.all([
      api('/api/reports/summary'),
      api('/api/sync/status'),
      api('/api/products'),
      api('/api/conflicts'),
      api(`/api/reports/sales?groupBy=day&from=${from}`),
      api(`/api/reports/sales?groupBy=channel&from=${from}`),
      api('/api/orders?limit=8'),
    ]);
    renderKpis(summary);
    renderChannels(status);
    renderStock(products);
    renderConflicts(conflicts);
    renderChart(byDay, byChannel);
    renderOrders(orders);
    $('clock').textContent = `updated ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    $('clock').textContent = `API unreachable: ${err.message}`;
  }
}

async function withButton(btn, fn) {
  btn.disabled = true;
  try { await fn(); } catch (err) { toast(err.message); } finally { btn.disabled = false; refresh(); }
}

$('sync').addEventListener('click', (e) => withButton(e.currentTarget, async () => {
  const r = await api('/api/sync/run', { method: 'POST' });
  const created = Object.values(r.polled).reduce((s, x) => s + (x.created || 0), 0);
  toast(`Synced: ${created} new order${created === 1 ? '' : 's'}, ${r.jobs.done} push${r.jobs.done === 1 ? '' : 'es'}`);
}));

$('reconcile').addEventListener('click', (e) => withButton(e.currentTarget, async () => {
  const r = await api('/api/sync/reconcile', { method: 'POST' });
  const drift = Object.values(r.reconciled).reduce((s, x) => s + (x.drifted || 0), 0);
  toast(drift ? `Fixed ${drift} listing${drift === 1 ? '' : 's'} that had drifted` : 'All channels match');
}));

document.addEventListener('click', (e) => {
  const resolve = e.target.closest('[data-resolve]');
  if (resolve) {
    withButton(resolve, async () => {
      const r = await api(`/api/conflicts/${resolve.dataset.resolve}/resolve`, { method: 'POST', body: JSON.stringify({ action: resolve.dataset.action }) });
      toast(`Resolved: ${r.resolution.replaceAll('_', ' ')}`);
    });
  }
  const restock = e.target.closest('[data-restock]');
  if (restock) {
    const qty = Number(window.prompt(`Units received for ${restock.dataset.restock}?`, '10'));
    if (!Number.isInteger(qty) || qty <= 0) return;
    withButton(restock, async () => {
      await api(`/api/inventory/${encodeURIComponent(restock.dataset.restock)}`, { method: 'PATCH', body: JSON.stringify({ delta: qty, reason: 'delivery_received' }) });
      toast(`Added ${qty} to ${restock.dataset.restock}`);
    });
  }
});

refresh();
setInterval(refresh, 5000);
