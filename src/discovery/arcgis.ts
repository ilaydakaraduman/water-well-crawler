import { config } from '../config.ts';
import { isGovernmentHost, registeredDomain } from '../core/hosts.ts';
import { normalizeUrl } from '../core/url.ts';
import type { DiscoveredSource } from '../core/types.ts';
import { GOVERNMENT_NAME, prohibitionSnippet, sourceId, waterHits, type DiscoveryState } from './shared.ts';

const SHARING = 'https://www.arcgis.com/sharing/rest';
const SERVICE_TYPES = ['Feature Service', 'Map Service'];
const FILE_TYPES = ['CSV', 'Microsoft Excel', 'GeoJson', 'Shapefile', 'File Geodatabase'];
const TYPES = [...SERVICE_TYPES, 'Web Map', ...FILE_TYPES];
const ORG_IN_URL = /^https:\/\/services\d*\.arcgis\.com\/([A-Za-z0-9]+)\//i;
const SERVICE_URL = /\/rest\/services\/.+\/(FeatureServer|MapServer)(\/\d+)?\/?$/i;

interface Item {
  id: string;
  title: string;
  type: string;
  url?: string;
  owner?: string;
  orgId?: string;
  tags?: string[];
  snippet?: string;
  description?: string;
  accessInformation?: string;
  licenseInfo?: string;
  access?: string;
  extent?: number[][];
}

type Bbox = [number, number, number, number];

function overlap(extent: number[][] | undefined, county: Bbox): { ratio: number; size: number } {
  if (!extent || extent.length < 2) return { ratio: 0.5, size: 1 };
  const [[x1, y1], [x2, y2]] = extent;
  const ix = Math.max(0, Math.min(x2, county[2]) - Math.max(x1, county[0]));
  const iy = Math.max(0, Math.min(y2, county[3]) - Math.max(y1, county[1]));
  const countyArea = (county[2] - county[0]) * (county[3] - county[1]) || 1e-9;
  const itemArea = Math.max((x2 - x1) * (y2 - y1), 1e-9);
  return { ratio: (ix * iy) / countyArea, size: itemArea / countyArea };
}

