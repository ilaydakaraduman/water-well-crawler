/**
 * Generic hydrology field vocabulary (02 §5). Discovered layers and files have no fixed schema, so fields are
 * recognized by name. These are general terms, not data about any place.
 */

export interface FieldInfo {
  name: string;
  alias?: string;
  type?: string;
}

export type RecordKind = 'wells' | 'water_levels' | 'water_quality';

export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

type Synonyms = { exact: string[]; pattern?: RegExp };

const WELL: Record<string, Synonyms> = {
  source_record_id: {
    exact: ['well_id', 'wellid', 'well_no', 'well_number', 'site_no', 'site_id', 'siteid', 'station_id', 'station', 'stationid',
      'permit', 'permit_no', 'permit_number', 'facility_id', 'facilityid', 'gw1', 'gw_1', 'record_id', 'well_tag', 'quad', 'my_siteid',
      'location_identifier', 'monitoringlocationidentifier', 'site_name_id'],
  },
  name: { exact: ['name', 'site_name', 'well_name', 'station_name', 'station_nm', 'sitename'] },
  latitude: { exact: ['lat', 'latitude', 'lat_dd', 'dec_lat', 'dec_lat_va', 'y_coord', 'latitude_dd', 'point_y'] },
  longitude: { exact: ['lon', 'long', 'longitude', 'lng', 'lon_dd', 'dec_long', 'dec_long_va', 'x_coord', 'longitude_dd', 'point_x'] },
  well_depth_ft: {
    exact: ['depth', 'well_depth', 'total_depth', 'td', 'depth_ft', 'welldepth', 'totaldepth', 'well_depth_ft', 'total_depth_ft', 'depth_ft_bgs',
      'well_depth_m', 'depth_m', 'total_depth_m'],
    pattern: /^(well_|total_)?depth(_ft|_feet|_m|_meters)?(_bgs)?$/,
  },
  hole_depth_ft: { exact: ['hole_depth', 'boring_depth', 'borehole_depth', 'hole_depth_ft'] },
  land_surface_elev_ft: { exact: ['elevation', 'land_surface_elevation', 'land_surface_elevation_ft', 'ground_elevation', 'alt_va', 'surface_elev', 'elev_ft'] },
  aquifer_name: { exact: ['aquifer', 'aquifer_name', 'aquifer_type', 'geologic_unit', 'formation'] },
  well_use_orig: { exact: ['well_use', 'use', 'welluse', 'primary_use', 'water_use', 'use_type', 'well_type_use'] },
  well_status: { exact: ['well_status', 'status', 'wellstatus'] },
  construction_date: { exact: ['date_drilled', 'drill_date', 'completion_date', 'date_completed', 'construction_date', 'date_constructed', 'datecons', 'well_completion_date'] },
  driller_name: { exact: ['driller', 'driller_name', 'contractor', 'well_contractor', 'drilling_company', 'contractor_name'] },
  driller_license: { exact: ['driller_license', 'contractor_license', 'license_no', 'driller_cert', 'certification_no'] },
  site_type_orig: { exact: ['well_type', 'site_type', 'type'] },
  casing_depth_ft: { exact: ['casing_depth', 'casing_depth_ft', 'casingdepth', 'casing_length'] },
  casing_diameter_in: { exact: ['diameter', 'casing_diameter', 'casing_dia', 'well_diameter', 'diameter_in', 'casing_size'] },
  screen_top_ft: { exact: ['screen_top', 'top_screen', 'top_scn', 'screen_from', 'top_of_screen'] },
  screen_bottom_ft: { exact: ['screen_bottom', 'bottom_screen', 'bot_scn', 'screen_to', 'bottom_of_screen'] },
  yield_gpm: { exact: ['yield', 'yield_gpm', 'gpm', 'well_yield', 'flow_gpm'] },
  static_level_ft: { exact: ['static_level', 'static_water_level', 'swl', 'static_wl'] },
};

const LEVEL: Record<string, Synonyms> = {
  well_source_record_id: WELL.source_record_id,
  measured_at: { exact: ['measurement_date', 'date_measured', 'meas_date', 'date', 'datetime', 'measured_at', 'lev_dt', 'obs_date', 'sample_date', 'date_time'] },
  depth_to_water_ft: { exact: ['dtw', 'depth_to_water', 'depth_to_water_ft', 'water_level', 'water_level_ft', 'wl', 'lev_va', 'dtw_ft', 'depth_to_water_bgs'] },
  water_level_elev_ft: { exact: ['wl_elev', 'water_level_elevation', 'water_elev', 'gw_elevation', 'groundwater_elevation', 'wl_elevation'] },
};

const QUALITY: Record<string, Synonyms> = {
  well_source_record_id: WELL.source_record_id,
  sampled_at: { exact: ['sample_date', 'sampled_at', 'collection_date', 'date_sampled', 'activity_start_date', 'date', 'sample_dt'] },
  characteristic: { exact: ['parameter', 'analyte', 'characteristic', 'constituent', 'parameter_name', 'chemical', 'contaminant', 'characteristicname'] },
  value_text: { exact: ['result', 'value', 'result_value', 'concentration', 'measurement', 'result_measure', 'resultmeasurevalue'] },
  unit: { exact: ['units', 'unit', 'result_unit', 'uom', 'measure_unit'] },
  detection_limit: { exact: ['detection_limit', 'mdl', 'reporting_limit', 'rl', 'pql'] },
  fraction: { exact: ['fraction', 'sample_fraction'] },
};

