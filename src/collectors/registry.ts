import type { Collector } from '../core/context.ts';
import { arcgisLayers } from './api/arcgis.ts';
import { ngwmn } from './api/ngwmn.ts';
import { usgsOgc, usgsWaterServices } from './api/usgs.ts';
import { webArchive } from './browser/archive.ts';
import { webBrowser } from './browser/web.ts';
import { arcgisFiles, webFiles } from './download/files.ts';
import { wqp } from './download/wqp.ts';

/** Every collector in this build, by approach. */
export const COLLECTORS: Collector[] = [
  usgsOgc, usgsWaterServices, ngwmn, arcgisLayers, // api
  webBrowser, webArchive, // browser
  wqp, arcgisFiles, webFiles, // download
];
