import { createHash } from 'node:crypto';
import type { PoliteHttp } from '../core/http.ts';
import type { DiscoveryContext } from '../core/runner.ts';
import type { DiscoveredSource } from '../core/types.ts';

export interface DiscoveryState {
  ctx: DiscoveryContext;
  http: PoliteHttp;
  /** Every source found so far, keyed by id. Saved once at the end of each step. */
  found: Map<string, DiscoveredSource>;
  /** Registry rows of the run's state: registered domain → organization. */
  stateDomains: Map<string, { org: string; type: string }>;
}

export const sourceId = (kind: string, url: string) => {
  const u = new URL(url);
  return `${kind}:${u.host.toLowerCase()}:${createHash('sha256').update(url).digest('hex').slice(0, 8)}`;
};

export const WATER_TERMS = ['well', 'wells', 'groundwater', 'ground water', 'water level', 'aquifer', 'borehole', 'well construction', 'piezometer', 'monitoring well'];
const WATER_RE = /\b(wells?|groundwater|ground[- ]water|water[- ]levels?|aquifers?|boreholes?|piezometers?)\b/gi;

export const waterHits = (text: string | undefined | null) => (text ?? '').match(WATER_RE)?.length ?? 0;

/** Government publisher by name (05 §3.2). */
export const GOVERNMENT_NAME = /\b(county|state of|department|dept\.?|division|commission|authority|city of|town of|village of|geological survey|environmental|natural resources|health|government|municipal|water resources|public utilities|board of)\b/i;

/** Wording that forbids automated access (05 §3.2 rule 3). Returns the snippet or null. */
export function prohibitionSnippet(text: string): string | null {
  const plain = text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const re = /(automated|robots?|spiders?|scrap\w*|crawl\w*)[^.]{0,120}?(prohibit\w*|not permitted|may not|must not|forbidden)|(prohibit\w*|not permitted|may not|must not|forbidden)[^.]{0,120}?(automated|robots?|spiders?|scrap\w*|crawl\w*)/i;
  const m = plain.match(re);
  if (!m) return null;
  const at = m.index ?? 0;
  return plain.slice(Math.max(0, at - 60), at + m[0].length + 60).trim();
}

export const FILE_EXT = /\.(csv|xlsx?|zip|geojson|json|pdf|tiff?|jpe?g|png|txt|dbf|kmz|kml)(\?|$)/i;
