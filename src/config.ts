import { config as loadEnv } from 'dotenv';
import path from 'node:path';

const parsed = loadEnv({ quiet: true }).parsed ?? {};

const SECRET_NAME = /(_KEY|_TOKEN|_PASSWORD|_SECRET|_USERNAME)$/;
const secretValues = Object.entries(parsed)
  .filter(([k, v]) => SECRET_NAME.test(k) && v)
  .map(([, v]) => v);

const contact = process.env.CRAWLER_CONTACT_EMAIL?.trim();

export const config = {
  version: '0.1.0',
  dataDir: path.resolve(process.env.DATA_DIR || './data'),
  port: Number(process.env.PORT || 3000),
  exportPersonalInfo: process.env.EXPORT_PERSONAL_INFO === 'true',
  logLevel: process.env.LOG_LEVEL || 'info',
  userAgent: `WaterWellCrawler/0.1 (${contact ? `+mailto:${contact}; ` : ''}research; respects robots.txt)`,
  robotsToken: 'WaterWellCrawler',
  sourceConcurrency: 3,
  defaultIntervalMs: 2000,
  jitterMs: 500,
  secretValues,
};
