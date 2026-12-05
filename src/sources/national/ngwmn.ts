import { HttpError, type CountyRef, type SourceDefinition } from '../../core/types.ts';
import { num } from '../shared/parse.ts';

const BASE = 'https://www.usgs.gov/apps/ngwmn';
// A centroid box large enough for big western counties. Results are filtered to the county afterwards.
const BBOX_HALF_WIDTH_DEG = 2;

interface WfsResponse {
  features: { properties: Record<string, any> }[];
}

const wfsUrl = (c: CountyRef) => {
  const d = BBOX_HALF_WIDTH_DEG;
  const bbox = [c.lon - d, c.lat - d, c.lon + d, c.lat + d].map((n) => n.toFixed(4)).join(',');
  return `${BASE}/geoserver/wfs?service=WFS&version=1.0.0&request=GetFeature&typeName=ngwmn:VW_GWDP_GEOSERVER&outputFormat=application/json&bbox=${bbox}`;
};

const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1];

export const ngwmn: SourceDefinition = {
  id: 'us.usgs.ngwmn',
  name: 'National Ground-Water Monitoring Network',
  publisher: 'USGS / ACWI',
  jurisdiction: 'national',
  homepageUrl: `${BASE}/`,
  dataTypes: ['inventory', 'water_level'],
  access: 'api',
  hosts: ['www.usgs.gov'],
  terms: { status: 'allowed', url: 'https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits', reviewedOn: '2026-11-04',
    notes: 'Public domain. The level endpoint is the portal cache, not in the published web services guide.' },
  entryUrl: wfsUrl,
  async crawl(ctx) {
    const { county } = ctx;
    ctx.progress.phase('Listing wells');
    const { data, meta } = await ctx.http.getJson<WfsResponse>(wfsUrl(county), { timeoutMs: 300_000 });
    const sites = data.features
      .map((f) => f.properties)
      .filter((p) => p.STATE_CD === county.stateFips && p.COUNTY_CD === county.countyFips);

    for (const p of sites) {
      ctx.records.well({
        source_record_id: p.MY_SITEID,
        alt_ids_json: [p.SITE_NO, p.MY_SITEID],
        name: p.SITE_NAME,
        latitude: num(p.DEC_LAT_VA),
        longitude: num(p.DEC_LONG_VA),
        horizontal_datum_orig: p.HORZ_DATUM,
        location_accuracy: /gps/i.test(p.HORZ_METHOD ?? '') ? 'gps' : 'unknown',
        location_accuracy_note: [p.HORZ_METHOD, p.HORZ_ACY].filter(Boolean).join(' '),
        county_geoid: county.geoid,
        land_surface_elev_ft: num(p.ALT_VA),
        elev_datum: p.ALT_DATUM_CD,
        well_depth_ft: num(p.WELL_DEPTH),
        aquifer_name: p.LOCAL_AQUIFER_NAME ?? p.NAT_AQFR_DESC,
        aquifer_code: p.NAT_AQUIFER_CD,
        well_use_orig: p.WL_WELL_PURPOSE_DESC ?? p.QW_WELL_PURPOSE_DESC,
        site_type_orig: p.SITE_TYPE,
        extra_json: { agency: p.AGENCY_NM, link: p.LINK },
      }, meta);
    }

    const withLevels = sites.filter((p) => Number(p.WL_DATA_FLAG) === 1 || Number(p.WL_SN_FLAG) === 1);
    ctx.progress.phase('Fetching water levels');
    ctx.progress.total(withLevels.length);
    let missing = 0;
    for (const p of withLevels) {
      const url = `${BASE}/ngwmn_cache/direct/flatXML/waterlevel/${encodeURIComponent(p.AGENCY_CD)}/${encodeURIComponent(p.SITE_NO)}`;
      try {
        const { text, meta: levelMeta } = await ctx.http.getText(url, { timeoutMs: 300_000 });
        for (const [, sample] of text.matchAll(/<sample>([\s\S]*?)<\/sample>/g)) {
          const value = tag(sample, 'original-value');
          ctx.records.waterLevel({
            well_source_record_id: p.MY_SITEID,
            measured_at: tag(sample, 'time'),
            depth_to_water_ft: num(tag(sample, 'from-landsurface-value')),
            water_level_elev_ft: num(tag(sample, 'from-datum-value')),
            elev_datum: p.ALT_DATUM_CD,
            parameter_code: tag(sample, 'pcode'),
            method: tag(sample, 'method-code'),
            orig_value: value,
            orig_unit: tag(sample, 'unit'),
          }, levelMeta);
        }
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        missing++;
        ctx.log.warn('source.partial', `No water levels for ${p.MY_SITEID}: ${err.message}`);
      }
      ctx.progress.tick();
    }
    return { notes: missing ? [`Water levels unavailable for ${missing} of ${withLevels.length} sites.`] : [] };
  },
};
