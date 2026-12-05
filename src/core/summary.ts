import { config } from '../config.ts';
import type { Row } from '../store/db.ts';

export function buildSummary(run: Row, sources: Row[], wellMatches: Record<string, number>) {
  const sum = (key: string) => sources.reduce((n, s) => n + (s[key] ?? 0), 0);
  const count = (status: string) => sources.filter((s) => s.status === status).length;
  return {
    runId: run.id,
    county: { geoid: run.county_geoid, name: run.county_name, state: run.state_code },
    status: run.status,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    durationMs: run.duration_ms,
    options: JSON.parse(run.options_json ?? '{}'),
    totals: {
      sourcesTried: sources.length, completed: count('completed'), skipped: count('skipped'), failed: count('failed'),
      truncated: count('truncated'), requests: sum('requests'), pagesVisited: sum('pages_visited'), cacheHits: sum('cache_hits'),
      bytes: sum('bytes'), wells: sum('wells'), waterLevels: sum('water_levels'), waterQuality: sum('water_quality'),
      drillerReports: sum('driller_reports'), documents: sum('documents'),
    },
    sources: sources.map((s) => ({
      sourceId: s.source_id, name: s.source_name, status: s.status, reasonCode: s.reason_code ?? undefined,
      reasonDetail: s.reason_detail ?? undefined, manualUrl: s.manual_url ?? undefined, startedAt: s.started_at ?? undefined,
      durationMs: s.duration_ms ?? 0, requests: s.requests, pagesVisited: s.pages_visited, retries: s.retries, robotsBlocked: s.robots_blocked,
      records: { wells: s.wells, waterLevels: s.water_levels, waterQuality: s.water_quality, drillerReports: s.driller_reports, documents: s.documents },
      rejected: s.records_rejected, outOfArea: s.out_of_area, notes: JSON.parse(s.notes_json ?? '[]') as string[],
    })),
    wellMatches,
    appVersion: config.version,
  };
}

export type Summary = ReturnType<typeof buildSummary>;

const fmt = (n: number) => n.toLocaleString('en-US');
export const formatDuration = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} m ${s % 60} s` : `${s} s`;
};

export function renderSummaryMd(s: Summary): string {
  const rows = s.sources.map((x) => {
    const reason = x.reasonCode ? `${x.reasonCode}: ${x.reasonDetail ?? ''}${x.manualUrl ? ` [manual link](${x.manualUrl})` : ''}` : '';
    const r = x.records;
    return `| ${x.name} | ${x.status} | ${fmt(x.pagesVisited)} | ${fmt(r.wells)} | ${fmt(r.waterLevels)} | ${fmt(r.waterQuality)} | ${fmt(r.drillerReports)} | ${fmt(r.documents)} | ${formatDuration(x.durationMs)} | ${reason.replace(/\|/g, '/')} |`;
  });
  const t = s.totals;
  const records = t.wells + t.waterLevels + t.waterQuality + t.drillerReports;
  const notes = s.sources.flatMap((x) => x.notes.map((n) => `- **${x.name}:** ${n}`));
  return [
    `# Crawl: ${s.county.name}, ${s.county.state} (${s.status.replace(/_/g, ' ')})`,
    '',
    `Run ${s.runId} · ${s.startedAt} to ${s.finishedAt} · ${formatDuration(s.durationMs ?? 0)}`,
    '',
    '| Source | Status | Pages | Wells | Levels | Quality | Reports | Docs | Time | Reason |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
    `Totals: ${t.sourcesTried} sources tried · ${t.completed} completed · ${t.skipped} skipped · ${t.failed} failed · ${t.truncated} truncated · ${fmt(t.pagesVisited)} pages · ${fmt(records)} records`,
    '',
    `Cross-source well matches: ${s.wellMatches.exact_id} exact ID · ${s.wellMatches.likely} likely · ${s.wellMatches.possible} possible`,
    ...(notes.length ? ['', '## Notes', ...notes] : []),
    '',
  ].join('\n');
}
