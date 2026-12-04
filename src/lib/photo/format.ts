/**
 * Reads what the photo tools need from a file's own bytes, without decoding the picture: the real
 * format (names and MIME types can be wrong), size, rotation, animation, transparency support, bit
 * depth, camera metadata and the colour description (an ICC profile, or code points in HEIF and AVIF).
 *
 * Pure apart from DecompressionStream, so it runs on the page and in the worker.
 */
import { ascii, be16, be32, le16, le24, le32 } from "./bytes";

export type SourceFormat = "jpeg" | "png" | "webp" | "gif" | "bmp" | "avif" | "heic";

export const FORMAT_NAMES: Record<SourceFormat, string> = { jpeg: "JPEG", png: "PNG", webp: "WebP", gif: "GIF", bmp: "BMP", avif: "AVIF", heic: "HEIC" };

/** A colour description as ITU-T H.273 code points, as HEIF and AVIF store it when there is no ICC profile. */
export interface Cicp {
  primaries: number;
  transfer: number;
  matrix: number;
  fullRange: boolean;
}

/** Transfer functions of high dynamic range pictures: PQ (16) and HLG (18). */
export const isHdrTransfer = (t: number) => t === 16 || t === 18;

export interface ImageInfo {
  format: SourceFormat | null;
  /** Size as displayed, after rotation, when the header gives it. */
  width: number | null;
  height: number | null;
  animated: boolean;
  /** The file can hold transparency. Whether any pixel uses it is found while decoding. */
  alpha: boolean;
  /** Stored without loss: PNG, BMP, GIF and lossless WebP. */
  lossless: boolean;
  /** Bits per channel. */
  bitDepth: number;
  /** EXIF camera details: date, camera and settings, and often where the photo was taken. */
  exif: boolean;
  /** XMP or IPTC details, which can also hold a location. */
  xmp: boolean;
  /** Either of the above. */
  metadata: boolean;
  /** Embedded ICC colour profile, decompressed. */
  icc: Uint8Array<ArrayBuffer> | null;
  /** HEIF and AVIF: colour code points, which apply when there is no ICC profile. */
  cicp: Cicp | null;
  /** High dynamic range (PQ or HLG), from the code points or the ICC profile. */
  hdr: boolean;
  /** HEIF: an HDR gain map is attached, as in recent iPhone photos. */
  gainMap: boolean;
  /** Where the EXIF block's bytes are in the file, when the header reader reached them. */
  exifAt: { offset: number; length: number }[] | null;
}

export interface ProfileInfo {
  space: "rgb" | "cmyk" | "gray" | "other";
  name: string | null;
  /** Its colours reach beyond sRGB, so a Display P3 canvas is needed to keep them. */
  wide: boolean;
  /** Display P3 primaries, as on iPhones and Macs: a Display P3 canvas holds its colours as they are. */
  p3: boolean;
  /** Code points from the profile's `cicp` tag, which HDR profiles carry. */
  cicp: Cicp | null;
}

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
        info.exif = true;
        info.exifAt = [{ offset: s + 6, length: i + 2 + len - (s + 6) }];
        orientation = exifOrientation(b, s + 6, e);
      } else if (ascii(b, s, 28) === "http://ns.adobe.com/xap/1.0/") info.xmp = true;
    } else if (m === 0xed && ascii(b, s, 14) === "Photoshop 3.0\0") info.xmp = true; // IPTC
    else if (m === 0xe2 && ascii(b, s, 12) === "ICC_PROFILE\0" && e > s + 14) {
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
    } else if (type === "eXIf") {
      info.exif = true;
      info.exifAt = [{ offset: s, length: len }];
    }
    else if ((type === "iTXt" || type === "tEXt" || type === "zTXt") && /^(XML:com\.adobe\.xmp|Raw profile type)/.test(ascii(b, s, 20))) info.xmp = true;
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
      info.exif = !!(flags & 0x08);
      info.xmp = !!(flags & 0x04);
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
    else if (type === "EXIF") {
      info.exif = true;
      info.exifAt = [{ offset: s, length: len }];
    } else if (type === "XMP ") info.xmp = true;
    i += 8 + len + (len & 1);
  }
}