const plain = (html: string | undefined) => (html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

/** The relevance score from 09 D2: water words, overlap with the county, government publisher. */
function score(item: Item, county: Bbox, gov: boolean, countyName?: RegExp): number {
  const kw = waterHits(item.title) * 3 + waterHits((item.tags ?? []).join(' ')) * 2 + waterHits(item.snippet);
  const { ratio, size } = overlap(item.extent, county);
  const local = (size <= 4 ? 10 : 0) + (countyName?.test([item.title, item.owner, item.snippet, item.url, ...(item.tags ?? [])].join(' ')) ? 15 : 0);
  return kw * 10 + ratio * 10 - (size > 400 ? 5 : 0) + (gov ? 5 : 0) + local;
}

/** D2: map services, feature services and data files from the ArcGIS Online catalog. */
export async function arcgisCatalog(s: DiscoveryState): Promise<void> {
  const { county, log } = s.ctx;
  const bbox: Bbox = county.bbox ?? [county.lon - 0.3, county.lat - 0.3, county.lon + 0.3, county.lat + 0.3];
  const terms = '(well OR wells OR groundwater OR "water level" OR aquifer OR borehole OR "well construction")';
  const titleTerms = '(title:well OR title:wells OR title:groundwater OR title:"ground water" OR title:"water level" OR title:aquifer OR title:borehole OR tags:wells OR tags:groundwater)';
  const shortName = county.name.replace(/\s+(County|Parish|Borough|Census Area|Municipality)$/i, '');
  const countyRe = new RegExp(String.raw`\b${shortName.replace(/[^A-Za-z ]/g, '').replace(/ /g, String.raw`\s*`)}\b`, 'i');
  const types = `(${TYPES.map((t) => `type:"${t}"`).join(' OR ')})`;
  // Narrow title searches first (the county's own layers rank low in a broad search), then the broad one from 09 D2.
  const queries = [
    { q: `${titleTerms} AND ${types} AND ("${shortName}")`, pages: config.discovery.searchPages },
    { q: `${titleTerms} AND ${types} AND ("${county.stateName}")`, pages: config.discovery.searchPages },
    { q: `${terms} AND ("${county.fullName}" OR "${county.stateName}") AND ${types}`, pages: Math.max(1, config.discovery.searchPages - 3) },
  ];
  const items = new Map<string, Item>();
  for (const { q: query, pages } of queries) {
    for (let page = 0; page < pages; page++) {
      const q = new URLSearchParams({ f: 'json', q: query, bbox: bbox.join(','), num: '100', start: String(page * 100 + 1), sortField: 'numviews', sortOrder: 'desc' });
      const { data } = await s.http.getJson<{ results?: Item[]; nextStart?: number }>(`${SHARING}/search?${q}`);
      for (const it of data.results ?? []) if (!items.has(it.id)) items.set(it.id, it);
      if (!data.nextStart || data.nextStart < 0) break;
    }
  }
  const relevant = [...items.values()].filter((it) => waterHits(it.title) + waterHits((it.tags ?? []).join(' ')) > 0 && (!it.access || it.access === 'public'));
  log.info('discovery.arcgis', `ArcGIS search: ${items.size} items, ${relevant.length} with water words in the title or tags`);

  const orgNames = new Map<string, Promise<string | null>>();
  const orgName = (orgId: string) => {
    let p = orgNames.get(orgId);
    if (!p) {
      p = s.http.getJson<{ name?: string }>(`${SHARING}/portals/${orgId}?f=json`).then((r) => r.data.name ?? null, () => null);
      orgNames.set(orgId, p);
    }
    return p;
  };
  const govBasis = async (url: string | undefined, item: Item): Promise<string | null> => {
    if (url) {
      const host = new URL(url).host;
      if (isGovernmentHost(host, county.stateCode)) return `service host ${host} is a government domain`;
      const org = url.match(ORG_IN_URL)?.[1] ?? item.orgId;
      if (org) {
        const name = await orgName(org);
        if (name && GOVERNMENT_NAME.test(name)) return `ArcGIS organization "${name}"`;
      }
    } else if (item.orgId) {
      const name = await orgName(item.orgId);
      if (name && GOVERNMENT_NAME.test(name)) return `ArcGIS organization "${name}"`;
    }
    if (item.accessInformation && GOVERNMENT_NAME.test(item.accessInformation)) return `credits "${plain(item.accessInformation).slice(0, 120)}"`;
    return null;
  };

  const services = new Map<string, DiscoveredSource>();
  const files: DiscoveredSource[] = [];
  const rejected: DiscoveredSource[] = [];
  const linked = new Set<string>();

  const consider = async (url: string | undefined, item: Item, discoveredBy: DiscoveredSource['discoveredBy'], via?: string) => {
    const isFile = FILE_TYPES.includes(item.type);
    // Layers of one service are one source; the collector reads every layer of the service.
    const target = isFile ? `${SHARING}/content/items/${item.id}/data` : url && normalizeUrl(url.replace(/\/+$/, '').replace(/\/(FeatureServer|MapServer)\/\d+$/i, '/$1'));
    if (!target || (!isFile && !SERVICE_URL.test(new URL(target).pathname))) return;
    if (!isFile && services.has(target)) return;
    const basis = await govBasis(isFile ? undefined : target, item);
    const prohibited = prohibitionSnippet(item.licenseInfo ?? '');
    const kind = isFile ? 'arcgis_file' : 'arcgis_service';
    const src: DiscoveredSource = {
      id: sourceId(kind, target), kind, url: target, host: new URL(target).host, title: item.title, publisher: plain(item.accessInformation).slice(0, 200) || item.owner,
      discoveredBy, approach: isFile ? 'download' : 'api', score: score(item, bbox, !!basis, countyRe),
      evidence: { itemId: item.id, itemType: item.type, owner: item.owner, query: 'water terms × county/state', governmentBasis: basis, viaWebMap: via, extent: item.extent },
      termsDecision: prohibited ? 'skipped:TERMS_PROHIBITED' : basis ? 'auto_gov' : 'skipped:NOT_GOVERNMENT',
      termsEvidence: prohibited ?? (item.licenseInfo ? plain(item.licenseInfo).slice(0, 300) : undefined),
    };
    if (!basis || prohibited) rejected.push(src);
    else if (isFile) files.push(src);
    else services.set(target, src);
    if (basis && !prohibited) {
      for (const [, href] of (item.description ?? '').matchAll(/https?:\/\/([a-z0-9.-]+\.gov)\b/gi)) linked.add(href.toLowerCase());
    }
  };

  // Search results lack orgId; item details carry it, so the top file items without a service URL get one lookup each.
  const ranked = relevant.sort((a, b) => score(b, bbox, false, countyRe) - score(a, bbox, false, countyRe));
  for (const item of ranked) {
    if (s.ctx.infra.signal.aborted) break;
    if (item.type === 'Web Map') {
      if (services.size >= config.discovery.maxServices * 2) continue;
      try {
        const { data } = await s.http.getJson<{ operationalLayers?: { url?: string; layers?: { url?: string }[] }[] }>(`${SHARING}/content/items/${item.id}/data?f=json`);
        const urls = (data.operationalLayers ?? []).flatMap((l) => [l.url, ...(l.layers ?? []).map((x) => x.url)]).filter((u): u is string => !!u && /^https:/.test(u));
        for (const u of urls) await consider(u, { ...item, type: 'Feature Service' }, 'arcgis_webmap', item.id);
      } catch (err) {
        log.debug('discovery.arcgis', `Web map ${item.id} unreadable: ${(err as Error).message}`);
      }
    } else if (FILE_TYPES.includes(item.type)) {
      if (files.length >= config.discovery.maxFiles) continue;
      if (!item.orgId) {
        try {
          item.orgId = (await s.http.getJson<{ orgId?: string }>(`${SHARING}/content/items/${item.id}?f=json`)).data.orgId;
        } catch {
          // Without an org the credits text decides.
        }
      }
      await consider(undefined, item, 'arcgis_catalog');
    } else {
      await consider(item.url, item, 'arcgis_catalog');
    }
  }

  const perTitle = new Map<string, number>();
  const keptServices = [...services.values()].sort((a, b) => b.score - a.score).filter((src) => {
    const key = (src.title ?? '').toLowerCase();
    perTitle.set(key, (perTitle.get(key) ?? 0) + 1);
    return perTitle.get(key)! <= 2; // copies of one popular layer under different service names
  }).slice(0, config.discovery.maxServices);
  for (const src of [...keptServices, ...files.slice(0, config.discovery.maxFiles), ...rejected.slice(0, 40)]) s.found.set(src.id, src);

  // 09 D3 step "ArcGIS item links": .gov hosts named in accepted items' descriptions, if the registry lists them for this state.
  let added = 0;
  const knownSites = new Set([...s.found.values()].filter((f) => f.kind === 'agency_site').map((f) => f.host.replace(/^www\./, '')));
  for (const linkedHost of linked) {
    const host = linkedHost.replace(/^www\./, '');
    const reg = s.stateDomains.get(registeredDomain(host));
    if (!reg || knownSites.has(host)) continue;
    if (reg.type === 'County' && !countyRe.test(`${reg.org} ${host}`)) continue; // another county's site
    knownSites.add(host);
    const url = `https://${linkedHost}/`;
    const id = sourceId('agency_site', url);
    s.found.set(id, {
      id, kind: 'agency_site', url, host: linkedHost, title: linkedHost, publisher: reg.org, discoveredBy: 'arcgis_item_link', approach: 'browser',
      evidence: { level: reg.type === 'County' ? 'county' : 'state', registry: reg }, termsDecision: 'auto_gov', score: 40,
    });
    added++;
  }
  log.info('discovery.arcgis', `ArcGIS: ${keptServices.length} government services, ${Math.min(files.length, config.discovery.maxFiles)} files, ${rejected.length} rejected, ${added} linked .gov sites`);
}
