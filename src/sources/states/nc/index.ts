import { parse } from 'csv-parse/sync';
import { HttpError, type SourceDefinition, type StateAdapter } from '../../../core/types.ts';
import { queryLayer } from '../../shared/arcgis.ts';
import { num, positive } from '../../shared/parse.ts';

const NCWATER = 'https://www.ncwater.org';
const ARCGIS = 'https://services2.arcgis.com/kCu40SDxsCGcuUWO/arcgis/rest/services';
const NC_TERMS = {
  status: 'restricted' as const,
  url: 'https://www.nc.gov/disclaimer-terms-use',
  reviewedOn: '2026-11-04',
  notes: 'nc.gov allows non-commercial copying with attribution and does not address crawling. Data is described as a work in progress.',
};
const LOCATION_ACCURACY: Record<string, string> = { G: 'gps', S: 'surveyed', M: 'map' };

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

const gwmbNetwork: SourceDefinition = {
  id: 'nc.dwr.gwmb-network',
  name: 'NC DWR Groundwater Monitoring Network',
  publisher: 'NC DEQ Division of Water Resources',
  jurisdiction: 'state',
  homepageUrl: `${NCWATER}/?page=343`,
  dataTypes: ['inventory', 'construction', 'water_level'],
  access: 'bulk-download',
  hosts: ['www.ncwater.org'],
  terms: NC_TERMS,
  entryUrl: () => `${NCWATER}/Data_and_Modeling/Ground_Water_Databases/downloadtable.php?tab=dwr&inactive=n`,
  async crawl(ctx) {
    const { county } = ctx;
    const wells: { id: string; quad: string; inactive: string }[] = [];
    ctx.progress.phase('Downloading well tables');
    for (const inactive of ['n', 'y']) {
      const { text: page } = await ctx.http.getText(`${NCWATER}/Data_and_Modeling/Ground_Water_Databases/downloadtable.php?tab=dwr&inactive=${inactive}`);
      const link = page.match(/href="([^"]+\.csv)"/)?.[1];
      if (!link) throw new Error('NC well table page has no CSV link');
      const { text, meta } = await ctx.http.getText(new URL(link, NCWATER).toString());
      const rows: Record<string, string>[] = parse(text, { columns: true, skip_empty_lines: true, relax_column_count: true, bom: true });
      for (const r of rows) {
        if (r.county?.trim().toLowerCase() !== county.name.toLowerCase()) continue;
        const id = r.quad.replace(/\s+/g, '');
        wells.push({ id, quad: r.quad, inactive });
        ctx.records.well({
          source_record_id: id,
          alt_ids_json: [id, r.usgsid].filter(Boolean),
          name: r.name,
          latitude: num(r.lat),
          longitude: num(r.lon),
          horizontal_datum_orig: 'NAD83',
          location_accuracy: LOCATION_ACCURACY[r.locacc] ?? 'unknown',
          county_geoid: county.geoid,
          land_surface_elev_ft: num(r.altlndsurf),
          well_depth_ft: positive(r.depth),
          screens_json: num(r.top_scn) !== undefined ? [{ top_ft: num(r.top_scn), bottom_ft: num(r.bot_scn) }] : undefined,
          casing_json: positive(r.diameter) ? [{ diameter_in: positive(r.diameter) }] : undefined,
          aquifer_code: r.aquifer,
          well_status: inactive === 'n' ? 'active' : 'inactive',
          well_use: 'monitoring',
          construction_date: r.datecons?.startsWith('0000') ? undefined : r.datecons,
          extra_json: { yield_gpm: positive(r.yield), network: r.netname, quad: r.quad },
        }, meta);
      }
    }

    ctx.progress.phase('Fetching water levels');
    ctx.progress.total(wells.length);
    for (const well of wells) {
      const url = `${NCWATER}/?page=536&id=${well.quad.replace(/ /g, '*')}&inactive=${well.inactive}`;
      try {
        const { text, meta } = await ctx.http.getText(url);
        // The detail page embeds its chart data as pipe-separated strings, with elevations in feet.
        const dates = text.match(/var obvall = "([^"]*)"/)?.[1]?.split('|') ?? [];
        const levels = text.match(/var wlvall = "([^"]*)"/)?.[1]?.split('|') ?? [];
        dates.forEach((date, i) => {
          const elevation = num(levels[i]);
          if (!date || elevation === undefined) return;
          ctx.records.waterLevel({
            well_source_record_id: well.id,
            measured_at: date,
            water_level_elev_ft: elevation,
            orig_value: levels[i],
            orig_unit: 'ft',
          }, meta);
        });
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        ctx.log.warn('source.partial', `No water levels for ${well.id}: ${err.message}`);
      }
      ctx.progress.tick();
    }
    return { notes: wells.length ? [] : [`No monitoring network wells in ${county.fullName}.`] };
  },
};

