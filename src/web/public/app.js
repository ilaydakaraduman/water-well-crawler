const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n ?? 0).toLocaleString('en-US');
const api = async (url, init) => {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error?.message ?? `Request failed (${res.status})`);
  return body;
};
const duration = (ms) => {
  if (ms === null || ms === undefined) return '';
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} m ${s % 60} s` : `${s} s`;
};
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const label = (status) => String(status ?? '').replace(/_/g, ' ');

/** Builds an element with text content only. Crawled data never goes in as HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else node[k] = v;
  }
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}
const safeLink = (url, text) => (/^https?:\/\//i.test(url ?? '')
  ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, text)
  : text);
const pill = (status) => el('span', { class: `pill s-${status}` }, label(status));
const cell = (value, cls) => el('td', cls ? { class: cls } : {}, value ?? '');
const row = (...cells) => el('tr', {}, ...cells);
const runIdFromPath = () => location.pathname.split('/')[2];

async function homePage() {
  const states = await api('/api/states');
  for (const s of states) {
    $('state').append(el('option', { value: s.code }, s.hasAdapter ? `${s.name} (state sources available)` : `${s.name} (national sources only)`));
  }
  const showError = (message) => {
    $('error').textContent = message;
    $('error').hidden = !message;
  };
  $('state').addEventListener('change', async () => {
    const code = $('state').value;
    $('county').replaceChildren(el('option', { value: '' }, code ? 'Choose a county' : 'Choose a state first'));
    $('county').disabled = !code;
    $('start').disabled = true;
    $('plan').hidden = true;
    if (!code) return;
    for (const c of await api(`/api/states/${code}/counties`)) $('county').append(el('option', { value: c.geoid }, c.name));
  });
  $('county').addEventListener('change', async () => {
    const geoid = $('county').value;
    $('start').disabled = !geoid;
    $('plan').hidden = !geoid;
    if (!geoid) return;
    const sources = await api(`/api/sources?state=${$('state').value}&county=${geoid}`);
    $('plan-rows').replaceChildren(...sources.map((s) => row(
      cell(s.name), cell(s.publisher), cell(s.access), cell(s.terms), cell(s.unavailable ?? (s.terms === 'restricted' ? s.termsNotes : '')),
    )));
  });
  $('crawl-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('');
    $('start').disabled = true;
    try {
      const run = await api('/api/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: $('state').value, county: $('county').value, allowUnreviewed: $('allow-unreviewed').checked }),
      });
      location.href = `/runs/${run.id}`;
    } catch (err) {
      showError(err.message);
      $('start').disabled = false;
    }
  });
}

const RESULT_COLUMNS = {
  wells: ['source_id', 'source_record_id', 'name', 'latitude', 'longitude', 'location_accuracy', 'well_depth_ft', 'aquifer_name', 'well_status', 'construction_date', 'source_url', 'retrieved_at'],
  water_levels: ['source_id', 'well_source_record_id', 'measured_at', 'depth_to_water_ft', 'water_level_elev_ft', 'method', 'source_url', 'retrieved_at'],
  water_quality: ['source_id', 'well_source_record_id', 'sampled_at', 'characteristic', 'value_text', 'unit', 'fraction', 'source_url', 'retrieved_at'],
  driller_reports: ['source_id', 'well_source_record_id', 'report_type', 'completed_on', 'driller_name', 'total_depth_ft', 'source_url', 'retrieved_at'],
};

async function runPage() {
  const id = runIdFromPath();
  const state = { page: 1, pages: 1, sort: '', dir: 'asc', timer: null };
  $('log-link').href = `/runs/${id}/log`;

  function exportLinks() {
    const source = $('filter-source').value;
    const q = source ? `&source=${encodeURIComponent(source)}` : '';
    $('export-csv').href = `/api/runs/${id}/export?format=csv${q}`;
    $('export-json').href = `/api/runs/${id}/export?format=json${q}`;
  }

  function renderSources(sources) {
    const current = $('filter-source').value;
    if ($('filter-source').options.length !== sources.length + 1) {
      $('filter-source').replaceChildren(el('option', { value: '' }, 'All sources'), ...sources.map((s) => el('option', { value: s.source_id }, s.source_name)));
      $('filter-source').value = current;
    }
    $('sources').replaceChildren(...sources.map((s) => {
      const detail = s.reason_code
        ? el('span', {}, `${s.reason_code}: ${s.reason_detail ?? ''} `, s.manual_url ? safeLink(s.manual_url, 'Open manually') : null)
        : (s.phase ?? '');
      return row(
        el('td', {}, safeLink(s.homepage_url, s.source_name)), el('td', {}, pill(s.status)),
        cell(fmt(s.pages_visited), 'n'), cell(fmt(s.wells), 'n'), cell(fmt(s.water_levels), 'n'), cell(fmt(s.water_quality), 'n'),
        el('td', { class: 'detail' }, detail),
      );
    }));
  }

  async function refreshRun() {
    const { run, sources } = await api(`/api/runs/${id}`);
    document.title = `${run.county_name} Crawl`;
    $('title').textContent = `${run.county_name}, ${run.state_code}`;
    $('status').className = `pill s-${run.status}`;
    $('status').textContent = label(run.status);
    $('elapsed').textContent = run.duration_ms !== null ? `${duration(run.duration_ms)}, started ${when(run.started_at)}` : `Started ${when(run.started_at)}`;
    $('cancel').hidden = !['queued', 'running'].includes(run.status);
    renderSources(sources);
    return run;
  }

  async function refreshRecords() {
    const type = $('filter-type').value;
    const params = new URLSearchParams({ type, page: state.page, pageSize: 50 });
    if ($('filter-source').value) params.set('source', $('filter-source').value);
    if ($('filter-q').value) params.set('q', $('filter-q').value);
    if (state.sort) {
      params.set('sort', state.sort);
      params.set('dir', state.dir);
    }
    const { rows, total } = await api(`/api/runs/${id}/records?${params}`);
    const columns = RESULT_COLUMNS[type];
    $('result-head').replaceChildren(...columns.map((c) => {
      const button = el('button', { class: 'sort', type: 'button' }, label(c) + (state.sort === c ? (state.dir === 'asc' ? ' ▲' : ' ▼') : ''));
      button.addEventListener('click', () => {
        state.dir = state.sort === c && state.dir === 'asc' ? 'desc' : 'asc';
        state.sort = c;
        void refreshRecords();
      });
      return el('th', {}, button);
    }));
    $('result-rows').replaceChildren(...(rows.length
      ? rows.map((r) => el('tr', {}, ...columns.map((c) => (c === 'source_url'
        ? el('td', { class: 'url' }, safeLink(r.source_url, 'Source link'))
        : cell(c === 'retrieved_at' ? when(r[c]) : r[c])))))
      : [el('tr', {}, el('td', { colSpan: columns.length, class: 'muted' }, 'No records for this selection.'))]));
    state.pages = Math.max(Math.ceil(total / 50), 1);
    $('page-info').textContent = `Page ${state.page} of ${fmt(state.pages)}, ${fmt(total)} records`;
    $('prev').disabled = state.page <= 1;
    $('next').disabled = state.page >= state.pages;
  }

  const reset = () => {
    state.page = 1;
    exportLinks();
    void refreshRecords();
  };
  $('filter-source').addEventListener('change', reset);
  $('filter-type').addEventListener('change', () => {
    state.sort = '';
    reset();
  });
  let debounce;
  $('filter-q').addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(reset, 300);
  });
  $('prev').addEventListener('click', () => {
    state.page--;
    void refreshRecords();
  });
  $('next').addEventListener('click', () => {
    state.page++;
    void refreshRecords();
  });
  $('cancel').addEventListener('click', async () => {
    $('cancel').disabled = true;
    await api(`/api/runs/${id}/cancel`, { method: 'POST' });
  });

  exportLinks();
  const run = await refreshRun();
  await refreshRecords();
  if (!['queued', 'running'].includes(run.status)) return;

  const source = new EventSource(`/api/runs/${id}/events`);
  let pending = false;
  source.onmessage = (message) => {
    const event = JSON.parse(message.data);
    if (event.type === 'run:finished') {
      source.close();
      void refreshRun().then(refreshRecords);
      return;
    }
    if (pending || event.type === 'log') return;
    pending = true;
    setTimeout(async () => {
      pending = false;
      await refreshRun();
    }, 500);
  };
  state.timer = setInterval(() => void refreshRecords(), 5000);
  source.addEventListener('error', () => void refreshRun());
}

async function runsPage() {
  const runs = await api('/api/runs');
  $('empty').hidden = runs.length > 0;
  $('runs').replaceChildren(...runs.map((r) => row(
    cell(when(r.started_at)), cell(`${r.county_name}, ${r.state_code}`), el('td', {}, pill(r.status)), cell(duration(r.duration_ms)),
    cell(r.sources_ok, 'n'), cell(r.sources_skipped, 'n'), cell(r.sources_failed, 'n'), cell(fmt(r.total_records), 'n'),
    el('td', { class: 'links' }, el('a', { href: `/runs/${r.id}` }, 'Results'), ' ', el('a', { href: `/runs/${r.id}/log` }, 'Log')),
  )));
}

async function logPage() {
  const id = runIdFromPath();
  $('back').href = `/runs/${id}`;
  for (const [link, name] of [['dl-jsonl', 'log.jsonl'], ['dl-json', 'summary.json'], ['dl-md', 'summary.md']]) {
    $(link).href = `/api/runs/${id}/artifact/${name}`;
  }
  const { run, sources } = await api(`/api/runs/${id}`);
  $('title').textContent = `Log: ${run.county_name}, ${run.state_code}`;
  $('source').append(...sources.map((s) => el('option', { value: s.source_id }, s.source_name)));

  if (run.summary_json) {
    const s = JSON.parse(run.summary_json);
    const t = s.totals;
    $('summary').hidden = false;
    $('summary-line').textContent = `${label(s.status)} in ${duration(s.durationMs)}: ${t.sourcesTried} sources tried, ${t.completed} completed, ${t.skipped} skipped, ${t.failed} failed, ${fmt(t.pagesVisited)} pages visited, ${fmt(t.wells + t.waterLevels + t.waterQuality + t.drillerReports)} records. Well matches: ${s.wellMatches.exact_id} exact ID, ${s.wellMatches.likely} likely, ${s.wellMatches.possible} possible.`;
    $('summary-rows').replaceChildren(...s.sources.map((x) => row(
      cell(x.name), el('td', {}, pill(x.status)), cell(fmt(x.pagesVisited), 'n'), cell(fmt(x.records.wells), 'n'),
      cell(fmt(x.records.waterLevels), 'n'), cell(fmt(x.records.waterQuality), 'n'), cell(duration(x.durationMs)),
      el('td', { class: 'detail' }, x.reasonCode ? `${x.reasonCode}: ${x.reasonDetail ?? ''}` : ''),
    )));
    $('notes').replaceChildren(...s.sources.flatMap((x) => x.notes.map((n) => el('li', {}, `${x.name}: ${n}`))));
  }

  async function refreshEvents() {
    const params = new URLSearchParams();
    if ($('level').value) params.set('level', $('level').value);
    if ($('source').value) params.set('source', $('source').value);
    const events = await api(`/api/runs/${id}/log?${params}`);
    $('events').replaceChildren(...events.map((e) => row(
      cell(new Date(e.time).toLocaleTimeString()), el('td', {}, el('span', { class: `level l-${e.level}` }, e.level)), cell(e.source_id ?? ''), el('td', { class: 'detail' }, e.msg),
    )));
  }
  $('level').addEventListener('change', refreshEvents);
  $('source').addEventListener('change', refreshEvents);
  await refreshEvents();
  if (['queued', 'running'].includes(run.status)) setInterval(refreshEvents, 3000);
}

const pages = { home: homePage, run: runPage, runs: runsPage, log: logPage };
pages[document.body.dataset.page]().catch((err) => {
  const box = el('p', { class: 'error', role: 'alert' }, err.message);
  document.querySelector('main').prepend(box);
});
