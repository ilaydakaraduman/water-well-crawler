import type { Collector } from '../../core/context.ts';
import type { CountyRef } from '../../core/types.ts';
import { provFor } from '../shared/national.ts';
import { feet, num, parseRdb } from '../shared/parse.ts';

const ogcUrl = (c: CountyRef) =>
  `https://api.waterdata.usgs.gov/ogcapi/v0/collections/monitoring-locations/items?f=json&state_code=${c.stateFips}&county_code=${c.countyFips}&site_type_code=GW`;

/**
 * The current USGS API. Its robots.txt disallows every data path, so each run re-checks that live and ends
 * as skipped (ROBOTS_DISALLOWED) until the rule changes.
 */
export const usgsOgc: Collector = {
  id: 'us.usgs.ogc',
  approach: 'api',
  name: 'USGS Water Data (OGC API)',
  dataKinds: ['wells', 'water_levels'],
  plan: (c) => [{ key: 'us.usgs.ogc monitoring-locations', sourceId: 'us.usgs.ogc', payload: { url: ogcUrl(c), sourceName: 'USGS Water Data (OGC API)', publisher: 'USGS' } }],
  async run(item, ctx) {
    await ctx.http.checkRobots(item.payload.url);
    return { notes: ['robots.txt now allows the OGC API data paths; a collector for it is not implemented yet.'] };
  },
};

const COORD_ACCURACY: Record<string, string> = { G: 'gps', D: 'gps', S: 'surveyed', M: 'map', N: 'map', L: 'map' };
const LEVEL_PARAMS = '72019,62610,62611';

interface DvResponse {
  value?: { timeSeries?: {
    sourceInfo: { siteCode: { value: string }[] };
    variable: { variableCode: { value: string }[]; unit: { unitCode: string } };
    values: { value: { value: string; dateTime: string; qualifiers?: string[] }[] }[];
  }[] };
}

const wellProv = provFor({
  source_record_id: 'site_no', name: 'station_nm', latitude: 'dec_lat_va', longitude: 'dec_long_va', well_depth_ft: 'well_depth_va',
  hole_depth_ft: 'hole_depth_va', land_surface_elev_ft: 'alt_va', aquifer_code: 'nat_aqfr_cd', construction_date: 'construction_dt',
}, 'api_county_filter', 'countyCd query parameter');
const levelProv = provFor({ measured_at: 'dateTime', depth_to_water_ft: 'value (72019)', water_level_elev_ft: 'value (62610/62611)' },
  'api_county_filter', 'countyCd query parameter');

/** Legacy WaterServices: site inventory and daily values. Scheduled for decommissioning in early 2027. */
export const usgsWaterServices: Collector = {
  id: 'us.usgs.waterservices',
  approach: 'api',
  name: 'USGS WaterServices (site + daily values)',
  dataKinds: ['wells', 'water_levels'],
  plan: (c) => [
    { key: 'us.usgs.waterservices sites', sourceId: 'us.usgs.waterservices', payload: { step: 'sites', sourceName: 'USGS WaterServices', publisher: 'USGS',
      url: `https://waterservices.usgs.gov/nwis/site/?format=rdb&countyCd=${c.geoid}&siteType=GW&siteOutput=expanded&siteStatus=all` } },
    { key: 'us.usgs.waterservices dv', sourceId: 'us.usgs.waterservices', payload: { step: 'dv', sourceName: 'USGS WaterServices', publisher: 'USGS',
      url: `https://waterservices.usgs.gov/nwis/dv/?format=json&countyCd=${c.geoid}&siteType=GW&siteStatus=all&parameterCd=${LEVEL_PARAMS}&startDT=1900-01-01` } },
  ],
  async run(item, ctx) {
    if (item.payload.step === 'sites') {
      ctx.progress.phase('Listing wells');
      const { text, meta } = await ctx.http.getText(item.payload.url);
      parseRdb(text).forEach((r, i) => ctx.records.well({
        source_record_id: `USGS-${r.site_no}`, alt_ids_json: [r.site_no], name: r.station_nm,
        latitude: num(r.dec_lat_va), longitude: num(r.dec_long_va), horizontal_datum_orig: r.coord_datum_cd,
        location_accuracy: COORD_ACCURACY[r.coord_meth_cd] ?? 'unknown', location_accuracy_note: r.coord_acy_cd,
        land_surface_elev_ft: num(r.alt_va), elev_datum: r.alt_datum_cd, well_depth_ft: num(r.well_depth_va), hole_depth_ft: num(r.hole_depth_va),
        aquifer_code: r.nat_aqfr_cd || r.aqfr_cd, construction_date: r.construction_dt, site_type_orig: r.site_tp_cd,
      }, wellProv(meta, `row ${i + 1}`)));
      return;
    }
    ctx.progress.phase('Fetching daily water levels');
    const dv = await ctx.http.getJson<DvResponse>(item.payload.url, { timeoutMs: 300_000 });
    for (const series of dv.data.value?.timeSeries ?? []) {
      const site = series.sourceInfo.siteCode[0];
      const code = series.variable.variableCode[0]?.value;
      for (const v of series.values.flatMap((s) => s.value)) {
        const value = feet(v.value, series.variable.unit.unitCode);
        ctx.records.waterLevel({
          well_source_record_id: `USGS-${site.value}`, measured_at: v.dateTime,
          depth_to_water_ft: code === '72019' ? value : undefined, water_level_elev_ft: code !== '72019' ? value : undefined,
          parameter_code: code, method: 'daily value', qualifiers: v.qualifiers?.join(','), orig_value: v.value, orig_unit: series.variable.unit.unitCode,
        }, levelProv(dv.meta, `${site.value} ${code} ${v.dateTime}`));
      }
    }
    return { notes: ['Discrete USGS levels are not collected: /nwis/gwlevels is retired and the OGC API is disallowed by robots.txt.'] };
  },
};
