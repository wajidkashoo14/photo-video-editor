/**
 * Reads what the photo compressor needs from a file's own bytes, without decoding the picture:
 * the real format (names and MIME types can be wrong), size, rotation, animation, transparency
 * support, bit depth, camera metadata and the colour profile.
 *
 * Pure apart from DecompressionStream, so it runs on the page and in the worker.
 */

export type SourceFormat = "jpeg" | "png" | "webp" | "gif" | "bmp" | "avif" | "heic";

export const FORMAT_NAMES: Record<SourceFormat, string> = { jpeg: "JPEG", png: "PNG", webp: "WebP", gif: "GIF", bmp: "BMP", avif: "AVIF", heic: "HEIC" };

export interface ImageInfo {
  format: SourceFormat | null;
  /** Size as displayed, after EXIF rotation, when the header gives it. */
  width: number | null;
  height: number | null;
  animated: boolean;
  /** The file can hold transparency. Whether any pixel uses it is found while decoding. */
  alpha: boolean;
  /** Stored without loss: PNG, BMP, GIF and lossless WebP. */
  lossless: boolean;
  /** Bits per channel. */
  bitDepth: number;
  /** Camera metadata (EXIF or XMP), which can include where the photo was taken. */
  metadata: boolean;
  /** Embedded ICC colour profile, decompressed. */
  icc: Uint8Array | null;
}

export interface ProfileInfo {
  space: "rgb" | "cmyk" | "gray" | "other";
  name: string | null;
  /** Its colours reach beyond sRGB, so a Display P3 canvas is needed to keep them. */
  wide: boolean;
}

