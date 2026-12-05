import type { CountyRef, SourceContext, SourceDefinition } from '../../core/types.ts';
import { feet, num, parseRdb } from '../shared/parse.ts';

const USGS_TERMS = {
  status: 'allowed' as const,
  url: 'https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits',
  reviewedOn: '2026-11-04',
  notes: 'USGS-authored data is public domain.',
};

/**
 * The current USGS API. Its robots.txt disallows every data path for all user agents, so this stays
 * registered only to re-check that live on each run. crawl() is intentionally absent until that changes.
 */
export const usgsOgc: SourceDefinition = {
  id: 'us.usgs.ogc',
  name: 'USGS Water Data (OGC API)',
  publisher: 'USGS',
  jurisdiction: 'national',
  homepageUrl: 'https://api.waterdata.usgs.gov/docs/ogcapi',
  dataTypes: ['inventory', 'construction', 'water_level'],
  access: 'api',
  hosts: ['api.waterdata.usgs.gov'],
  terms: USGS_TERMS,
  entryUrl: (c: CountyRef) =>
    `https://api.waterdata.usgs.gov/ogcapi/v0/collections/monitoring-locations/items?f=json&state_code=${c.stateFips}&county_code=${c.countyFips}&site_type_code=GW`,
};

const COORD_ACCURACY: Record<string, string> = { G: 'gps', D: 'gps', S: 'surveyed', M: 'map', N: 'map', L: 'map' };
const LEVEL_PARAMS = '72019,62610,62611';

interface DvResponse {
  value?: { timeSeries?: {
    sourceInfo: { siteCode: { value: string; agencyCode: string }[] };
    variable: { variableCode: { value: string }[]; unit: { unitCode: string } };
    values: { value: { value: string; dateTime: string; qualifiers?: string[] }[] }[];
  }[] };
}

/** Legacy WaterServices: site inventory and daily values. Being decommissioned in early 2027. */
export const usgsWaterServices: SourceDefinition = {
  id: 'us.usgs.waterservices',
  name: 'USGS WaterServices (legacy site + daily values)',
  publisher: 'USGS',
  jurisdiction: 'national',
  homepageUrl: 'https://waterservices.usgs.gov/',
  dataTypes: ['inventory', 'construction', 'water_level'],
  access: 'api',
  hosts: ['waterservices.usgs.gov'],
  terms: USGS_TERMS,
  entryUrl: (c) => `https://waterservices.usgs.gov/nwis/site/?format=rdb&countyCd=${c.geoid}&siteType=GW&siteOutput=expanded&siteStatus=all`,
  async crawl(ctx: SourceContext) {
    const { county } = ctx;
    ctx.progress.phase('Listing wells');
    const { text, meta } = await ctx.http.getText(usgsWaterServices.entryUrl!(county));
    for (const r of parseRdb(text)) {
      ctx.records.well({
        source_record_id: `USGS-${r.site_no}`,
        alt_ids_json: [r.site_no],
        name: r.station_nm,
        latitude: num(r.dec_lat_va),
        longitude: num(r.dec_long_va),
        horizontal_datum_orig: r.coord_datum_cd,
        location_accuracy: COORD_ACCURACY[r.coord_meth_cd] ?? 'unknown',
        location_accuracy_note: r.coord_acy_cd,
        county_geoid: county.geoid,
        land_surface_elev_ft: num(r.alt_va),
        elev_datum: r.alt_datum_cd,
        well_depth_ft: num(r.well_depth_va),
        hole_depth_ft: num(r.hole_depth_va),
        aquifer_code: r.nat_aqfr_cd || r.aqfr_cd,
        construction_date: r.construction_dt,
        site_type_orig: r.site_tp_cd,
      }, meta);
    }

    ctx.progress.phase('Fetching daily water levels');
    const dv = await ctx.http.getJson<DvResponse>(
      `https://waterservices.usgs.gov/nwis/dv/?format=json&countyCd=${county.geoid}&siteType=GW&siteStatus=all&parameterCd=${LEVEL_PARAMS}&startDT=1900-01-01`,
      { timeoutMs: 300_000 },
    );
    for (const series of dv.data.value?.timeSeries ?? []) {
      const site = series.sourceInfo.siteCode[0];
      const code = series.variable.variableCode[0]?.value;
      for (const v of series.values.flatMap((s) => s.value)) {
        const value = feet(v.value, series.variable.unit.unitCode);
        ctx.records.waterLevel({
          well_source_record_id: `USGS-${site.value}`,
          measured_at: v.dateTime,
          depth_to_water_ft: code === '72019' ? value : undefined,
          water_level_elev_ft: code !== '72019' ? value : undefined,
          parameter_code: code,
          method: 'daily value',
          qualifiers: v.qualifiers?.join(','),
          orig_value: v.value,
          orig_unit: series.variable.unit.unitCode,
        }, dv.meta);
      }
    }
    return {
      notes: [
        'Discrete USGS water levels are not collected: /nwis/gwlevels is retired and the OGC API paths are disallowed by robots.txt.',
        'This legacy service is scheduled for decommissioning in early 2027.',
      ],
    };
  },
};
