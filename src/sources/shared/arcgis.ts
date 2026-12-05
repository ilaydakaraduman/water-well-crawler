import type { FetchMeta, SourceContext } from '../../core/types.ts';
import { num } from './parse.ts';

interface ArcgisPage {
  features?: { attributes: Record<string, any>; geometry?: { x: number; y: number } }[];
  exceededTransferLimit?: boolean;
  error?: { message: string };
}

/** Pages through an ArcGIS REST layer in WGS84 and yields each feature with its response's metadata. */
export async function* queryLayer(
  ctx: SourceContext,
  layerUrl: string,
  opts: { where: string; orderBy: string; pageSize: number },
): AsyncGenerator<{ attributes: Record<string, any>; x?: number; y?: number; meta: FetchMeta }> {
  let offset = 0;
  for (;;) {
    const params = new URLSearchParams({
      where: opts.where, outFields: '*', returnGeometry: 'true', outSR: '4326', orderByFields: opts.orderBy,
      resultOffset: String(offset), resultRecordCount: String(opts.pageSize), f: 'json',
    });
    const { data, meta } = await ctx.http.getJson<ArcgisPage>(`${layerUrl}/query?${params}`);
    if (data.error) throw new Error(`ArcGIS error: ${data.error.message}`);
    const features = data.features ?? [];
    // Features without a location come back with x and y set to the string "NaN".
    for (const f of features) yield { attributes: f.attributes, x: num(f.geometry?.x), y: num(f.geometry?.y), meta };
    if (!features.length || (!data.exceededTransferLimit && features.length < opts.pageSize)) return;
    offset += features.length;
  }
}
