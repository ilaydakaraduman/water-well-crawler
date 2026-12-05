import { unzipSync } from 'fflate';

export interface ZipEntry {
  name: string;
  data: Buffer;
}

/** Entries of a zip archive, optionally only those whose name matches. Rejects archives that expand too much. */
export function readZip(buf: Buffer, filter: (name: string) => boolean = () => true, maxBytes = 1024 ** 3): ZipEntry[] {
  let total = 0;
  const files = unzipSync(new Uint8Array(buf), {
    filter: (f) => {
      if (f.name.endsWith('/') || !filter(f.name)) return false;
      total += f.originalSize;
      if (total > maxBytes) throw new Error(`Zip archive expands to more than ${maxBytes} bytes`);
      return true;
    },
  });
  return Object.entries(files).map(([name, data]) => ({ name, data: Buffer.from(data) }));
}

export const isZip = (buf: Buffer) => buf.length > 3 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
