import type { Collector, CollectorContext } from '../../core/context.ts';
import { CrawlError, HttpError, type CountyAssignment } from '../../core/types.ts';
import { toEsriPolygon } from '../../geo/pip.ts';
import { buildSchema, countyMatches, emitRow, type Schema } from '../shared/records.ts';
import { countyField, type FieldInfo } from '../shared/vocab.ts';

const MAX_LAYERS = 40;
const MAX_PAGE = 2000;
const ID_BATCH = 200;

interface LayerInfo {
  id: number;
  name: string;
  type?: string;
  geometryType?: string;
  fields?: FieldInfo[];
  objectIdField?: string;
  maxRecordCount?: number;
  capabilities?: string;
  advancedQueryCapabilities?: { supportsPagination?: boolean };
  relationships?: { id: number; name: string; relatedTableId: number }[];
  error?: { message?: string };
}
interface QueryResult {
  features?: { attributes: Record<string, unknown>; geometry?: { x?: number; y?: number; rings?: number[][][]; paths?: number[][][] } }[];
  exceededTransferLimit?: boolean;
  objectIds?: number[];
  count?: number;
  relatedRecordGroups?: { objectId: number; relatedRecords: { attributes: Record<string, unknown> }[] }[];
  error?: { code?: number; message?: string };
}

const pointOf = (g: NonNullable<QueryResult['features']>[number]['geometry']) => {
  if (!g) return undefined;
  if (typeof g.x === 'number' && typeof g.y === 'number' && Number.isFinite(g.x)) return { lon: g.x, lat: g.y };
  const pts = (g.rings ?? g.paths)?.[0];
  if (!pts?.length) return undefined;
  const [sx, sy] = pts.reduce(([a, b], [x, y]) => [a + x, b + y], [0, 0]);
  return { lon: sx / pts.length, lat: sy / pts.length };
};

async function query(ctx: CollectorContext, layerUrl: string, params: Record<string, string>) {
  const q = new URLSearchParams({ f: 'json', ...params });
  const { data, meta } = await ctx.http.getJson<QueryResult>(`${layerUrl}/query?${q}`, { timeoutMs: 180_000 });
  if (data.error) throw new CrawlError('HTTP_ERROR', `ArcGIS error ${data.error.code ?? ''}: ${data.error.message ?? 'query failed'} (${layerUrl})`);
  return { data, meta };
}

/** Picks the county filter for a layer (09 A4 step 4). */
async function countyFilter(ctx: CollectorContext, layerUrl: string, layer: LayerInfo) {
  const { county } = ctx;
  const field = countyField(layer.fields ?? []);
  if (field) {
    const isNumeric = /integer|double|single|smallint/i.test(field.type ?? '');
    const name = county.name.replace(/\s+County$/i, '');
    const values = isNumeric ? [String(Number(county.countyFips)), county.geoid] : [name, name.toUpperCase(), `${name} County`, `${name.toUpperCase()} COUNTY`, county.countyFips, county.geoid];
    const where = `${field.name} IN (${values.map((v) => (isNumeric ? v : `'${v.replace(/'/g, "''")}'`)).join(',')})`;
    try {
      const { data } = await query(ctx, layerUrl, { where, returnCountOnly: 'true' });
      if ((data.count ?? 0) > 0) {
        return { params: { where }, method: 'record_county_field' as CountyAssignment, detail: `${field.name} = ${county.name}`, check: (a: Record<string, unknown>) => countyMatches(a[field.name], county) || values.includes(String(a[field.name])) };
      }
    } catch (err) {
      ctx.log.debug('collector.filter', `County field filter failed on ${layerUrl}: ${(err as Error).message}`);
    }
  }
  if (!layer.geometryType) return null;
  if (county.boundary) {
    return {
      params: { where: '1=1', geometry: JSON.stringify(toEsriPolygon(county.boundary)), geometryType: 'esriGeometryPolygon', inSR: '4326', spatialRel: 'esriSpatialRelIntersects' } as Record<string, string>,
      method: 'point_in_polygon' as CountyAssignment, detail: 'spatial query with the county polygon, confirmed client-side', check: () => true,
    };
  }
  const b = county.bbox ?? [county.lon - 0.3, county.lat - 0.3, county.lon + 0.3, county.lat + 0.3];
  return {
    params: { where: '1=1', geometry: b.join(','), geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects' },
    method: 'point_in_polygon' as CountyAssignment, detail: 'bounding-box query; county polygon unavailable', check: () => true,
  };
}

