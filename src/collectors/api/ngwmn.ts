import type { Collector } from '../../core/context.ts';
import { HttpError, type CountyRef } from '../../core/types.ts';
import { provFor } from '../shared/national.ts';
import { num } from '../shared/parse.ts';

const BASE = 'https://www.usgs.gov/apps/ngwmn';
const FALLBACK_HALF_WIDTH_DEG = 2;

const wfsUrl = (c: CountyRef) => {
  const d = FALLBACK_HALF_WIDTH_DEG;
  const box = c.bbox ?? [c.lon - d, c.lat - d, c.lon + d, c.lat + d];
  return `${BASE}/geoserver/wfs?service=WFS&version=1.0.0&request=GetFeature&typeName=ngwmn:VW_GWDP_GEOSERVER&outputFormat=application/json&bbox=${box.map((n) => n.toFixed(4)).join(',')}`;
};
const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1];

const wellProv = provFor({ source_record_id: 'MY_SITEID', name: 'SITE_NAME', latitude: 'DEC_LAT_VA', longitude: 'DEC_LONG_VA',
  well_depth_ft: 'WELL_DEPTH', aquifer_name: 'LOCAL_AQUIFER_NAME', well_use_orig: 'WL_WELL_PURPOSE_DESC' }, 'record_county_field', 'STATE_CD and COUNTY_CD');
const levelProv = provFor({ measured_at: 'time', depth_to_water_ft: 'from-landsurface-value', water_level_elev_ft: 'from-datum-value' },
  'record_county_field', 'site STATE_CD and COUNTY_CD');

export const ngwmn: Collector = {
  id: 'us.usgs.ngwmn',
  approach: 'api',
  name: 'National Ground-Water Monitoring Network',
  dataKinds: ['wells', 'water_levels'],
  plan: () => [{ key: 'us.usgs.ngwmn sites', sourceId: 'us.usgs.ngwmn', payload: { sourceName: 'National Ground-Water Monitoring Network', publisher: 'USGS / ACWI' } }],
  async run(item, ctx) {
    const { county } = ctx;
    ctx.progress.phase('Listing wells');
    const { data, meta } = await ctx.http.getJson<{ features: { properties: Record<string, any> }[] }>(wfsUrl(county), { timeoutMs: 300_000 });
    const sites = data.features.map((f) => f.properties).filter((p) => p.STATE_CD === county.stateFips && p.COUNTY_CD === county.countyFips);
    for (const p of sites) {
      ctx.records.well({
        source_record_id: p.MY_SITEID, alt_ids_json: [p.SITE_NO, p.MY_SITEID], name: p.SITE_NAME,
        latitude: num(p.DEC_LAT_VA), longitude: num(p.DEC_LONG_VA), horizontal_datum_orig: p.HORZ_DATUM,
        location_accuracy: /gps/i.test(p.HORZ_METHOD ?? '') ? 'gps' : 'unknown', location_accuracy_note: [p.HORZ_METHOD, p.HORZ_ACY].filter(Boolean).join(' '),
        land_surface_elev_ft: num(p.ALT_VA), elev_datum: p.ALT_DATUM_CD, well_depth_ft: num(p.WELL_DEPTH),
        aquifer_name: p.LOCAL_AQUIFER_NAME ?? p.NAT_AQFR_DESC, aquifer_code: p.NAT_AQUIFER_CD, well_use_orig: p.WL_WELL_PURPOSE_DESC ?? p.QW_WELL_PURPOSE_DESC,
        site_type_orig: p.SITE_TYPE, extra_json: { agency: p.AGENCY_NM, link: p.LINK },
      }, wellProv(meta, p.MY_SITEID));
    }
    const withLevels = sites.filter((p) => Number(p.WL_DATA_FLAG) === 1 || Number(p.WL_SN_FLAG) === 1);
    const start = (item.cursor?.next as number | undefined) ?? 0;
    ctx.progress.phase('Fetching water levels');
    ctx.progress.total(withLevels.length);
    let missing = 0;
    for (let i = start; i < withLevels.length; i++) {
      const p = withLevels[i];
      const url = `${BASE}/ngwmn_cache/direct/flatXML/waterlevel/${encodeURIComponent(p.AGENCY_CD)}/${encodeURIComponent(p.SITE_NO)}`;
      try {
        const { text, meta: m } = await ctx.http.getText(url, { timeoutMs: 300_000 });
        let n = 0;
        for (const [, sample] of text.matchAll(/<sample>([\s\S]*?)<\/sample>/g)) {
          ctx.records.waterLevel({
            well_source_record_id: p.MY_SITEID, measured_at: tag(sample, 'time'),
            depth_to_water_ft: num(tag(sample, 'from-landsurface-value')), water_level_elev_ft: num(tag(sample, 'from-datum-value')),
            elev_datum: p.ALT_DATUM_CD, parameter_code: tag(sample, 'pcode'), method: tag(sample, 'method-code'),
            orig_value: tag(sample, 'original-value'), orig_unit: tag(sample, 'unit'),
          }, levelProv(m, `sample ${++n}`));
        }
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        missing++;
        ctx.log.warn('collector.partial', `No water levels for ${p.MY_SITEID}: ${err.message}`);
      }
      ctx.checkpoint({ next: i + 1 });
      ctx.progress.tick();
    }
    return { notes: missing ? [`Water levels unavailable for ${missing} of ${withLevels.length} sites.`] : [] };
  },
};
