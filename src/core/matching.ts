import type { Row, Store } from '../store/db.ts';
import { normalizeId } from '../collectors/shared/parse.ts';

const CELL_DEG = 0.001;
const LOW_ACCURACY = new Set(['address_geocode', 'parcel_centroid']);

function distanceMeters(a: Row, b: Row): number {
  const toRad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * toRad;
  const dLon = (b.longitude - a.longitude) * toRad * Math.cos(a.latitude * toRad);
  return 6371000 * Math.hypot(dLat, dLon);
}

const ids = (w: Row): string[] => {
  let alt: unknown[] = [];
  try {
    alt = JSON.parse(w.alt_ids_json ?? '[]');
  } catch {
    // A malformed list only loses the alternative IDs.
  }
  return [w.source_record_id, ...(Array.isArray(alt) ? alt : [])].filter((i) => i && !isRowNumber(String(i))).map((i) => normalizeId(String(i)));
};

/** Fallback IDs made from a row or object number ("OBJECTID:110", "Wells.csv:row 5") identify nothing outside their source. */
export const isRowNumber = (id: string) => /^[A-Za-z_][\w ]*:\s*\d+$/.test(id) || /\brow \d+$/.test(id);

/** Records from the same source and the same approach are never compared with each other. */
const sameOrigin = (a: Row, b: Row) => a.source_id === b.source_id && a.acquisition_method === b.acquisition_method;

export type MatchScope = { scope: 'run'; runId: string } | { scope: 'day'; day: string; geoid: string };

/** Advisory duplicate flags across sources and approaches (03 §6). Never changes a record. */
export function computeMatches(store: Store, where: MatchScope): Record<string, number> {
  const wells = where.scope === 'run' ? store.wellsForMatching({ runId: where.runId }) : store.wellsForMatching({ day: where.day, geoid: where.geoid });
  const found = new Map<string, Row>();
  const add = (a: Row, b: Row, confidence: string, rule: string, distance?: number, depthDiff?: number) => {
    const [first, second] = a.id < b.id ? [a, b] : [b, a];
    const key = `${first.id}|${second.id}`;
    if (found.has(key)) return;
    found.set(key, {
      scope: where.scope, run_id: where.scope === 'run' ? where.runId : null, collection_day: where.scope === 'day' ? where.day : null,
      county_geoid: where.scope === 'day' ? where.geoid : null, a_id: first.id, b_id: second.id,
      a_source_id: first.source_id, a_record_id: first.source_record_id, a_method: first.acquisition_method,
      b_source_id: second.source_id, b_record_id: second.source_record_id, b_method: second.acquisition_method,
      confidence, rule, distance_m: distance, depth_diff_pct: depthDiff,
    });
  };

  const byId = new Map<string, Row[]>();
  for (const w of wells) for (const id of new Set(ids(w))) (byId.get(id) ?? byId.set(id, []).get(id)!).push(w);
  for (const group of byId.values()) {
    if (group.length > 50) continue; // a placeholder ID shared by many rows is not evidence
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (!sameOrigin(group[i], group[j])) add(group[i], group[j], 'exact_id', 'shared identifier');
      }
    }
  }

  const grid = new Map<string, Row[]>();
  const located = wells.filter((w) => typeof w.latitude === 'number' && typeof w.longitude === 'number');
  for (const w of located) {
    const key = `${Math.floor(w.latitude / CELL_DEG)},${Math.floor(w.longitude / CELL_DEG)}`;
    (grid.get(key) ?? grid.set(key, []).get(key)!).push(w);
  }
  for (const a of located) {
    const cx = Math.floor(a.latitude / CELL_DEG);
    const cy = Math.floor(a.longitude / CELL_DEG);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const b of grid.get(`${cx + dx},${cy + dy}`) ?? []) {
          if (a.id >= b.id || sameOrigin(a, b)) continue;
          const distance = distanceMeters(a, b);
          const lowAccuracy = LOW_ACCURACY.has(a.location_accuracy) || LOW_ACCURACY.has(b.location_accuracy);
          const hasDepths = typeof a.well_depth_ft === 'number' && typeof b.well_depth_ft === 'number';
          const depthDiff = hasDepths ? (Math.abs(a.well_depth_ft - b.well_depth_ft) / Math.max(a.well_depth_ft, b.well_depth_ft, 1)) * 100 : undefined;
          const depthsAgree = !hasDepths || depthDiff! <= 10;
          if (lowAccuracy) {
            if (distance <= 30) add(a, b, 'possible', 'within 30 m (low location accuracy)', distance, depthDiff);
          } else if (distance <= 30 && depthsAgree) {
            add(a, b, 'likely', 'within 30 m, depth agrees', distance, depthDiff);
          } else if (distance <= 100) {
            add(a, b, 'possible', 'within 100 m', distance, depthDiff);
          }
        }
      }
    }
  }

  const rows = [...found.values()];
  store.replaceMatches(where.scope, where.scope === 'run' ? { runId: where.runId } : { day: where.day, geoid: where.geoid }, rows);
  const counts: Record<string, number> = { exact_id: 0, likely: 0, possible: 0 };
  for (const r of rows) counts[r.confidence]++;
  return counts;
}