const QUALITY_LAYERS = [
  { service: 'all_gw_parameters', site: 'Site_Name', depth: 'Depth__ft_bgs_' },
  { service: 'gw_pfas_data_2024_01_05', site: 'Site_Name', depth: 'Depth__ft_bgs_' },
  { service: 'nure_nc', site: 'Name', depth: 'Well_Depth__ft_' },
];

const gwQualityMap: SourceDefinition = {
  id: 'nc.dwr.gw-quality-map',
  name: 'NC DWR Groundwater Quality Map layers',
  publisher: 'NC DEQ Division of Water Resources',
  jurisdiction: 'state',
  homepageUrl: 'https://ncdenr.maps.arcgis.com/apps/webappviewer/index.html?id=6a0293762cf249ed92b657bd9b7465cf',
  dataTypes: ['inventory', 'water_quality'],
  access: 'api',
  hosts: ['services2.arcgis.com'],
  terms: NC_TERMS,
  entryUrl: () => `${ARCGIS}/all_gw_parameters/FeatureServer/0?f=json`,
  async crawl(ctx) {
    for (const layer of QUALITY_LAYERS) {
      ctx.progress.phase(`Querying ${layer.service}`);
      const features = queryLayer(ctx, `${ARCGIS}/${layer.service}/FeatureServer/0`, {
        where: `County=${quote(ctx.county.name)}`, orderBy: 'ObjectId', pageSize: 1000,
      });
      for await (const { attributes: a, x, y, meta } of features) {
        const site = String(a[layer.site] ?? '').trim();
        const quad = String(a.Quad ?? '').replace(/\s+/g, '');
        const wellId = quad || (site ? `${layer.service}:${site}` : `${layer.service}:${y},${x}`);
        ctx.records.well({
          source_record_id: wellId,
          alt_ids_json: quad ? [quad] : undefined,
          name: site,
          latitude: num(a.Latitude) ?? y,
          longitude: num(a.Longitude) ?? x,
          location_accuracy: 'unknown',
          county_geoid: ctx.county.geoid,
          land_surface_elev_ft: num(a.land_surface_elevation__ft_) ?? num(a.Land_Surface_Elevation__ft_),
          well_depth_ft: positive(a[layer.depth]),
          aquifer_name: a.Aquifer,
          construction_date: a.Date_Constructed,
          extra_json: { layer: layer.service, river_basin: a.River_Basin },
        }, meta);
        ctx.records.waterQuality({
          well_source_record_id: wellId,
          activity_id: a.Lab_ID ?? a.ObjectId,
          sampled_at: a.Collection_Date,
          characteristic: a.Parameter,
          characteristic_code: a.CAS_No_,
          fraction: a.Sample_Type,
          value: num(a.Result),
          value_text: a.Result_v3 ?? a.Result,
          unit: a.Unit,
          detection_limit: num(a.MDL),
          detection_limit_unit: a.MDL !== undefined ? a.Unit : undefined,
          qualifiers: a.Qualifier,
          extra_json: { layer: layer.service, project: a.Project, exceeds_2L: a.Exceeds2L ?? a.NC2L },
        }, meta);
        ctx.progress.tick();
      }
    }
  },
};

const gwOther: SourceDefinition = {
  id: 'nc.dwr.gw-other',
  name: 'NC DWR geophysical logs, aquifer tests, hydrogeology',
  publisher: 'NC DEQ Division of Water Resources',
  jurisdiction: 'state',
  homepageUrl: `${NCWATER}/?page=20`,
  dataTypes: ['construction'],
  access: 'http-html',
  hosts: ['www.ncwater.org'],
  terms: NC_TERMS,
  unavailable: { reasonCode: 'DEFERRED', detail: 'Not built for this version. Not yet checked for this county.', manualUrl: `${NCWATER}/?page=346` },
};