/** A still GIF has one image; more make it animated. Also notes a transparent colour. */
function readGif(b: Uint8Array, info: ImageInfo) {
  info.lossless = true;
  info.width = le16(b, 6);
  info.height = le16(b, 8);
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  const skipBlocks = (o: number) => {
    while (o < b.length && b[o]) o += b[o] + 1;
    return o + 1;
  };
  let frames = 0;
  for (let o = 13 + table(b[10]); o < b.length; ) {
    if (b[o] === 0x21) {
      if (b[o + 1] === 0xf9 && b[o + 3] & 1) info.alpha = true; // graphic control: transparent colour
      o = skipBlocks(o + 2);
    } else if (b[o] === 0x2c) {
      if (++frames > 1) {
        info.animated = true;
        return;
      }
      o = skipBlocks(o + 10 + table(b[o + 9]) + 1); // descriptor, colour table, LZW code size, data
    } else break; // the end (0x3b), or damage
  }
}

interface Box { type: string; body: number; end: number }

/** The boxes of an ISO media file (HEIF, AVIF) between two offsets. */
function boxes(b: Uint8Array, start: number, end: number): Box[] {
  const out: Box[] = [];
  for (let o = start; o + 8 <= end; ) {
    let size = be32(b, o), head = 8;
    if (size === 1) {
      if (o + 16 > end) break;
      size = be32(b, o + 8) * 2 ** 32 + be32(b, o + 12);
      head = 16;
    } else if (size === 0) size = end - o;
    if (size < head) break;
    out.push({ type: ascii(b, o + 4, 4), body: o + head, end: Math.min(o + size, end) });
    o += size;
  }
  return out;
}

/** Where each item's bytes are (`iloc`), as file offsets. Items stored in other ways are left out. */
function itemLocations(b: Uint8Array, iloc: Box, idat: Box | undefined) {
  const out = new Map<number, { offset: number; length: number }[]>();
  const v = b[iloc.body];
  let o = iloc.body + 4;
  const num = (size: number) => {
    const n = size === 2 ? be16(b, o) : size === 4 ? be32(b, o) : size === 8 ? be32(b, o) * 2 ** 32 + be32(b, o + 4) : 0;
    o += size;
    return n;
  };
  const offSize = b[o] >> 4, lenSize = b[o] & 15, baseSize = b[o + 1] >> 4, indexSize = v === 1 || v === 2 ? b[o + 1] & 15 : 0;
  o += 2;
  const count = num(v < 2 ? 2 : 4);
  for (let k = 0; k < count && o < iloc.end; k++) {
    const id = num(v < 2 ? 2 : 4);
    const method = v === 1 || v === 2 ? num(2) & 15 : 0;
    num(2); // data reference index
    const base = num(baseSize);
    const extents: { offset: number; length: number }[] = [];
    for (let j = 0, n = num(2); j < n && o < iloc.end; j++) {
      num(indexSize);
      const offset = base + num(offSize);
      extents.push({ offset, length: num(lenSize) });
    }
    // 0: in the file; 1: inside the meta box's `idat`. A length of 0 means "to the end", which EXIF never uses.
    if (extents.some((e) => !e.length)) continue;
    if (method === 0) out.set(id, extents);
    else if (method === 1 && idat) out.set(id, extents.map((e) => ({ offset: idat.body + e.offset, length: e.length })));
  }
  return out;
}

/**
 * HEIF and AVIF keep the details of each image in the `meta` box: item types (`iinf`), references
 * (`iref`: thumbnails, alpha and depth planes, metadata), properties (`iprp`: size, rotation, crop,
 * colour, bit depth) and where the bytes are (`iloc`). This reads them for the primary image.
 */