/** Generic collector for any discovered ArcGIS map or feature service (09 A4). */
export const arcgisLayers: Collector = {
  id: 'arcgis.layers',
  approach: 'api',
  name: 'ArcGIS layers',
  dataKinds: ['wells', 'water_levels', 'water_quality'],
  async run(item, ctx) {
    const root = String(item.payload.url).replace(/\/+$/, '');
    const notes: string[] = [];
    ctx.progress.phase('Reading service');
    const single = /\/(FeatureServer|MapServer)\/\d+$/i.test(root);
    const serviceUrl = single ? root.replace(/\/\d+$/, '') : root;
    let entries: { id: number; name: string }[];
    if (single) {
      entries = [{ id: Number(root.split('/').pop()), name: '' }];
    } else {
      const { data } = await ctx.http.getJson<{ layers?: { id: number; name: string; subLayerIds?: number[] | null }[]; tables?: { id: number; name: string }[]; error?: { message?: string } }>(`${serviceUrl}?f=json`);
      if (data.error) throw new CrawlError(/token|auth/i.test(data.error.message ?? '') ? 'LOGIN_REQUIRED' : 'HTTP_ERROR', `${serviceUrl}: ${data.error.message}`);
      entries = [...(data.layers ?? []).filter((l) => !l.subLayerIds?.length), ...(data.tables ?? [])];
    }
    if (entries.length > MAX_LAYERS) notes.push(`Service has ${entries.length} layers; only the first ${MAX_LAYERS} were read.`);
    const startLayer = item.cursor?.layer ?? -Infinity;
    const infos = new Map<number, LayerInfo>();
    const readInfo = async (id: number) => {
      if (!infos.has(id)) infos.set(id, (await ctx.http.getJson<LayerInfo>(`${serviceUrl}/${id}?f=json`)).data);
      return infos.get(id)!;
    };

    for (const entry of entries.slice(0, MAX_LAYERS)) {
      if (entry.id < startLayer) continue;
      const layerUrl = `${serviceUrl}/${entry.id}`;
      let layer: LayerInfo;
      try {
        layer = await readInfo(entry.id);
      } catch (err) {
        if (err instanceof HttpError) {
          notes.push(`Layer ${entry.id} unreadable: ${err.message}`);
          continue;
        }
        throw err;
      }
      if (layer.error || !layer.fields?.length || (layer.capabilities && !/query/i.test(layer.capabilities))) continue;
      const schema = buildSchema(`${ctx.source.name} ${layer.name}`, layer.fields, layer.objectIdField);
      // Wells, samples and measurements are points (or tables); polygon and line layers are areas such as geology units.
      if (schema.classification.kind === 'not_relevant' || /polygon|polyline/i.test(layer.geometryType ?? '')) {
        ctx.log.info('collector.layer', `Layer ${entry.id} "${layer.name}" is not well, level or quality data${layer.geometryType ? ` (${layer.geometryType})` : ''}; skipped`);
        continue;
      }
      const filter = await countyFilter(ctx, layerUrl, layer);
      if (!filter) {
        notes.push(`Layer "${layer.name}" has no county field and no geometry; skipped.`);
        continue;
      }
      ctx.progress.phase(`Layer ${entry.id} "${layer.name}" (${schema.classification.kind}, ${filter.method})`);
      const collected = await readLayer(ctx, layerUrl, layer, schema, filter, item.cursor?.layer === entry.id ? item.cursor.offset ?? 0 : 0, entry.id);
      notes.push(`Layer "${layer.name}": ${collected.rows} rows as ${schema.classification.kind}${schema.classification.wideAnalytes.length ? ` (wide quality, ${schema.classification.wideAnalytes.length} analyte columns)` : ''}, county by ${filter.method}.`);

      // 09 A4 step 7: related tables with level or quality rows, for the in-county features only.
      for (const rel of layer.relationships ?? []) {
        let table: LayerInfo;
        try {
          table = await readInfo(rel.relatedTableId);
        } catch {
          continue;
        }
        const tSchema = buildSchema(`${ctx.source.name} ${table.name}`, table.fields ?? [], table.objectIdField);
        if (tSchema.classification.kind !== 'water_levels' && tSchema.classification.kind !== 'water_quality') continue;
        let n = 0;
        for (let i = 0; i < collected.oids.length; i += 100) {
          const batch = collected.oids.slice(i, i + 100);
          const { data, meta } = await ctx.http.getJson<QueryResult>(`${layerUrl}/queryRelatedRecords?${new URLSearchParams({ f: 'json', objectIds: batch.join(','), relationshipId: String(rel.id), outFields: '*' })}`, { timeoutMs: 180_000 });
          for (const g of data.relatedRecordGroups ?? []) {
            const parentId = collected.ids.get(g.objectId);
            g.relatedRecords.forEach((r, j) => {
              n += emitRow(ctx, tSchema, { ...r.attributes }, {
                meta, rawLocator: `related ${rel.id} parent ${g.objectId} #${j + 1}`, fallbackId: parentId ?? `${layer.objectIdField}:${g.objectId}`,
                county: { method: 'api_county_filter', detail: `related to an in-county feature of layer ${entry.id}` },
              });
            });
          }
        }
        notes.push(`Related table "${table.name}": ${n} ${tSchema.classification.kind} records.`);
      }
    }
    return { notes };
  },
};

