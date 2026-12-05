import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { bboxOf } from '../geo/pip.ts';
import type { Geometry } from '../core/types.ts';
import type { DiscoveryState } from './shared.ts';

const SERVICE = 'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer';

/** D1: the county polygon, cached across runs. Failure is a warning; county assignment then falls back to fields. */
export async function countyBoundary(s: DiscoveryState): Promise<void> {
  const { county, log } = s.ctx;
  const file = path.join(config.dataDir, 'cache', 'geo', `${county.geoid}.geojson`);
  if (fs.existsSync(file)) {
    try {
      county.boundary = JSON.parse(fs.readFileSync(file, 'utf8')) as Geometry;
      county.bbox = bboxOf(county.boundary);
      log.info('discovery.boundary', `County boundary loaded from cache (${file})`);
      return;
    } catch {
      log.warn('discovery.boundary', 'Cached county boundary is unreadable; fetching it again');
    }
  }
  try {
    const info = await s.http.getJson<{ layers?: { id: number; name: string }[] }>(`${SERVICE}?f=json`);
    const layer = info.data.layers?.find((l) => l.name === 'Counties');
    if (!layer) throw new Error('no layer named "Counties" in the TIGERweb service');
    const q = new URLSearchParams({ where: `GEOID='${county.geoid}'`, outFields: 'GEOID,NAME', outSR: '4326', maxAllowableOffset: '0.001', returnGeometry: 'true', f: 'geojson' });
    const res = await s.http.getJson<{ features?: { geometry: Geometry }[] }>(`${SERVICE}/${layer.id}/query?${q}`);
    const geometry = res.data.features?.[0]?.geometry;
    if (!geometry || (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon')) throw new Error(`no polygon returned for GEOID ${county.geoid}`);
    county.boundary = geometry;
    county.bbox = bboxOf(geometry);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(geometry));
    log.info('discovery.boundary', `County boundary: ${geometry.type}, bbox ${county.bbox.map((n) => n.toFixed(3)).join(', ')}`);
  } catch (err) {
    log.warn('discovery.boundary', `County boundary unavailable (${(err as Error).message}); county assignment falls back to fields and server-side filters`);
  }
}