const ascii = (b: Uint8Array, o: number, n: number) => {
  let s = "";
  for (let i = o; i < o + n && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};
const be16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const be32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const le16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const le24 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const le32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** The Orientation tag (1-8) of an EXIF block that starts at `t` (the TIFF header). */
function exifOrientation(b: Uint8Array, t: number, end: number) {
  if (t + 8 > end) return 1;
  const le = b[t] === 0x49;
  const u16 = (o: number) => (le ? le16(b, o) : be16(b, o));
  const ifd = t + (le ? le32(b, t + 4) : be32(b, t + 4));
  if (ifd + 2 > end) return 1;
  for (let k = 0, n = u16(ifd); k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > end) break;
    if (u16(e) === 0x0112) {
      const v = u16(e + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

function readJpeg(b: Uint8Array, info: ImageInfo) {
  const parts: Uint8Array[] = [];
  let total = 0, orientation = 1;
  for (let i = 2; i + 4 <= b.length; ) {
    if (b[i] !== 0xff) break;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; } // fill byte
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { i += 2; continue; } // markers without a length
    const len = be16(b, i + 2);
    if (len < 2) break;
    const s = i + 4, e = Math.min(b.length, i + 2 + len);
    if (m === 0xe1) {
      if (ascii(b, s, 6) === "Exif\0\0") {
        info.metadata = true;
        orientation = exifOrientation(b, s + 6, e);
      } else if (ascii(b, s, 28) === "http://ns.adobe.com/xap/1.0/") info.metadata = true;
    } else if (m === 0xe2 && ascii(b, s, 12) === "ICC_PROFILE\0" && e > s + 14) {
      parts[b[s + 12]] = b.subarray(s + 14, e); // chunks are numbered from 1
      total = b[s + 13];
    } else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      info.bitDepth = b[s];
      info.height = be16(b, s + 1);
      info.width = be16(b, s + 3);
    } else if (m === 0xda) break; // image data follows
    i += 2 + len;
  }
  const chunks = parts.filter(Boolean);
  if (total && chunks.length === total) {
    const icc = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    chunks.reduce((o, c) => (icc.set(c, o), o + c.length), 0);
    info.icc = icc;
  }
  if (orientation >= 5 && info.width !== null) [info.width, info.height] = [info.height, info.width];
}

/** Returns the zlib-compressed ICC profile, if there is one. */
function readPng(b: Uint8Array, info: ImageInfo) {
  info.lossless = true;
  let iccZ: Uint8Array | null = null;
  for (let i = 8; i + 12 <= b.length; ) {
    const len = be32(b, i), type = ascii(b, i + 4, 4), s = i + 8;
    if (type === "IHDR") {
      info.width = be32(b, s);
      info.height = be32(b, s + 4);
      info.bitDepth = b[s + 8];
      info.alpha = b[s + 9] === 4 || b[s + 9] === 6;
    } else if (type === "tRNS") info.alpha = true;
    else if (type === "acTL") info.animated = true;
    else if (type === "iCCP") {
      const z = b.indexOf(0, s); // end of the profile name
      if (z > s && z + 2 < s + len) iccZ = b.subarray(z + 2, Math.min(b.length, s + len));
    } else if (type === "eXIf") info.metadata = true;
    else if ((type === "iTXt" || type === "tEXt" || type === "zTXt") && ascii(b, s, 17) === "XML:com.adobe.xmp") info.metadata = true;
    else if (type === "IEND") break;
    i += 12 + len;
  }
  return iccZ;
}

function readWebp(b: Uint8Array, info: ImageInfo) {
  for (let i = 12; i + 8 <= b.length; ) {
    const type = ascii(b, i, 4), len = le32(b, i + 4), s = i + 8;
    if (type === "VP8X") {
      const flags = b[s];
      info.alpha = !!(flags & 0x10);
      info.animated = !!(flags & 0x02);
      info.metadata = !!(flags & 0x0c);
      info.width = le24(b, s + 4) + 1;
      info.height = le24(b, s + 7) + 1;
    } else if (type === "VP8 ") {
      if (info.width === null) {
        info.width = le16(b, s + 6) & 0x3fff;
        info.height = le16(b, s + 8) & 0x3fff;
      }
    } else if (type === "VP8L") {
      info.lossless = true;
      const v = le32(b, s + 1);
      if (info.width === null) {
        info.width = (v & 0x3fff) + 1;
        info.height = ((v >>> 14) & 0x3fff) + 1;
      }
      if ((v >>> 28) & 1) info.alpha = true;
    } else if (type === "ICCP") info.icc = b.slice(s, Math.min(b.length, s + len));
    else if (type === "ANIM" || type === "ANMF") info.animated = true;
    else if (type === "ALPH") info.alpha = true;
    else if (type === "EXIF" || type === "XMP ") info.metadata = true;
    i += 8 + len + (len & 1);
  }
}

/** AVIF and HEIC are both ISO media files; the brands in the `ftyp` box tell them apart. */
function readIsoBrands(b: Uint8Array, info: ImageInfo) {
  const end = Math.min(be32(b, 0), b.length);
  const major = ascii(b, 8, 4);
  const brands = [major];
  for (let o = 16; o + 4 <= end; o += 4) brands.push(ascii(b, o, 4));
  if (brands.includes("avif") || major === "avis") {
    info.format = "avif";
    info.animated = major === "avis";
    info.alpha = true; // AVIF can carry an alpha plane; decoding tells whether it is used
  } else if (brands.some((x) => ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(x))) info.format = "heic";
}

async function inflate(z: Uint8Array) {
  const stream = new Blob([z.slice()]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Describes an image from its first bytes. Give it the whole file where possible: a header cut
 * short leaves some fields unknown, and the decoder has the final word in any case.
 */
export async function inspectImage(b: Uint8Array): Promise<ImageInfo> {
  const info: ImageInfo = { format: null, width: null, height: null, animated: false, alpha: false, lossless: false, bitDepth: 8, metadata: false, icc: null };
  let iccZ: Uint8Array | null = null;
  try {
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
      info.format = "jpeg";
      readJpeg(b, info);
    } else if (be32(b, 0) === 0x89504e47 && be32(b, 4) === 0x0d0a1a0a) {
      info.format = "png";
      iccZ = readPng(b, info);
    } else if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
      info.format = "webp";
      readWebp(b, info);
    } else if (ascii(b, 0, 4) === "GIF8") {
      info.format = "gif";
      info.lossless = true;
      info.width = le16(b, 6);
      info.height = le16(b, 8);
    } else if (ascii(b, 0, 2) === "BM" && b.length >= 30) {
      info.format = "bmp";
      info.lossless = true;
      info.width = Math.abs(le32(b, 18) | 0);
      info.height = Math.abs(le32(b, 22) | 0);
      info.alpha = le16(b, 28) === 32;
    } else if (ascii(b, 4, 4) === "ftyp") readIsoBrands(b, info);
  } catch {
    // A damaged header: keep what was read; decoding will report the problem.
  }
  if (iccZ) info.icc = await inflate(iccZ).catch(() => null);
  return info;
}

/** sRGB primaries as stored in ICC profiles (adapted to D50). */
const SRGB_PRIMARIES = [
  [0.4361, 0.2225, 0.0139],
  [0.3851, 0.7169, 0.0971],
  [0.1431, 0.0606, 0.7141],
];

function profileName(p: Uint8Array, off: number): string | null {
  const type = ascii(p, off, 4);
  if (type === "desc") return ascii(p, off + 12, Math.max(0, be32(p, off + 8) - 1)) || null;
  if (type === "mluc" && be32(p, off + 8) > 0) {
    const len = be32(p, off + 20), at = off + be32(p, off + 24);
    let s = "";
    for (let k = 0; k + 1 < len && at + k + 1 < p.length; k += 2) s += String.fromCharCode(be16(p, at + k));
    return s || null;
  }
  return null;
}

/** Reads an ICC profile's colour space, name and whether its gamut is wider than sRGB. */
export function describeProfile(p: Uint8Array): ProfileInfo {
  if (p.length < 132) return { space: "other", name: null, wide: false };
  const sig = ascii(p, 16, 4);
  const space = sig === "RGB " ? "rgb" : sig === "CMYK" ? "cmyk" : sig === "GRAY" ? "gray" : "other";
  let name: string | null = null;
  const primaries: (number[] | null)[] = [null, null, null];
  const count = Math.min(be32(p, 128), 200);
  for (let k = 0; k < count; k++) {
    const e = 132 + k * 12;
    if (e + 12 > p.length) break;
    const tag = ascii(p, e, 4), off = be32(p, e + 4);
    if (off + 20 > p.length) continue;
    const xyz = ["rXYZ", "gXYZ", "bXYZ"].indexOf(tag);
    if (xyz >= 0 && ascii(p, off, 4) === "XYZ ") primaries[xyz] = [0, 1, 2].map((c) => (be32(p, off + 8 + c * 4) | 0) / 65536);
    else if (tag === "desc") name = profileName(p, off)?.replace(/\0+$/, "").trim() || null;
  }
  let wide = false;
  if (space === "cmyk") wide = true; // printing inks reach some cyans and greens outside sRGB
  else if (space === "rgb") {
    wide = primaries.every(Boolean)
      ? primaries.some((xyz, i) => xyz!.some((v, c) => Math.abs(v - SRGB_PRIMARIES[i][c]) > 0.01))
      : !/srgb/i.test(name ?? ""); // a table-based profile: go by its name
  }
  return { space, name, wide };
}
