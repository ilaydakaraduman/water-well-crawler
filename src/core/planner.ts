import type { Row, Store } from '../store/db.ts';
import type { Collector } from './context.ts';
import type { Approach, CountyRef } from './types.ts';

/** Which collector handles each kind of discovered source (02 §2). */
export const COLLECTOR_FOR_KIND: Record<string, { approach: Approach; collectorId: string }> = {
  arcgis_service: { approach: 'api', collectorId: 'arcgis.layers' },
  arcgis_file: { approach: 'download', collectorId: 'arcgis.files' },
  site_file: { approach: 'download', collectorId: 'web.files' },
  seed_file: { approach: 'download', collectorId: 'web.files' },
  agency_site: { approach: 'browser', collectorId: 'web.browser' },
  seed_page: { approach: 'browser', collectorId: 'web.browser' },
  document_archive: { approach: 'browser', collectorId: 'web.archive' },
};

export const ACCEPTED = (decision: string | null | undefined) => !!decision && !decision.startsWith('skipped:');

export function planNational(store: Store, runId: string, county: CountyRef, collectors: Collector[], approaches: Approach[]): number {
  let n = 0;
  for (const c of collectors) {
    if (!c.plan || !approaches.includes(c.approach)) continue;
    for (const item of c.plan(county)) {
      if (store.addWorkItem(runId, { approach: c.approach, collector_id: c.id, key: item.key, payload: item.payload, source_id: item.sourceId })) n++;
    }
  }
  return n;
}

/** One work item per accepted discovered source whose approach is selected for the run. */
export function planDiscovered(store: Store, runId: string, discovered: Row[], approaches: Approach[]): number {
  let n = 0;
  for (const d of discovered) {
    const target = COLLECTOR_FOR_KIND[d.kind];
    if (!target || !ACCEPTED(d.terms_decision) || !approaches.includes(target.approach)) continue;
    const id = store.addWorkItem(runId, {
      approach: target.approach, collector_id: target.collectorId, key: `${target.collectorId} ${d.url}`, source_id: d.id,
      discovered_source_id: d.id, payload: { url: d.url, sourceName: d.title ?? d.host, publisher: d.publisher ?? undefined },
    });
    if (id) n++;
  }
  return n;
}
