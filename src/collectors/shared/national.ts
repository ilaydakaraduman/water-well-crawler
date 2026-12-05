import type { CountyAssignment } from '../../core/types.ts';

export const USGS_TERMS_URL = 'https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits';

/** Provenance for records whose fields map one-to-one from a documented national service. */
export const provFor = (fieldSources: Record<string, string>, method: CountyAssignment, detail: string) =>
  (meta: import('../../core/types.ts').FetchMeta, rawLocator?: string) => ({ meta, rawLocator, fieldSources, county: { method, detail } });