const gw1Records: SourceDefinition = {
  id: 'nc.dwr.gw1-records',
  name: 'NC Well Construction Records (GW-1)',
  publisher: 'NC DEQ Division of Water Resources',
  jurisdiction: 'state',
  homepageUrl: 'https://deq.nc.gov/about/divisions/water-resources/groundwater-resources/well-construction-permitting/online-well',
  dataTypes: ['driller_report'],
  access: 'http-html',
  hosts: [],
  terms: { status: 'unreviewed', notes: 'No public search confirmed.' },
  unavailable: {
    reasonCode: 'NO_PUBLIC_ACCESS',
    detail: 'No public online search for GW-1 records confirmed. Request copies from the NC DWR Information Processing Unit or the county health department.',
    manualUrl: 'https://deq.nc.gov/about/divisions/water-resources/groundwater-resources/well-construction-permitting/online-well',
  },
};

const MECK_LAYER = 'https://meckgis.mecklenburgcountync.gov/server/rest/services/PrivateWells/MapServer/0';

const meckPrivateWells: SourceDefinition = {
  id: 'nc.county.37119.private-wells',
  name: 'Mecklenburg County Private Wells GIS',
  publisher: 'Mecklenburg County',
  jurisdiction: 'county',
  homepageUrl: 'https://meckgis.mecklenburgcountync.gov/server/rest/services/PrivateWells/MapServer',
  dataTypes: ['inventory', 'construction'],
  access: 'api',
  hosts: ['meckgis.mecklenburgcountync.gov'],
  terms: {
    status: 'restricted',
    reviewedOn: '2026-11-04',
    notes: 'No published terms found. robots.txt sets ai-train=no. Metadata: for a general idea only, not for legal or analytical use.',
  },
  entryUrl: () => `${MECK_LAYER}?f=json`,
  async crawl(ctx) {
    ctx.progress.phase('Querying well layer');
    const features = queryLayer(ctx, MECK_LAYER, { where: '1=1', orderBy: 'OBJECTID', pageSize: 2000 });
    for await (const { attributes: a, x, y, meta } of features) {
      ctx.records.well({
        source_record_id: String(a.OBJECTID),
        alt_ids_json: [a.well_id, a.FACILITYID, a.file_number].filter(Boolean),
        latitude: y,
        longitude: x,
        horizontal_datum_orig: 'WGS84',
        location_accuracy: 'parcel_centroid',
        location_accuracy_note: 'Publisher: usually the address point or parcel centroid, not the actual well location.',
        county_geoid: ctx.county.geoid,
        well_depth_ft: positive(a.Total_Depth),
        casing_json: positive(a.Casing_Depth) || positive(a.Diameter)
          ? [{ bottom_ft: positive(a.Casing_Depth), diameter_in: positive(a.Diameter) }] : undefined,
        well_use_orig: a.Well_Use,
        well_status: a.Well_Status,
        driller_name: a.Well_Contractor,
        site_type_orig: a.Well_Type,
        extra_json: {
          yield_gpm: positive(a.Yield_GPM),
          parcel_id: a.WELL_PARCEL,
          application_id: a.id_application,
          application_type: a.application_type,
          ...(ctx.exportPersonalInfo ? { address: a.Address } : {}),
        },
      }, meta);
      ctx.progress.tick();
    }
    return { notes: ['Points may overlap per permit type and usually mark the address or parcel centroid, not the actual well.'] };
  },
};

const COUNTY_SOURCES: Record<string, SourceDefinition[]> = {
  '37119': [meckPrivateWells],
};

export const ncAdapter: StateAdapter = {
  stateCode: 'NC',
  version: '1.0.0',
  description: 'NC DEQ statewide sources plus county sub-sources',
  listSources: (county) => [gwmbNetwork, gwQualityMap, gwOther, gw1Records, ...(COUNTY_SOURCES[county.geoid] ?? [])],
};
