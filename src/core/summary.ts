import { config } from '../config.ts';
import type { Row, Store } from '../store/db.ts';
import { ACCEPTED } from './planner.ts';

const KINDS = ['wells', 'water_levels', 'water_quality', 'driller_reports', 'documents'] as const;
const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** The end-of-run report (06 §3). Rewritten at each stop and at the end. */
export function buildSummary(store: Store, runId: string, matches: { run: Record<string, number>; day: Record<string, number> }) {
  const run = store.getRun(runId)!;
  const collectors = store.collectors(runId);
  const discovered = store.discovered(runId);
  const budget = JSON.parse(run.budget_json ?? '{}');
  const sum = (rows: Row[], key: string) => rows.reduce((n, r) => n + (r[key] ?? 0), 0);
  const counts = (rows: Row[]) => Object.fromEntries(KINDS.map((k) => [camel(k), sum(rows, k)]));
  const options = JSON.parse(run.options_json ?? '{}');
  const rejected: Record<string, number> = {};
  for (const d of discovered.filter((x) => !ACCEPTED(x.terms_decision))) {
    const reason = String(d.terms_decision).replace('skipped:', '');
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  }
  const byKind: Record<string, number> = {};
  for (const d of discovered.filter((x) => ACCEPTED(x.terms_decision))) byKind[d.kind] = (byKind[d.kind] ?? 0) + 1;

  return {
    runId: run.id,
    collectionDay: run.collection_day,
    county: { geoid: run.county_geoid, name: run.county_name, state: run.state_code },
    status: run.status,
    sessions: store.sessions(runId).map((s) => ({ startedAt: s.started_at, endedAt: s.ended_at, endReason: s.end_reason })),
    activeMs: run.active_ms ?? 0,
    options,
    discovery: {
      countyBoundary: budget.boundary ?? 'unknown',
      candidates: discovered.length,
      accepted: discovered.filter((x) => ACCEPTED(x.terms_decision)).length,
      rejected,
      byKind,
    },
    approaches: (options.approaches ?? []).map((method: string) => {
      const rows = collectors.filter((c) => c.approach === method);
      return {
        method,
        status: budget.approachStatus?.[method] ?? 'unknown',
        budget: budget.usage?.[method] ?? null,
        totals: { requests: sum(rows, 'requests'), pagesVisited: sum(rows, 'pages_visited'), downloads: sum(rows, 'downloads'), ...counts(rows) },
        collectors: rows.map((c) => ({
          collectorId: c.collector_id, sourceId: c.source_id, sourceName: c.source_name, status: c.status,
          reasonCode: c.reason_code ?? undefined, reasonDetail: c.reason_detail ?? undefined, manualUrl: c.manual_url ?? undefined,
          durationMs: c.duration_ms ?? 0, requests: c.requests, pagesVisited: c.pages_visited, downloads: c.downloads,
          records: counts([c]), rejected: c.records_rejected, outOfArea: c.out_of_area, personalFieldsRemoved: c.personal_fields_removed,
          countyAssignment: JSON.parse(c.county_assignment_json ?? '{}'), notes: JSON.parse(c.notes_json ?? '[]') as string[],
        })),
      };
    }),
    totals: {
      requests: sum(collectors, 'requests'), pagesVisited: sum(collectors, 'pages_visited'), cacheHits: sum(collectors, 'cache_hits'),
      bytes: sum(collectors, 'bytes'), downloads: sum(collectors, 'downloads'), ...counts(collectors),
    },
    wellMatches: matches,
    appVersion: config.version,
  };
}

export type Summary = ReturnType<typeof buildSummary>;

const fmt = (n: number) => (n ?? 0).toLocaleString('en-US');
export const formatDuration = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} m` : s >= 60 ? `${Math.floor(s / 60)} m ${s % 60} s` : `${s} s`;
};

export function renderSummaryMd(s: Summary): string {
  const out: string[] = [
    `# Crawl: ${s.county.name}, ${s.county.state} (${String(s.status).replace(/_/g, ' ')})`,
    '',
    `Run ${s.runId} · collection day ${s.collectionDay} · active ${formatDuration(s.activeMs)} · ${s.sessions.length} session(s)`,
    '',
    '## Discovery',
    '',
    `County boundary: ${s.discovery.countyBoundary}. ${s.discovery.candidates} candidates, ${s.discovery.accepted} accepted.`,
    `Accepted by kind: ${Object.entries(s.discovery.byKind).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`,
    `Rejected: ${Object.entries(s.discovery.rejected).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`,
  ];
  for (const a of s.approaches) {
    out.push('', `## ${a.method} approach (${a.status})`, '');
    if (a.budget) out.push(`Budget used: ${fmt(a.budget.used?.records)} records, ${fmt(a.budget.used?.downloads)} downloads, ${fmt(a.budget.used?.bytes)} bytes (share ${fmt(a.budget.share?.records)} records, received ${fmt(a.budget.received?.records)} more).`, '');
    out.push('| Collector | Source | Status | Pages | Wells | Levels | Quality | Reports | Docs | Time | Reason |', '|---|---|---|---|---|---|---|---|---|---|---|');
    for (const c of a.collectors) {
      const r = c.records as Record<string, number>;
      const reason = c.reasonCode ? `${c.reasonCode}: ${c.reasonDetail ?? ''}`.replace(/\|/g, '/').slice(0, 300) : '';
      out.push(`| ${c.collectorId} | ${String(c.sourceName ?? c.sourceId).replace(/\|/g, '/')} | ${c.status} | ${fmt(c.pagesVisited)} | ${fmt(r.wells)} | ${fmt(r.waterLevels)} | ${fmt(r.waterQuality)} | ${fmt(r.drillerReports)} | ${fmt(r.documents)} | ${formatDuration(c.durationMs)} | ${reason} |`);
    }
  }
  const t = s.totals as Record<string, number>;
  out.push('', `Totals: ${fmt(t.pagesVisited)} pages · ${fmt(t.wells)} wells · ${fmt(t.waterLevels)} levels · ${fmt(t.waterQuality)} quality · ${fmt(t.drillerReports)} reports · ${fmt(t.documents)} documents`);
  out.push('', `Duplicate flags: run ${JSON.stringify(s.wellMatches.run)} · day ${JSON.stringify(s.wellMatches.day)}`, '');
  return out.join('\n');
}
