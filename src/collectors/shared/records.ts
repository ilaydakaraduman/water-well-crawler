import type { CollectorContext } from '../../core/context.ts';
import type { CountyAssignment, FetchMeta } from '../../core/types.ts';
import { isoDate, num } from './parse.ts';
import { classify, isMetres, mapFields, norm, type Classification, type FieldInfo, type RecordKind } from './vocab.ts';

const DATE_FIELDS = new Set(['construction_date', 'measured_at', 'sampled_at']);
const NUMBER_FIELDS = new Set(['latitude', 'longitude', 'well_depth_ft', 'hole_depth_ft', 'land_surface_elev_ft', 'depth_to_water_ft', 'water_level_elev_ft',
  'detection_limit', 'casing_depth_ft', 'casing_diameter_in', 'screen_top_ft', 'screen_bottom_ft', 'yield_gpm', 'static_level_ft']);
const FEET_FIELDS = new Set(['well_depth_ft', 'hole_depth_ft', 'land_surface_elev_ft', 'depth_to_water_ft', 'water_level_elev_ft', 'casing_depth_ft', 'screen_top_ft', 'screen_bottom_ft', 'static_level_ft']);
const WELL_COLUMNS = new Set(['source_record_id', 'name', 'latitude', 'longitude', 'land_surface_elev_ft', 'well_depth_ft', 'hole_depth_ft', 'aquifer_name',
  'well_use_orig', 'well_status', 'construction_date', 'driller_name', 'driller_license', 'site_type_orig']);

/** How the fields of one layer, table or file become records (02 §5). */
export interface Schema {
  title: string;
  fields: FieldInfo[];
  classification: Classification;
  maps: Record<RecordKind, Record<string, FieldInfo>>;
  idField?: string;
}

export function buildSchema(title: string, fields: FieldInfo[], idField?: string): Schema {
  return {
    title, fields, idField, classification: classify(title, fields),
    maps: { wells: mapFields('wells', fields), water_levels: mapFields('water_levels', fields), water_quality: mapFields('water_quality', fields) },
  };
}

/** Excel stores dates as day serials; ArcGIS as epoch milliseconds. */
function dateValue(v: unknown, field: FieldInfo): string | undefined {
  if (typeof v === 'number' && v > 0 && v < 80_000 && !/esriFieldTypeDate/.test(field.type ?? '')) {
    return new Date(Date.UTC(1899, 11, 30) + v * 86_400_000).toISOString().slice(0, 10);
  }
  return isoDate(v);
}

function value(canonical: string, field: FieldInfo, attrs: Record<string, unknown>): unknown {
  const raw = attrs[field.name];
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (DATE_FIELDS.has(canonical)) return dateValue(raw, field);
  if (NUMBER_FIELDS.has(canonical)) {
    const n = num(raw);
    if (n === undefined) return undefined;
    return FEET_FIELDS.has(canonical) && isMetres(field) ? n * 3.28084 : n;
  }
  return typeof raw === 'string' ? raw.trim() : String(raw);
}

function pick(map: Record<string, FieldInfo>, attrs: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  const sources: Record<string, string> = {};
  for (const [canonical, f] of Object.entries(map)) {
    const v = value(canonical, f, attrs);
    if (v === undefined) continue;
    out[canonical] = v;
    sources[canonical] = f.name;
  }
  return { out, sources };
}

export interface RowContext {
  meta: FetchMeta;
  rawLocator: string;
  county: { method: CountyAssignment; detail: string };
  /** Coordinates from feature geometry, when the source has them. */
  point?: { lat: number; lon: number };
  /** Fallback record id when no id field maps (e.g. "OBJECTID:12" or "row 5"). */
  fallbackId: string;
}

