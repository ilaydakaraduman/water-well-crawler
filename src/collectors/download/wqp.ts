import { parse } from 'csv-parse/sync';
import type { Collector, CollectorContext } from '../../core/context.ts';
import { CrawlError, type CountyRef } from '../../core/types.ts';
import { provFor } from '../shared/national.ts';
import { feet, num } from '../shared/parse.ts';
import { isZip, readZip } from '../shared/zip.ts';

const BASE = 'https://www.waterqualitydata.us';
const TIMEOUT = { timeoutMs: 600_000 };

const filter = (c: CountyRef) => `statecode=US:${c.stateFips}&countycode=US:${c.stateFips}:${c.countyFips}&siteType=Well&mimeType=csv&zip=yes`;
const rows = (text: string): Record<string, string>[] =>
  parse(text, { columns: true, skip_empty_lines: true, relax_quotes: true, relax_column_count: true, bom: true });
const key = (...parts: string[]) => parts.map((s) => (s ?? '').trim().toLowerCase()).join('|');

/** Downloads one WQP file (zipped CSV) and returns its rows with the file name inside the archive. */
async function download(ctx: CollectorContext, url: string) {
  const { body, meta } = await ctx.http.request(url, TIMEOUT);
  if (!isZip(body)) {
    if (body.length === 0) return { meta, file: '', rows: [] as Record<string, string>[] };
    throw new CrawlError('PARSE_ERROR', `Expected a zip file from ${url}`);
  }
  const entry = readZip(body, (n) => n.toLowerCase().endsWith('.csv'))[0];
  return { meta, file: entry?.name ?? '', rows: entry ? rows(entry.data.toString('utf8')) : [] };
}

const COUNTY = ['api_county_filter', 'countycode query parameter'] as const;
const stationProv = provFor({ source_record_id: 'MonitoringLocationIdentifier', name: 'MonitoringLocationName', latitude: 'LatitudeMeasure',
  longitude: 'LongitudeMeasure', well_depth_ft: 'WellDepthMeasure/MeasureValue', aquifer_name: 'AquiferName' }, ...COUNTY);
const legacyProv = provFor({ sampled_at: 'ActivityStartDate', characteristic: 'CharacteristicName', value: 'ResultMeasureValue',
  unit: 'ResultMeasure/MeasureUnitCode' }, ...COUNTY);
const wqx3Prov = provFor({ sampled_at: 'Activity_StartDate', characteristic: 'Result_Characteristic', value: 'Result_Measure',
  unit: 'Result_MeasureUnit' }, ...COUNTY);

/** Water Quality Portal bulk downloads (download approach, interpretation 3). */
export const wqp: Collector = {
  id: 'us.wqp',
  approach: 'download',
  name: 'Water Quality Portal',
  dataKinds: ['wells', 'water_quality'],
  plan: (c) => [
    { key: 'us.wqp stations', sourceId: 'us.wqp', payload: { step: 'stations', url: `${BASE}/data/Station/search?${filter(c)}`, sourceName: 'Water Quality Portal', publisher: 'EPA / USGS / NWQMC' } },
    { key: 'us.wqp results', sourceId: 'us.wqp', payload: { step: 'results', url: `${BASE}/data/Result/search?${filter(c)}&dataProfile=narrowResult`,
      wqx3Url: `${BASE}/wqx3/Result/search?${filter(c)}&dataProfile=narrow`, sourceName: 'Water Quality Portal', publisher: 'EPA / USGS / NWQMC' } },
  ],
  async run(item, ctx) {
    if (item.payload.step === 'stations') {
      ctx.progress.phase('Downloading stations');
      const { meta, file, rows: list } = await download(ctx, item.payload.url);
      list.forEach((r, i) => ctx.records.well({
        source_record_id: r.MonitoringLocationIdentifier, alt_ids_json: [r.MonitoringLocationIdentifier], name: r.MonitoringLocationName,
        latitude: num(r.LatitudeMeasure), longitude: num(r.LongitudeMeasure), horizontal_datum_orig: r.HorizontalCoordinateReferenceSystemDatumName,
        location_accuracy: 'unknown', location_accuracy_note: r.HorizontalCollectionMethodName,
        land_surface_elev_ft: feet(r['VerticalMeasure/MeasureValue'], r['VerticalMeasure/MeasureUnitCode']), elev_datum: r.VerticalCoordinateReferenceSystemDatumName,
        well_depth_ft: feet(r['WellDepthMeasure/MeasureValue'], r['WellDepthMeasure/MeasureUnitCode']),
        hole_depth_ft: feet(r['WellHoleDepthMeasure/MeasureValue'], r['WellHoleDepthMeasure/MeasureUnitCode']),
        aquifer_name: r.AquiferName, construction_date: r.ConstructionDateText, site_type_orig: r.MonitoringLocationTypeName,
        extra_json: { organization: r.OrganizationFormalName },
      }, stationProv(meta, `${file}:${i + 2}`)));
      return;
    }

    const seen = new Set<string>();
    ctx.progress.phase('Downloading results (legacy profile)');
    const legacy = await download(ctx, item.payload.url);
    legacy.rows.forEach((r, i) => {
      seen.add(key(r.MonitoringLocationIdentifier, r.ActivityStartDate, r.CharacteristicName, r.ResultSampleFractionText, r.ResultMeasureValue));
      ctx.records.waterQuality({
        well_source_record_id: r.MonitoringLocationIdentifier, activity_id: r.ActivityIdentifier, sampled_at: r.ActivityStartDate,
        characteristic: r.CharacteristicName, characteristic_code: r.USGSPCode, fraction: r.ResultSampleFractionText,
        value: num(r.ResultMeasureValue), value_text: r.ResultMeasureValue, unit: r['ResultMeasure/MeasureUnitCode'],
        detection_condition: r.ResultDetectionConditionText, method: r['ResultAnalyticalMethod/MethodName'], lab: r.LaboratoryName,
        qualifiers: r.MeasureQualifierCode, extra_json: { resultIdentifier: r.ResultIdentifier, provider: r.ProviderName },
      }, legacyProv(legacy.meta, `${legacy.file}:${i + 2}`));
    });

    ctx.progress.phase('Downloading results (WQX 3.0 profile)');
    const wqx3 = await download(ctx, item.payload.wqx3Url);
    let duplicates = 0;
    wqx3.rows.forEach((r, i) => {
      if (seen.has(key(r.Location_Identifier, r.Activity_StartDate, r.Result_Characteristic, r.Result_SampleFraction, r.Result_Measure))) {
        duplicates++;
        return;
      }
      ctx.records.waterQuality({
        well_source_record_id: r.Location_Identifier, activity_id: r.Activity_ActivityIdentifier, sampled_at: r.Activity_StartDate,
        characteristic: r.Result_Characteristic, fraction: r.Result_SampleFraction, value: num(r.Result_Measure), value_text: r.Result_Measure,
        unit: r.Result_MeasureUnit, detection_condition: r.Result_ResultDetectionCondition, detection_limit: num(r.DetectionLimit_MeasureA),
        detection_limit_unit: r.DetectionLimit_MeasureUnitA, method: r.ResultAnalyticalMethod_Name, qualifiers: r.Result_MeasureQualifierCode,
        extra_json: { profile: 'wqx3' },
      }, wqx3Prov(wqx3.meta, `${wqx3.file}:${i + 2}`));
    });
    return { notes: [`WQX 3.0 profile: ${wqx3.rows.length - duplicates} rows added, ${duplicates} skipped as duplicates of the legacy profile.`] };
  },
};