function readHeif(b: Uint8Array, info: ImageInfo) {
  const meta = boxes(b, 0, b.length).find((x) => x.type === "meta");
  if (!meta) return;
  const kids = boxes(b, meta.body + 4, meta.end);
  const child = (t: string) => kids.find((x) => x.type === t);
  const pitm = child("pitm");
  if (!pitm) return;
  const primary = b[pitm.body] === 0 ? be16(b, pitm.body + 4) : be32(b, pitm.body + 4);

  const types = new Map<number, string>(), mime = new Map<number, string>();
  const iinf = child("iinf");
  if (iinf) {
    for (const e of boxes(b, iinf.body + (b[iinf.body] === 0 ? 6 : 8), iinf.end)) {
      const v = b[e.body];
      if (e.type !== "infe" || v < 2) continue;
      const id = v === 2 ? be16(b, e.body + 4) : be32(b, e.body + 4);
      const at = e.body + (v === 2 ? 8 : 10); // after the ID and protection index
      const type = ascii(b, at, 4);
      types.set(id, type);
      if (type === "mime") {
        const name = b.indexOf(0, at + 4); // the item name ends, the content type follows
        const end = b.indexOf(0, name + 1);
        if (name >= 0 && name < e.end) mime.set(id, ascii(b, name + 1, (end < 0 || end > e.end ? e.end : end) - name - 1));
      }
    }
  }

  const refs: { type: string; from: number; to: number[] }[] = [];
  const iref = child("iref");
  if (iref) {
    const n = b[iref.body] === 0 ? 2 : 4;
    const id = (o: number) => (n === 2 ? be16(b, o) : be32(b, o));
    for (const r of boxes(b, iref.body + 4, iref.end)) {
      const to: number[] = [];
      for (let k = 0, o = r.body + n + 2, count = be16(b, r.body + n); k < count && o + n <= r.end; k++, o += n) to.push(id(o));
      refs.push({ type: r.type, from: id(r.body), to });
    }
  }

  const props = new Map<number, Box[]>();
  const iprp = child("iprp");
  if (iprp) {
    const parts = boxes(b, iprp.body, iprp.end);
    const ipco = parts.find((x) => x.type === "ipco");
    const all = ipco ? boxes(b, ipco.body, ipco.end) : [];
    for (const ipma of parts.filter((x) => x.type === "ipma")) {
      const v = b[ipma.body], wide = b[ipma.body + 3] & 1;
      let o = ipma.body + 8;
      for (let k = 0, n = be32(b, ipma.body + 4); k < n && o < ipma.end; k++) {
        const id = v < 1 ? be16(b, o) : be32(b, o);
        o += v < 1 ? 2 : 4;
        const list = props.get(id) ?? [];
        for (let j = 0, m = b[o++]; j < m; j++) {
          const index = wide ? be16(b, o) & 0x7fff : b[o] & 0x7f;
          o += wide ? 2 : 1;
          if (index > 0 && index <= all.length) list.push(all[index - 1]);
        }
        props.set(id, list);
      }
    }
  }

  const own = props.get(primary) ?? [];
  // A grid of tiles may leave its colour and bit depth to the tiles.
  const tile = refs.find((r) => r.type === "dimg" && r.from === primary)?.to[0];
  const tileProps = tile === undefined ? [] : props.get(tile) ?? [];
  const prop = (t: string) => own.find((p) => p.type === t) ?? tileProps.find((p) => p.type === t);

  // Size: properties apply in order, so a crop before a rotation is measured before turning.
  let w = 0, h = 0;
  for (const p of own) {
    if (p.type === "ispe") {
      w = be32(b, p.body + 4);
      h = be32(b, p.body + 8);
    } else if (p.type === "clap") {
      const wd = be32(b, p.body + 4), hd = be32(b, p.body + 12);
      if (wd && hd) {
        w = Math.round(be32(b, p.body) / wd);
        h = Math.round(be32(b, p.body + 8) / hd);
      }
    } else if (p.type === "irot" && b[p.body] & 1) [w, h] = [h, w];
  }
  if (w && h) {
    info.width = w;
    info.height = h;
  }

  for (const c of (own.some((p) => p.type === "colr") ? own : tileProps).filter((p) => p.type === "colr")) {
    const kind = ascii(b, c.body, 4);
    if ((kind === "prof" || kind === "rICC") && !info.icc) info.icc = b.slice(c.body + 4, c.end);
    else if (kind === "nclx" && !info.cicp) info.cicp = { primaries: be16(b, c.body + 4), transfer: be16(b, c.body + 6), matrix: be16(b, c.body + 8), fullRange: !!(b[c.body + 10] & 0x80) };
  }
  const pixi = prop("pixi");
  if (pixi) {
    let bits = 0;
    for (let k = 0; k < b[pixi.body + 4]; k++) bits = Math.max(bits, b[pixi.body + 5 + k]);
    if (bits) info.bitDepth = bits;
  }

  for (const r of refs) {
    if (r.type !== "auxl" || !r.to.includes(primary)) continue;
    const auxC = props.get(r.from)?.find((p) => p.type === "auxC");
    const kind = auxC ? ascii(b, auxC.body + 4, auxC.end - auxC.body - 4).split("\0")[0] : "";
    if (/auxid:1$|auxiliary:alpha$/.test(kind)) info.alpha = true;
    else if (/hdrgainmap/.test(kind)) info.gainMap = true;
  }
  if ([...types.values()].includes("tmap")) info.gainMap = true; // ISO 21496-1 gain map

  // Metadata items describe an image through a `cdsc` reference; prefer those about the primary.
  const about = (id: number) => refs.some((r) => r.type === "cdsc" && r.from === id && r.to.includes(primary));
  const exifIds = [...types].filter(([, t]) => t === "Exif").map(([id]) => id).sort((a, c) => Number(about(c)) - Number(about(a)));
  if (exifIds.length) {
    info.exif = true;
    const iloc = child("iloc");
    info.exifAt = iloc ? itemLocations(b, iloc, child("idat")).get(exifIds[0]) ?? null : null;
  }
  if ([...mime.values()].some((t) => /rdf\+xml/.test(t))) info.xmp = true;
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
  if (info.format) readHeif(b, info);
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
  const info: ImageInfo = { format: null, width: null, height: null, animated: false, alpha: false, lossless: false, bitDepth: 8, exif: false, xmp: false, metadata: false, icc: null, cicp: null, hdr: false, gainMap: false, exifAt: null };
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
      readGif(b, info);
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
  info.metadata = info.exif || info.xmp;
  const cicp = info.cicp ?? (info.icc && describeProfile(info.icc).cicp);
  info.hdr = !!cicp && isHdrTransfer(cicp.transfer);
  return info;
}