async function readLayer(ctx: CollectorContext, layerUrl: string, layer: LayerInfo, schema: Schema,
  filter: NonNullable<Awaited<ReturnType<typeof countyFilter>>>, startOffset: number, layerId: number) {
  const oidField = layer.objectIdField ?? layer.fields?.find((f) => /oid/i.test(f.type ?? ''))?.name ?? 'OBJECTID';
  const pageSize = Math.min(layer.maxRecordCount || 1000, MAX_PAGE);
  const oids: number[] = [];
  const ids = new Map<number, string>();
  let rows = 0;
  const common = { ...filter.params, outFields: '*', returnGeometry: layer.geometryType ? 'true' : 'false', outSR: '4326' };
  const handle = (data: QueryResult, meta: Parameters<typeof emitRow>[3]['meta'], offset: number) => {
    (data.features ?? []).forEach((f, i) => {
      if (!filter.check(f.attributes)) return;
      const oid = Number(f.attributes[oidField]);
      const fallbackId = `${oidField}:${oid}`;
      emitRow(ctx, schema, f.attributes, { meta, rawLocator: `layer ${layerId} #${offset + i + 1}`, fallbackId, point: pointOf(f.geometry), county: { method: filter.method, detail: filter.detail } });
      const idField = schema.maps.wells.source_record_id?.name;
      if (Number.isFinite(oid)) {
        oids.push(oid);
        ids.set(oid, idField && f.attributes[idField] != null ? String(f.attributes[idField]) : fallbackId);
      }
      rows++;
    });
  };

  if (layer.advancedQueryCapabilities?.supportsPagination !== false) {
    let offset = startOffset;
    for (;;) {
      let res;
      try {
        res = await query(ctx, layerUrl, { ...common, orderByFields: oidField, resultOffset: String(offset), resultRecordCount: String(pageSize) });
      } catch (err) {
        if (offset === startOffset && err instanceof CrawlError && err.reasonCode === 'HTTP_ERROR' && /pagination|resultOffset/i.test(err.message)) break;
        throw err;
      }
      handle(res.data, res.meta, offset);
      const got = res.data.features?.length ?? 0;
      offset += got;
      ctx.checkpoint({ layer: layerId, offset });
      ctx.progress.tick(got);
      if (!got || (!res.data.exceededTransferLimit && got < pageSize)) return { rows, oids, ids };
    }
  }
  // Servers without pagination: list object IDs, then fetch them in batches.
  const { data } = await query(ctx, layerUrl, { ...filter.params, returnIdsOnly: 'true' });
  const all = (data.objectIds ?? []).sort((a, b) => a - b);
  for (let i = 0; i < all.length; i += ID_BATCH) {
    const batch = all.slice(i, i + ID_BATCH);
    const res = await query(ctx, layerUrl, { objectIds: batch.join(','), outFields: '*', returnGeometry: common.returnGeometry, outSR: '4326' });
    handle(res.data, res.meta, i);
    ctx.progress.tick(batch.length);
  }
  return { rows, oids, ids };
}