export const COUNTY_FIELDS = ['county', 'county_name', 'cnty', 'cnty_name', 'countyname', 'county_fips', 'fips', 'geoid', 'cnty_fips', 'county_cd', 'countyfips'];

/** Owner names, addresses, phone numbers and emails (03 §4). Matched against normalized field names. */
const PERSONAL = /(^|_)(owner|owners|owner_name|name_of_owner|applicant|applicant_name|address|addr|street|site_address|situs|mailing|mail_addr|phone|telephone|email|e_mail|parcel_owner|resident|contact_name|first_name|last_name|zip_code|zipcode)($|_)/;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/;
const PHONE = /(\(\d{3}\)\s*|\b\d{3}[-.\s])\d{3}[-.\s]\d{4}\b/;

export const isPersonalField = (name: string) => PERSONAL.test(norm(name));
export const looksPersonalValue = (v: unknown) => typeof v === 'string' && (EMAIL.test(v) || PHONE.test(v));

export const VOCAB = { wells: WELL, water_levels: LEVEL, water_quality: QUALITY };

function matches(field: FieldInfo, syn: Synonyms): boolean {
  const names = [norm(field.name), field.alias ? norm(field.alias) : ''].filter(Boolean);
  return names.some((n) => syn.exact.includes(n) || (syn.pattern?.test(n) ?? false));
}

/** Maps canonical fields of one kind to the source field that fills them. */
export function mapFields(kind: RecordKind, fields: FieldInfo[]): Record<string, FieldInfo> {
  const out: Record<string, FieldInfo> = {};
  const used = new Set<string>();
  for (const [canonical, syn] of Object.entries(VOCAB[kind])) {
    const f = fields.find((x) => !used.has(x.name) && !isPersonalField(x.name) && matches(x, syn));
    if (f) {
      out[canonical] = f;
      used.add(f.name);
    }
  }
  return out;
}

export const countyField = (fields: FieldInfo[]) =>
  fields.find((f) => COUNTY_FIELDS.includes(norm(f.name)) || (f.alias && COUNTY_FIELDS.includes(norm(f.alias))));

/** Metres when the field name or alias says so (`_m`, `(m)`, `meters`). */
export const isMetres = (f: FieldInfo) => /(_m|_meters?|_metres?)$/.test(norm(f.name)) || /\(m\)|\bmet(er|re)s?\b/i.test(f.alias ?? '');

const NUMERIC_TYPES = /double|single|integer|smallinteger|float|number|int/i;
const QUALITY_TITLE = /quality|chemi|pfas|parameter|analyt|sampl|contamin|nitrate|arsenic|uranium|chloride|lab/i;
const WELL_TITLE = /\bwells?\b|borehole|boring|water.?well|well.?(points|permits|records|construction|logs)/i;
const LEVEL_TITLE = /water.?level|groundwater.?level|hydrograph|depth.?to.?water/i;

export interface Classification {
  kind: RecordKind | 'not_relevant';
  scores: Record<RecordKind, number>;
  /** Numeric fields treated as analytes when a well layer is in wide format (one column per parameter). */
  wideAnalytes: FieldInfo[];
}

/** Decides what a layer or table holds from its title and fields (02 §5). */
export function classify(title: string, fields: FieldInfo[]): Classification {
  const well = mapFields('wells', fields);
  const level = mapFields('water_levels', fields);
  const quality = mapFields('water_quality', fields);
  const wellish = ['well_depth_ft', 'hole_depth_ft', 'casing_depth_ft', 'casing_diameter_in', 'driller_name', 'construction_date',
    'aquifer_name', 'well_use_orig', 'yield_gpm', 'screen_top_ft', 'static_level_ft'].filter((k) => well[k]).length;
  const scores: Record<RecordKind, number> = {
    wells: wellish * 2 + (WELL_TITLE.test(title) ? 3 : 0) + (well.source_record_id ? 1 : 0),
    water_levels: level.measured_at && (level.depth_to_water_ft || level.water_level_elev_ft) ? 4 + (LEVEL_TITLE.test(title) ? 3 : 0) : 0,
    water_quality: quality.characteristic && quality.value_text ? 5 + (QUALITY_TITLE.test(title) ? 2 : 0) : 0,
  };
  const known = new Set([...Object.values(well), ...Object.values(level), ...Object.values(quality)].map((f) => f.name));
  const wideAnalytes = QUALITY_TITLE.test(title) && (scores.wells >= 3 || WELL_TITLE.test(title) || well.source_record_id)
    ? fields.filter((f) => NUMERIC_TYPES.test(f.type ?? '') && !known.has(f.name) && !/^(objectid|fid|oid|shape|globalid|x|y|lat|lon|latitude|longitude|county|fips|id)/i.test(norm(f.name)))
    : [];
  if (wideAnalytes.length >= 5) scores.water_quality = Math.max(scores.water_quality, 6);
  else wideAnalytes.length = 0;
  const best = (Object.entries(scores) as [RecordKind, number][]).sort((a, b) => b[1] - a[1])[0];
  return { kind: best[1] >= 4 ? best[0] : 'not_relevant', scores, wideAnalytes };
}