/** Emits the records one source row holds, by the schema's classification. Returns the count emitted. */
export function emitRow(ctx: CollectorContext, schema: Schema, attrs: Record<string, unknown>, rc: RowContext): number {
  const { kind, wideAnalytes } = schema.classification;
  if (kind === 'not_relevant') return 0;
  const used = new Set<string>();
  const base = (fieldSources: Record<string, string>) => ({ meta: rc.meta, rawLocator: rc.rawLocator, county: rc.county, fieldSources });
  let n = 0;

  const well = pick(schema.maps.wells, attrs);
  const wellId = String(well.out.source_record_id ?? rc.fallbackId);
  if (kind === 'wells' || wideAnalytes.length) {
    const row: Record<string, unknown> = {};
    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(well.out)) (WELL_COLUMNS.has(k) ? row : extra)[k] = v;
    for (const f of Object.values(schema.maps.wells)) used.add(f.name);
    if (rc.point && (row.latitude === undefined || row.longitude === undefined)) {
      row.latitude = rc.point.lat;
      row.longitude = rc.point.lon;
      well.sources.latitude = 'geometry.y';
      well.sources.longitude = 'geometry.x';
    }
    if (extra.casing_depth_ft !== undefined || extra.casing_diameter_in !== undefined) {
      row.casing_json = [{ depth_ft: extra.casing_depth_ft, diameter_in: extra.casing_diameter_in }];
      delete extra.casing_depth_ft;
      delete extra.casing_diameter_in;
    }
    if (extra.screen_top_ft !== undefined || extra.screen_bottom_ft !== undefined) {
      row.screens_json = [{ top_ft: extra.screen_top_ft, bottom_ft: extra.screen_bottom_ft }];
      delete extra.screen_top_ft;
      delete extra.screen_bottom_ft;
    }
    row.source_record_id = wellId;
    row.location_accuracy = rc.point ? 'source_geometry' : row.latitude !== undefined ? 'source_fields' : undefined;
    for (const [k, v] of Object.entries(attrs)) {
      if (!used.has(k) && !wideAnalytes.some((f) => f.name === k) && v !== null && v !== '' && !/^(shape|objectid|fid|globalid)/i.test(norm(k))) extra[k] = v;
    }
    row.extra_json = extra;
    ctx.records.well(row, base(well.sources));
    n++;
  }

  if (kind === 'water_levels') {
    const level = pick(schema.maps.water_levels, attrs);
    const extra = Object.fromEntries(Object.entries(attrs).filter(([k, v]) => !Object.values(schema.maps.water_levels).some((f) => f.name === k) && v !== null && v !== ''));
    ctx.records.waterLevel({ ...level.out, well_source_record_id: level.out.well_source_record_id ?? wellId, extra_json: extra }, base(level.sources));
    n++;
  }
  if (kind === 'water_quality' && !wideAnalytes.length) {
    const q = pick(schema.maps.water_quality, attrs);
    const text = q.out.value_text as string | undefined;
    ctx.records.waterQuality({ ...q.out, value: num(text), well_source_record_id: q.out.well_source_record_id ?? wellId }, base(q.sources));
    n++;
  }
  if (wideAnalytes.length) {
    // Wide format: one column per analyte on a well row → one quality record per filled column.
    const dateField = schema.maps.water_quality.sampled_at;
    const sampled = dateField ? pick({ sampled_at: dateField }, attrs).out.sampled_at : undefined;
    for (const f of wideAnalytes) {
      const v = attrs[f.name];
      if (v === null || v === undefined || v === '') continue;
      ctx.records.waterQuality({
        well_source_record_id: wellId, characteristic: f.alias || f.name, value: num(v), value_text: String(v), sampled_at: sampled,
      }, { ...base({ characteristic: `column name ${f.name}`, value: f.name }), rawLocator: `${rc.rawLocator} ${f.name}` });
      n++;
    }
  }
  return n;
}

/** Whether a county field value names this county (name, "Name County", 3-digit or 5-digit FIPS). */
export function countyMatches(v: unknown, county: { name: string; countyFips: string; geoid: string }): boolean {
  if (v === null || v === undefined) return false;
  const s = String(v).trim().toLowerCase().replace(/\s+(county|parish|borough)$/, '');
  const name = county.name.toLowerCase().replace(/\s+(county|parish|borough)$/, '');
  return s === name || s === county.countyFips || s === String(Number(county.countyFips)) || s === county.geoid;
}
