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

/** Well IDs written differently by different publishers compare equal after this. */
export function normalizeId(id: string): string {
  return id.replace(/^(USGS-|USGS:|NCDWR:|NCDWR-|\d+NCDWR-)/i, '').replace(/[\s*]+/g, '').toUpperCase();
}
