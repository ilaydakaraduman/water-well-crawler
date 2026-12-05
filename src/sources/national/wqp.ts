import { parse } from 'csv-parse/sync';
import type { SourceDefinition } from '../../core/types.ts';
import { feet, num } from '../shared/parse.ts';

const BASE = 'https://www.waterqualitydata.us';
const TIMEOUT = { timeoutMs: 600_000 };

const rows = (text: string): Record<string, string>[] =>
  parse(text, { columns: true, skip_empty_lines: true, relax_quotes: true, relax_column_count: true, bom: true });

const dedupeKey = (site: string, date: string, characteristic: string, fraction: string, value: string) =>
  [site, date, characteristic, fraction, value].map((s) => (s ?? '').trim().toLowerCase()).join('|');

export const wqp: SourceDefinition = {
  id: 'us.wqp',
  name: 'Water Quality Portal',
  publisher: 'EPA / USGS / NWQMC',
  jurisdiction: 'national',
  homepageUrl: 'https://www.waterqualitydata.us/',
  dataTypes: ['inventory', 'construction', 'water_quality'],
  access: 'api',
  hosts: ['www.waterqualitydata.us'],
  terms: { status: 'allowed', reviewedOn: '2026-11-04', notes: 'Federal public data service with a documented download API.' },
  entryUrl: (c) => `${BASE}/data/Station/search?statecode=US:${c.stateFips}&countycode=US:${c.stateFips}:${c.countyFips}&siteType=Well&mimeType=csv`,
  async crawl(ctx) {
    const { county } = ctx;
    const filter = `statecode=US:${county.stateFips}&countycode=US:${county.stateFips}:${county.countyFips}&siteType=Well&mimeType=csv`;

    ctx.progress.phase('Listing wells');
    const stations = await ctx.http.getText(wqp.entryUrl!(county), TIMEOUT);
    for (const r of rows(stations.text)) {
      ctx.records.well({
        source_record_id: r.MonitoringLocationIdentifier,
        alt_ids_json: [r.MonitoringLocationIdentifier],
        name: r.MonitoringLocationName,
        latitude: num(r.LatitudeMeasure),
        longitude: num(r.LongitudeMeasure),
        horizontal_datum_orig: r.HorizontalCoordinateReferenceSystemDatumName,
        location_accuracy_note: r.HorizontalCollectionMethodName,
        location_accuracy: 'unknown',
        county_geoid: county.geoid,
        land_surface_elev_ft: feet(r['VerticalMeasure/MeasureValue'], r['VerticalMeasure/MeasureUnitCode']),
        elev_datum: r.VerticalCoordinateReferenceSystemDatumName,
        well_depth_ft: feet(r['WellDepthMeasure/MeasureValue'], r['WellDepthMeasure/MeasureUnitCode']),
        hole_depth_ft: feet(r['WellHoleDepthMeasure/MeasureValue'], r['WellHoleDepthMeasure/MeasureUnitCode']),
        aquifer_name: r.AquiferName,
        construction_date: r.ConstructionDateText,
        site_type_orig: r.MonitoringLocationTypeName,
        extra_json: { organization: r.OrganizationFormalName },
      }, stations.meta);
    }

    const seen = new Set<string>();
    ctx.progress.phase('Downloading water quality results (legacy profile)');
    const legacy = await ctx.http.getText(`${BASE}/data/Result/search?${filter}&dataProfile=narrowResult`, TIMEOUT);
    for (const r of rows(legacy.text)) {
      const value = r.ResultMeasureValue;
      seen.add(dedupeKey(r.MonitoringLocationIdentifier, r.ActivityStartDate, r.CharacteristicName, r.ResultSampleFractionText, value));
      ctx.records.waterQuality({
        well_source_record_id: r.MonitoringLocationIdentifier,
        activity_id: r.ActivityIdentifier,
        sampled_at: r.ActivityStartDate,
        characteristic: r.CharacteristicName,
        characteristic_code: r.USGSPCode,
        fraction: r.ResultSampleFractionText,
        value: num(value),
        value_text: value,
        unit: r['ResultMeasure/MeasureUnitCode'],
        detection_condition: r.ResultDetectionConditionText,
        method: r['ResultAnalyticalMethod/MethodName'],
        lab: r.LaboratoryName,
        qualifiers: r.MeasureQualifierCode,
        extra_json: { resultIdentifier: r.ResultIdentifier, provider: r.ProviderName },
      }, legacy.meta);
    }

    ctx.progress.phase('Downloading water quality results (WQX 3.0 profile)');
    const wqx3 = await ctx.http.getText(`${BASE}/wqx3/Result/search?${filter}&dataProfile=narrow`, TIMEOUT);
    let duplicates = 0;
    let added = 0;
    for (const r of rows(wqx3.text)) {
      const value = r.Result_Measure;
      if (seen.has(dedupeKey(r.Location_Identifier, r.Activity_StartDate, r.Result_Characteristic, r.Result_SampleFraction, value))) {
        duplicates++;
        continue;
      }
      added++;
      ctx.records.waterQuality({
        well_source_record_id: r.Location_Identifier,
        activity_id: r.Activity_ActivityIdentifier,
        sampled_at: r.Activity_StartDate,
        characteristic: r.Result_Characteristic,
        fraction: r.Result_SampleFraction,
        value: num(value),
        value_text: value,
        unit: r.Result_MeasureUnit,
        detection_condition: r.Result_ResultDetectionCondition,
        detection_limit: num(r.DetectionLimit_MeasureA),
        detection_limit_unit: r.DetectionLimit_MeasureUnitA,
        method: r.ResultAnalyticalMethod_Name,
        qualifiers: r.Result_MeasureQualifierCode,
        extra_json: { profile: 'wqx3' },
      }, wqx3.meta);
    }
    return { notes: [`WQX 3.0 profile: ${added} rows added, ${duplicates} skipped as duplicates of the legacy profile.`] };
  },
};
