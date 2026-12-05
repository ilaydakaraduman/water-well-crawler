import { readFileSync } from 'node:fs';
import type { CountyRef } from '../core/types.ts';

const data = JSON.parse(readFileSync(new URL('./counties.json', import.meta.url), 'utf8')) as Record<
  string,
  { geoid: string; name: string; lat: number; lon: number }[]
>;

export const STATE_NAMES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska',
  NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina',
  ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island',
  SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia',
  WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};

export function listStates(): { code: string; name: string }[] {
  return Object.keys(data)
    .map((code) => ({ code, name: STATE_NAMES[code] ?? code }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function listCounties(state: string): { geoid: string; name: string }[] {
  return (data[state.toUpperCase()] ?? []).map(({ geoid, name }) => ({ geoid, name }));
}

const SUFFIX = /\s+(county|parish|borough|census area|municipality|city and borough|planning region|city)$/i;

/** Accepts a name ("Mecklenburg", "Mecklenburg County"), a 3-digit FIPS or a 5-digit GEOID. */
export function resolveCounty(state: string, input: string): CountyRef {
  const stateCode = state.toUpperCase();
  const counties = data[stateCode];
  if (!counties) throw new Error(`Unknown state: ${state}`);
  const query = input.trim().toLowerCase();
  const match =
    counties.find((c) => c.geoid === query || c.geoid.slice(2) === query) ??
    counties.find((c) => c.name.toLowerCase() === query) ??
    counties.find((c) => c.name.replace(SUFFIX, '').toLowerCase() === query.replace(SUFFIX, ''));
  if (!match) {
    const close = counties.filter((c) => c.name.toLowerCase().startsWith(query.slice(0, 3))).map((c) => c.name).slice(0, 5);
    throw new Error(`Unknown county "${input}" in ${stateCode}${close.length ? `. Did you mean: ${close.join(', ')}?` : ''}`);
  }
  return {
    stateFips: match.geoid.slice(0, 2),
    stateCode,
    stateName: STATE_NAMES[stateCode] ?? stateCode,
    countyFips: match.geoid.slice(2),
    geoid: match.geoid,
    name: match.name.replace(SUFFIX, ''),
    fullName: match.name,
    lat: match.lat,
    lon: match.lon,
  };
}
