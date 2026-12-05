import type { Collector } from '../core/context.ts';
import { ngwmn } from './api/ngwmn.ts';
import { usgsOgc, usgsWaterServices } from './api/usgs.ts';
import { wqp } from './download/wqp.ts';

/** Every collector in this build. Discovered-source collectors are added in Phase 9. */
export const COLLECTORS: Collector[] = [usgsOgc, usgsWaterServices, ngwmn, wqp];