/** sRGB and Display P3 primaries as stored in ICC profiles (adapted to D50). */
const SRGB_PRIMARIES = [
  [0.4361, 0.2225, 0.0139],
  [0.3851, 0.7169, 0.0971],
  [0.1431, 0.0606, 0.7141],
];
const P3_PRIMARIES = [
  [0.5151, 0.2412, -0.0011],
  [0.292, 0.6922, 0.0419],
  [0.1571, 0.0666, 0.7841],
];
const near = (xyz: number[][], ref: number[][]) => xyz.every((v, i) => v.every((x, c) => Math.abs(x - ref[i][c]) <= 0.01));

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

/** Reads an ICC profile's colour space, name, primaries and HDR code points. */
export function describeProfile(p: Uint8Array): ProfileInfo {
  if (p.length < 132) return { space: "other", name: null, wide: false, p3: false, cicp: null };
  const sig = ascii(p, 16, 4);
  const space = sig === "RGB " ? "rgb" : sig === "CMYK" ? "cmyk" : sig === "GRAY" ? "gray" : "other";
  let name: string | null = null, cicp: Cicp | null = null;
  const primaries: (number[] | null)[] = [null, null, null];
  const count = Math.min(be32(p, 128), 200);
  for (let k = 0; k < count; k++) {
    const e = 132 + k * 12;
    if (e + 12 > p.length) break;
    const tag = ascii(p, e, 4), off = be32(p, e + 4);
    if (off + 12 > p.length) continue;
    const xyz = ["rXYZ", "gXYZ", "bXYZ"].indexOf(tag);
    if (xyz >= 0 && off + 20 <= p.length && ascii(p, off, 4) === "XYZ ") primaries[xyz] = [0, 1, 2].map((c) => (be32(p, off + 8 + c * 4) | 0) / 65536);
    else if (tag === "desc") name = profileName(p, off)?.replace(/\0+$/, "").trim() || null;
    else if (tag === "cicp" && ascii(p, off, 4) === "cicp") cicp = { primaries: p[off + 8], transfer: p[off + 9], matrix: p[off + 10], fullRange: !!p[off + 11] };
  }
  const known = primaries.every(Boolean) ? (primaries as number[][]) : null;
  let wide = false;
  if (space === "cmyk") wide = true; // printing inks reach some cyans and greens outside sRGB
  else if (space === "rgb") wide = known ? !near(known, SRGB_PRIMARIES) : !/srgb/i.test(name ?? ""); // a table-based profile: go by its name
  return { space, name, wide, p3: space === "rgb" && !!known && near(known, P3_PRIMARIES), cicp };
}
