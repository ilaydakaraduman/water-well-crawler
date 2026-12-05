import { config } from '../config.ts';
import { PoliteHttp } from '../core/http.ts';
import type { DiscoverFn } from '../core/runner.ts';
import { StoppedError } from '../core/types.ts';
import { arcgisCatalog } from './arcgis.ts';
import { officialSites } from './registry.ts';
import type { DiscoveryState } from './shared.ts';
import { seeds, siteMaps } from './sites.ts';
import { countyBoundary } from './tigerweb.ts';

const accepted = (d: string) => !d.startsWith('skipped:');
const WEBSITE_KINDS = new Set(['agency_site', 'seed_page', 'document_archive']);

/** The discovery stage (09 §2). Each step that fails is logged and the next one still runs. */
export const discover: DiscoverFn = async (ctx) => {
  const http = new PoliteHttp(ctx.infra, { lane: 'discovery', collectorId: 'discovery', sourceId: 'discovery', maxRequests: config.discovery.maxRequests }, ctx.log);
  const s: DiscoveryState = { ctx, http, found: new Map(), stateDomains: new Map() };
  const save = () => {
    for (const src of s.found.values()) {
      ctx.store.saveDiscovered(ctx.runId, src);
      if (accepted(src.termsDecision)) ctx.hosts.accept(src.url, WEBSITE_KINDS.has(src.kind));
    }
  };
  const step = async (name: string, fn: () => Promise<void> | void) => {
    if (ctx.infra.signal.aborted) return;
    ctx.emit('discovery:step', { step: name, status: 'running' });
    try {
      await fn();
    } catch (err) {
      if (err instanceof StoppedError || ctx.infra.signal.aborted) {
        save();
        throw err instanceof StoppedError ? err : new StoppedError();
      }
      ctx.log.warn('discovery.step', `${name} failed: ${(err as Error).message}`);
    }
    save();
    ctx.emit('discovery:step', { step: name, status: 'done', found: s.found.size });
  };

  await step('county boundary', () => countyBoundary(s));
  await step('.gov registry', () => officialSites(s));
  await step('ArcGIS catalog', () => arcgisCatalog(s));
  await step('seed URLs', () => seeds(s));
  await step('site maps and terms', () => siteMaps(s));
  const all = [...s.found.values()];
  ctx.log.info('discovery.done', `Discovery: ${all.length} candidates, ${all.filter((f) => accepted(f.termsDecision)).length} accepted, ${http.counters.requests} requests`);
};
