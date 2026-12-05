/**
 * The only hosts application code may name (02 §6 rule 1). Everything else is accepted at run time by discovery
 * or comes from seed URLs. test/no-hardcoded-hosts.test.ts keeps this list honest.
 */
export const NATIONWIDE_HOSTS: Record<string, { pathPrefix?: string; purpose: string }> = {
  'api.waterdata.usgs.gov': { purpose: 'USGS Water Data OGC API (robots check only)' },
  'waterservices.usgs.gov': { purpose: 'USGS WaterServices' },
  'www.usgs.gov': { pathPrefix: '/apps/ngwmn/', purpose: 'NGWMN' },
  'www.waterqualitydata.us': { purpose: 'Water Quality Portal' },
  'www.arcgis.com': { purpose: 'ArcGIS Online catalog' },
  'hub.arcgis.com': { purpose: 'ArcGIS Hub search (optional)' },
  'raw.githubusercontent.com': { pathPrefix: '/cisagov/dotgov-data/', purpose: '.gov registry' },
  'tigerweb.geo.census.gov': { purpose: 'Census county boundaries' },
};

/** The part of a host that an organization registers: "agency.example.gov" → "example.gov", "www.co.example.st.us" → "co.example.st.us". */
export function registeredDomain(host: string): string {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h === 'localhost') return h;
  const labels = h.split('.');
  if (h.endsWith('.us') && labels.length >= 3) {
    const local = labels.length >= 4 && ['co', 'ci', 'city', 'town', 'state'].includes(labels[labels.length - 4]);
    return labels.slice(local ? -4 : -3).join('.');
  }
  return labels.slice(-2).join('.');
}

/** Government website rule from 05 §3.2: .gov, or a state or local .us domain of the run's state. */
export function isGovernmentHost(host: string, stateCode?: string): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  if (h.endsWith('.gov') || h.endsWith('.mil')) return true;
  const us = h.match(/\.([a-z]{2})\.us$/);
  return !!us && (!stateCode || us[1] === stateCode.toLowerCase());
}

/** Decides which hosts a request may go to (05 §3.3). */
export class HostPolicy {
  private hosts = new Set<string>();
  private domains = new Set<string>();
  private extra: Set<string>;

  constructor(extraHosts: string[] = []) {
    this.extra = new Set(extraHosts);
  }

  /** Allows this host, and subdomains of its registered domain when `withSubdomains` is set (websites). */
  accept(url: string, withSubdomains: boolean): void {
    const host = new URL(url).host.toLowerCase();
    this.hosts.add(host);
    if (withSubdomains) this.domains.add(registeredDomain(host));
  }

  /** Withdraws a host accepted earlier in discovery (e.g. its terms prohibit automated access). */
  revoke(url: string): void {
    const host = new URL(url).host.toLowerCase();
    this.hosts.delete(host);
    this.domains.delete(registeredDomain(host));
  }

  allows(url: string): boolean {
    const u = new URL(url);
    const host = u.host.toLowerCase();
    if (this.extra.has(host)) return true;
    const national = NATIONWIDE_HOSTS[host];
    if (national) return !national.pathPrefix || u.pathname.startsWith(national.pathPrefix);
    return this.hosts.has(host) || this.domains.has(registeredDomain(host));
  }
}
