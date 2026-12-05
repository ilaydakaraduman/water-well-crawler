import type { CountyRef, SourceDefinition, StateAdapter } from '../core/types.ts';
import { ngwmn } from './national/ngwmn.ts';
import { usgsOgc, usgsWaterServices } from './national/usgs.ts';
import { wqp } from './national/wqp.ts';
import { ncAdapter } from './states/nc/index.ts';

export const NATIONAL_SOURCES: SourceDefinition[] = [usgsOgc, usgsWaterServices, wqp, ngwmn];
const STATE_ADAPTERS: Record<string, StateAdapter> = { NC: ncAdapter };

export const hasAdapter = (state: string) => state.toUpperCase() in STATE_ADAPTERS;

export function planSources(county: CountyRef): { def: SourceDefinition; adapter: string }[] {
  const adapter = STATE_ADAPTERS[county.stateCode];
  return [
    ...NATIONAL_SOURCES.map((def) => ({ def, adapter: 'national' })),
    ...(adapter?.listSources(county) ?? []).map((def) => ({ def, adapter: `${adapter!.stateCode}@${adapter!.version}` })),
  ];
}
