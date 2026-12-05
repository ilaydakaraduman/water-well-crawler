const TRACKING = /^(utm_.*|fbclid|gclid)$/i;
const CREDENTIAL = /^(api_key|apikey|key|token|access_token|password)$/i;

/** Canonical, credential-free form of a URL (05 §5). Used as the visited key and as source_url. */
export function normalizeUrl(input: string): string {
  const u = new URL(input);
  u.hash = '';
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !TRACKING.test(k) && !CREDENTIAL.test(k))
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1));
  u.search = '';
  for (const [k, v] of params) u.searchParams.append(k, v);
  return u.toString();
}

/** Removes credential parameters from anything that gets logged. */
export function redactUrl(input: string): string {
  try {
    const u = new URL(input);
    for (const k of [...u.searchParams.keys()]) if (CREDENTIAL.test(k)) u.searchParams.set(k, '***');
    return u.toString();
  } catch {
    return input;
  }
}
