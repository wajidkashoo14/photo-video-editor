/** Small helpers for reading and writing image file bytes. Pure, so they run on the page and in workers. */

export const ascii = (b: Uint8Array, o: number, n: number) => {
  let s = "";
  for (let i = o; i < o + n && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};
export const be16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
export const be32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
export const le16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
export const le24 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
export const le32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** The bytes of a Latin-1 string, such as a chunk name. */
export const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** Big-endian 32-bit number as 4 bytes. */
export const u32be = (n: number) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

let table: Int32Array | null = null;

/** CRC-32 as PNG uses it. Pass the previous result as `crc` to continue over more bytes. */
export function crc32(b: Uint8Array, crc = 0) {
  if (!table) {
    table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  const t = table;
  let c = ~crc;
  for (let i = 0; i < b.length; i++) c = t[(c ^ b[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

/** Adler-32, the checksum that ends a zlib stream. Pass the previous result as `prev` to continue. */
export function adler32(b: Uint8Array, prev = 1) {
  let a = prev & 0xffff, s = prev >>> 16;
  for (let i = 0; i < b.length; ) {
    // 5,552 bytes is the most that can be summed before the totals could pass 2^32.
    for (const end = Math.min(b.length, i + 5552); i < end; i++) {
      a += b[i];
      s += a;
    }
    a %= 65521;
    s %= 65521;
  }
  return ((s << 16) | a) >>> 0;
}

/** A PNG chunk: length, type, data and CRC, as parts for a Blob (the data is not copied). */
export function pngChunk(type: string, data: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer>[] {
  const name = latin1(type);
  return [u32be(data.length), name, data, u32be(crc32(data, crc32(name)))];
}
