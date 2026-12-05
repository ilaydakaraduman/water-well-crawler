export function num(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Publishers often store "no value" as 0 for depth-like fields. */
export function positive(v: unknown): number | undefined {
  const n = num(v);
  return n !== undefined && n > 0 ? n : undefined;
}

export function feet(value: unknown, unit: unknown): number | undefined {
  const n = num(value);
  if (n === undefined) return undefined;
  return /^m(eters?)?$/i.test(String(unit ?? '').trim()) ? n * 3.28084 : n;
}

/** Parses USGS RDB: comment lines, a header line, a column-format line, then data. */
export function parseRdb(text: string): Record<string, string>[] {
  const lines = text.split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
  if (lines.length < 2) return [];
  const header = lines[0].split('\t');
  return lines.slice(2).map((line) => {
    const cells = line.split('\t');
    return Object.fromEntries(header.map((h, i) => [h, (cells[i] ?? '').trim()]));
  });
}

/**
 * Well IDs written differently by different publishers compare equal after this: an agency prefix such as
 * "USGS-" or "21XYZ:" is dropped, and spaces and asterisks are removed.
 */
export function normalizeId(id: string): string {
  const compact = id.replace(/[\s*]+/g, '').toUpperCase();
  const stripped = compact.replace(/^\d*[A-Z]{2,12}[-:]/, '');
  // Short remainders such as "MW-1" → "1" would match unrelated wells, so those keep their prefix.
  return stripped.length >= 4 ? stripped : compact;
}

/** Lenient date to ISO: 8-digit YYYYMMDD, epoch milliseconds (ArcGIS) and anything Date understands. */
export function isoDate(v: unknown): string | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? new Date(v).toISOString().slice(0, 10) : undefined;
  const s = String(v).trim();
  const compact = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  if (/^\d{4}(-\d{2}){0,2}$/.test(s)) return s;
  const t = Date.parse(s);
  return Number.isNaN(t) ? s : new Date(t).toISOString().slice(0, 10);
}
