import type { Row, Store } from '../store/db.ts';
import { normalizeId } from '../sources/shared/parse.ts';

const CELL_DEG = 0.001;
const LOW_ACCURACY = new Set(['address_geocode', 'parcel_centroid']);

function distanceMeters(a: Row, b: Row): number {
  const toRad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * toRad;
  const dLon = (b.longitude - a.longitude) * toRad * Math.cos(a.latitude * toRad);
  return 6371000 * Math.hypot(dLat, dLon);
}

const ids = (w: Row): string[] => [w.source_record_id, ...(JSON.parse(w.alt_ids_json ?? '[]') as unknown[])].map((i) => normalizeId(String(i)));

/** Advisory cross-source match candidates (03 §6). Never changes a record. */
export function computeMatches(store: Store, runId: string): Record<string, number> {
  const wells = store.wellsForMatching(runId);
  const found = new Map<string, Row>();
  const add = (a: Row, b: Row, confidence: string, rule: string, distance?: number, depthDiff?: number) => {
    const [first, second] = a.source_id < b.source_id ? [a, b] : [b, a];
    const key = `${first.source_id}|${first.source_record_id}|${second.source_id}|${second.source_record_id}`;
    if (found.has(key)) return;
    found.set(key, {
      run_id: runId, a_source_id: first.source_id, a_record_id: first.source_record_id, b_source_id: second.source_id,
      b_record_id: second.source_record_id, confidence, rule, distance_m: distance, depth_diff_pct: depthDiff,
    });
  };

  const byId = new Map<string, Row[]>();
  for (const w of wells) for (const id of new Set(ids(w))) (byId.get(id) ?? byId.set(id, []).get(id)!).push(w);
  for (const group of byId.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (group[i].source_id !== group[j].source_id) add(group[i], group[j], 'exact_id', 'shared identifier');
      }
    }
  }

  const grid = new Map<string, Row[]>();
  const located = wells.filter((w) => w.latitude !== null && w.longitude !== null);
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
          if (a.source_id >= b.source_id) continue;
          const distance = distanceMeters(a, b);
          const lowAccuracy = LOW_ACCURACY.has(a.location_accuracy) || LOW_ACCURACY.has(b.location_accuracy);
          const hasDepths = a.well_depth_ft !== null && b.well_depth_ft !== null;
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
  store.insertMatches(rows);
  const counts: Record<string, number> = { exact_id: 0, likely: 0, possible: 0 };
  for (const r of rows) counts[r.confidence]++;
  return counts;
}
