// Shared helpers for the pages. No framework; every page loads this first.
export const $ = (sel, root = document) => root.querySelector(sel);
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const fmt = (n) => (n ?? 0).toLocaleString('en-US');
export const dur = (ms) => { const s = Math.round((ms ?? 0) / 1000); return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} m` : s >= 60 ? `${Math.floor(s / 60)} m ${s % 60} s` : `${s} s`; };
export const time = (iso) => (iso ? new Date(iso).toLocaleString() : '');
export const KINDS = ['wells', 'water_levels', 'water_quality', 'driller_reports', 'documents'];
export const KIND_LABEL = { wells: 'Wells', water_levels: 'Levels', water_quality: 'Quality', driller_reports: 'Reports', documents: 'Docs' };
export const APPROACHES = ['api', 'browser', 'download'];
export const APPROACH_LABEL = { api: 'Public API', browser: 'Browser navigation', download: 'File downloads' };
export const pill = (a) => `<span class="pill ${esc(a)}">${esc(a)}</span>`;
export const status = (s) => `<span class="st-${esc(s)}">${esc(String(s ?? '').replace(/_/g, ' '))}</span>`;

export async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { ...(opts.body ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) } });
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
  return body;
}

export function nav() {
  const h = document.createElement('header');
  h.className = 'top';
  h.innerHTML = '<strong>Water Well Crawler</strong><a href="/">New crawl</a><a href="/history">History</a><a href="/explore">Data explorer</a><a href="/api">Data API</a>';
  document.body.prepend(h);
}

/** Counts table: approach rows × kind columns. `counts` maps kind and approach names to numbers per row key. */
export function countTable(rows) {
  return `<table><tr><th></th>${KINDS.map((k) => `<th class="num">${KIND_LABEL[k]}</th>`).join('')}</tr>${rows.map(([label, c]) =>
    `<tr><td>${label}</td>${KINDS.map((k) => `<td class="num">${fmt(c?.[k])}</td>`).join('')}</tr>`).join('')}</table>`;
}
