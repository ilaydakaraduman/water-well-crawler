import { parse } from 'csv-parse/sync';
import { config } from '../config.ts';
import { registeredDomain } from '../core/hosts.ts';
import type { DiscoveredSource } from '../core/types.ts';
import { sourceId, type DiscoveryState } from './shared.ts';

const REGISTRY = 'https://raw.githubusercontent.com/cisagov/dotgov-data/main/current-full.csv';
const STATE_GOOD = /environment|water|natural resources|geolog|\bdeq\b|\bdenr\b|\bdnr\b|\bdep\b|conservation|quality/i;
const STATE_BAD = /medicaid|museum|arts?\b|cultur|lottery|tourism|election|vote|court|judicial|legislat|senate|house|governor|treasur|revenue|tax|lottery|library|history|veteran|corrections|prison|police|patrol|transport|dmv|motor|employ|jobs|commerce|insurance|banking|elect/i;
const COUNTY_BAD = /elect|vote|sheriff|court|clerk|jail|tax|library|school|register|attorney/i;

interface RegistryRow {
  domain: string;
  type: string;
  org: string;
  suborg: string;
  city: string;
  state: string;
}

const site = (s: DiscoveryState, domain: string, title: string, score: number, evidence: Record<string, unknown>): DiscoveredSource => {
  const url = `https://${domain}/`;
  return {
    id: sourceId('agency_site', url), kind: 'agency_site', url, host: domain, title, publisher: title, discoveredBy: 'dotgov_registry',
    evidence, approach: 'browser', termsDecision: 'auto_gov', score,
  };
};

/** D3: county and state government websites from the CISA .gov registry. The security contact column is never kept. */
export async function officialSites(s: DiscoveryState): Promise<void> {
  const { county, log } = s.ctx;
  const { text } = await s.http.getText(REGISTRY, { timeoutMs: 120_000 });
  const raw = parse(text, { columns: false, skip_empty_lines: true, relax_column_count: true, bom: true }) as string[][];
  const header = raw[0].map((h) => h.toLowerCase());
  const col = (name: string) => header.findIndex((h) => h.startsWith(name));
  const idx = { domain: col('domain name'), type: col('domain type'), org: col('organization'), suborg: col('suborganization'), city: col('city'), state: col('state') };
  const rows: RegistryRow[] = raw.slice(1).map((r) => ({
    domain: (r[idx.domain] ?? '').toLowerCase(), type: r[idx.type] ?? '', org: r[idx.org] ?? '', suborg: r[idx.suborg] ?? '', city: r[idx.city] ?? '', state: r[idx.state] ?? '',
  }));
  const inState = rows.filter((r) => r.state === county.stateCode);
  for (const r of inState) s.stateDomains.set(registeredDomain(r.domain), { org: r.org, type: r.type });

  const name = county.name.toLowerCase().replace(/\s+(county|parish|borough)$/, '');
  const compact = name.replace(/[^a-z]/g, '');
  const countySites = inState
    .filter((r) => r.type === 'County' && (`${r.org} ${r.suborg}`.toLowerCase().includes(name) || r.domain.replace(/[^a-z]/g, '').includes(compact)))
    .map((r) => ({ r, score: 10 - (COUNTY_BAD.test(`${r.org} ${r.suborg} ${r.domain}`) ? 8 : 0) + (r.domain.includes('count') ? 1 : 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  const stateSites = inState
    .filter((r) => r.type === 'State or territory')
    .map((r) => {
      const t = `${r.org} ${r.suborg} ${r.domain}`;
      return { r, score: (STATE_GOOD.test(t) ? 5 : 0) + (/health/i.test(t) ? 1 : 0) - (STATE_BAD.test(t) ? 6 : 0) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, config.discovery.maxStateSites);

  for (const { r, score } of countySites) {
    const src = site(s, r.domain, r.org || r.domain, 100 + score, { level: 'county', registry: { domain: r.domain, type: r.type, organization: r.org, suborganization: r.suborg, city: r.city, state: r.state } });
    s.found.set(src.id, src);
  }
  const portal = `${county.stateCode.toLowerCase()}.gov`;
  const portalRow = inState.find((r) => r.domain === portal);
  if (portalRow) {
    const src = site(s, portal, portalRow.org || portal, 60, { level: 'state_portal', registry: { domain: portal, type: portalRow.type, organization: portalRow.org } });
    s.found.set(src.id, src);
  }
  for (const { r, score } of stateSites) {
    if (r.domain === portal) continue;
    const src = site(s, r.domain, [r.org, r.suborg].filter(Boolean).join(' — ') || r.domain, 50 + score, { level: 'state', registry: { domain: r.domain, type: r.type, organization: r.org, suborganization: r.suborg } });
    s.found.set(src.id, src);
  }
  log.info('discovery.registry', `.gov registry: ${countySites.length} county site(s) (${countySites.map((x) => x.r.domain).join(', ') || 'none'}), state portal ${portalRow ? portal : 'not listed'}, ${stateSites.length} state agency site(s) (${stateSites.map((x) => x.r.domain).join(', ')})`);
}
