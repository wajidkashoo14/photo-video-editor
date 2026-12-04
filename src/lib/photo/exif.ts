/**
 * Photo details (EXIF) carried from an original into its converted copy: read from JPEG, PNG, WebP,
 * HEIC and AVIF files; cleaned (location removed unless kept, rotation reset once the pixels are
 * upright, the old thumbnail dropped); and written into JPEG, PNG or WebP files, whose other bytes
 * are kept as they are. XMP and IPTC are not carried over: they can repeat the location in many
 * forms, which can't be removed reliably. Pure apart from Blob reads.
 */
import { ascii, be16, be32, latin1, le16, le32, pngChunk } from "./bytes";
import type { ImageInfo } from "./format";

type Bytes = Uint8Array<ArrayBuffer>;

const isTiff = (t: Uint8Array) => t.length >= 8 && ((t[0] === 0x49 && t[1] === 0x49 && t[2] === 42 && t[3] === 0) || (t[0] === 0x4d && t[1] === 0x4d && t[2] === 0 && t[3] === 42));

/** A WebP file's EXIF chunk comes after the picture, so it is found by walking the chunk headers. */
async function findWebpExif(file: Blob) {
  for (let o = 12, k = 0; o + 8 <= file.size && k < 64; k++) {
    const h = new Uint8Array(await file.slice(o, o + 8).arrayBuffer());
    const len = le32(h, 4);
    if (ascii(h, 0, 4) === "EXIF") return [{ offset: o + 8, length: len }];
    o += 8 + len + (len & 1);
  }
  return null;
}

/** The EXIF block of a photo, from its TIFF header on, or null if it has none or it is damaged. */
export async function readExif(file: Blob, info: ImageInfo): Promise<Bytes | null> {
  if (!info.exif) return null;
  const at = info.exifAt ?? (info.format === "webp" ? await findWebpExif(file) : null);
  if (!at?.length) return null;
  const total = at.reduce((n, e) => n + e.length, 0);
  if (total > 4 << 20 || at.some((e) => e.offset + e.length > file.size)) return null;
  let b: Bytes = new Uint8Array(await new Blob(at.map((e) => file.slice(e.offset, e.offset + e.length))).arrayBuffer());
  // HEIF and AVIF start the item with the offset of the TIFF header; others may start with "Exif\0\0".
  if (info.format === "heic" || info.format === "avif") b = b.subarray(Math.min(b.length, 4 + be32(b, 0)));
  else if (ascii(b, 0, 6) === "Exif\0\0") b = b.subarray(6);
  return isTiff(b) ? b.slice() : null;
}

export interface CleanExif {
  tiff: Bytes;
  /** The original held a location (GPS latitude and longitude). */
  location: boolean;
  /** The original's Orientation tag (1-8). */
  orientation: number;
}

/** Bytes per value of each TIFF field type (1-13). */
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

/**
 * A cleaned copy of an EXIF block, edited in place so that maker notes, whose offsets other tools
 * can't rewrite, stay valid. Returns null if the block is damaged.
 * - `keepLocation: false` clears the GPS directory and its values.
 * - `upright: true` sets Orientation to 1, for pixels that were turned upright while decoding.
 * - `width`/`height` update the recorded pixel size.
 * The thumbnail is always dropped: it shows the original, which may be rotated or sized differently.
 */
export function cleanExif(src: Uint8Array, o: { keepLocation: boolean; upright: boolean; width?: number; height?: number }): CleanExif | null {
  if (!isTiff(src)) return null;
  const t = src.slice(), n = t.length;
  const dv = new DataView(t.buffer);
  const le = t[0] === 0x49;
  const u16 = (p: number) => dv.getUint16(p, le), u32 = (p: number) => dv.getUint32(p, le);
  type Entry = { tag: number; type: number; count: number; value: number; size: number };
  const dir = (ifd: number): Entry[] | null => {
    if (ifd < 8 || ifd + 2 > n) return null;
    const count = u16(ifd);
    if (ifd + 2 + count * 12 > n) return null;
    return Array.from({ length: count }, (_, k) => {
      const at = ifd + 2 + k * 12, type = u16(at + 2), cnt = u32(at + 4);
      const size = (TYPE_SIZE[type] ?? 0) * cnt;
      return { tag: u16(at), type, count: cnt, value: size <= 4 ? at + 8 : u32(at + 8), size };
    });
  };
  // The end of everything kept, so that the dropped thumbnail can be cut off.
  let end = 8;
  const keep = (from: number, len: number) => {
    if (from + len <= n) end = Math.max(end, from + len);
  };
  const keepDir = (ifd: number, list: Entry[]) => {
    keep(ifd, Math.min(n - ifd, 2 + list.length * 12 + 4));
    for (const e of list) if (e.size > 4) keep(e.value, e.size);
  };
  const setNumber = (e: Entry, v: number) => {
    if (e.count !== 1) return;
    if (e.type === 3 && v <= 65535) dv.setUint16(e.value, v, le);
    else if (e.type === 4) dv.setUint32(e.value, v, le);
  };
  const pointer = (list: Entry[], tag: number) => {
    const e = list.find((x) => x.tag === tag && (x.type === 4 || x.type === 13) && x.count === 1);
    return e ? u32(e.value) : 0;
  };

  const ifd0 = u32(4);
  const root = dir(ifd0);
  if (!root) return null;
  let orientation = 1;
  for (const e of root) {
    if (e.tag === 0x0112 && e.type === 3) {
      const v = u16(e.value);
      orientation = v >= 1 && v <= 8 ? v : 1;
      if (o.upright) dv.setUint16(e.value, 1, le);
    } else if (e.tag === 0x0100 && o.width) setNumber(e, o.width);
    else if (e.tag === 0x0101 && o.height) setNumber(e, o.height);
  }
  keepDir(ifd0, root);

  const exifAt = pointer(root, 0x8769);
  const exif = exifAt ? dir(exifAt) : null;
  if (exif) {
    for (const e of exif) {
      if (e.tag === 0xa002 && o.width) setNumber(e, o.width);
      else if (e.tag === 0xa003 && o.height) setNumber(e, o.height);
    }
    keepDir(exifAt, exif);
    const interopAt = pointer(exif, 0xa005);
    const interop = interopAt ? dir(interopAt) : null;
    if (interop) keepDir(interopAt, interop);
  }

  let location = false;
  const gpsAt = pointer(root, 0x8825);
  const gps = gpsAt ? dir(gpsAt) : null;
  if (gps) {
    location = gps.some((e) => e.tag >= 1 && e.tag <= 4); // latitude and longitude, with their N/S and E/W
    if (o.keepLocation) keepDir(gpsAt, gps);
    else {
      // Values and entries are wiped, leaving an empty directory for the pointer to name.
      for (const e of gps) if (e.size > 4 && e.value + e.size <= n) t.fill(0, e.value, e.value + e.size);
      t.fill(0, gpsAt, gpsAt + 2 + gps.length * 12);
      keep(gpsAt, 6);
    }
  }

  const next = ifd0 + 2 + root.length * 12;
  if (next + 4 <= n) {
    const ifd1 = u32(next);
    dv.setUint32(next, 0, le);
    const thumb = ifd1 ? dir(ifd1) : null;
    if (thumb) {
      const spans: [number, number][] = [[ifd1, 2 + thumb.length * 12 + 4]];
      for (const e of thumb) if (e.size > 4) spans.push([e.value, e.size]);
      const at = pointer(thumb, 0x0201), len = thumb.find((e) => e.tag === 0x0202 && e.count === 1);
      if (at && len) spans.push([at, len.type === 3 ? u16(len.value) : u32(len.value)]);
      for (const [s, l] of spans) if (s + l <= n) t.fill(0, s, s + l);
    }
  }
  return { tiff: t.slice(0, end), location, orientation };
}

/** The smallest EXIF block: only the Orientation tag, to keep an unchanged photo upright. */
export function orientationExif(orientation: number): Bytes {
  return new Uint8Array([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
}

/** JPEG keeps EXIF in one APP1 segment, which holds at most 64 kB. */
export const exifFits = (format: "jpeg" | "png" | "webp", tiff: Uint8Array) => format !== "jpeg" || tiff.length + 8 <= 65535;

function jpeg(file: Bytes, tiff: Bytes | null): Bytes[] {
  const parts: Bytes[] = [file.subarray(0, 2)];
  const app1 = tiff ? [new Uint8Array([0xff, 0xe1, (tiff.length + 8) >> 8, (tiff.length + 8) & 255]), latin1("Exif\0\0"), tiff] : [];
  let i = 2, placed = !tiff;
  while (i + 4 <= file.length && file[i] === 0xff) {
    const m = file[i + 1];
    if (m === 0xff) { i++; continue; } // fill byte
    if (m === 0xda || m === 0xd9) break; // the picture follows
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      parts.push(file.subarray(i, i + 2));
      i += 2;
      continue;
    }
    const len = be16(file, i + 2), s = i + 4;
    // EXIF and XMP (APP1), and IPTC (APP13).
    const details = (m === 0xe1 && (ascii(file, s, 6) === "Exif\0\0" || ascii(file, s, 19) === "http://ns.adobe.com")) || m === 0xed;
    // The EXIF segment goes first, after the JFIF segment (APP0) if there is one.
    if (!placed && m !== 0xe0) {
      parts.push(...app1);
      placed = true;
    }
    if (!details) parts.push(file.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  if (!placed) parts.push(...app1);
  parts.push(file.subarray(i));
  return parts;
}

function png(file: Bytes, tiff: Bytes | null): Bytes[] {
  const parts: Bytes[] = [file.subarray(0, 8)];
  let placed = !tiff;
  for (let i = 8; i + 12 <= file.length; ) {
    const len = be32(file, i), type = ascii(file, i + 4, 4);
    // eXIf goes before the picture data.
    if (type === "IDAT" && !placed) {
      parts.push(...pngChunk("eXIf", tiff!));
      placed = true;
    }
    // Text chunks hold XMP, comments and other details.
    if (type !== "eXIf" && type !== "tEXt" && type !== "zTXt" && type !== "iTXt") parts.push(file.subarray(i, i + 12 + len));
    i += 12 + len;
    if (type === "IEND") break;
  }
  return parts;
}

function webp(file: Bytes, tiff: Bytes | null): Bytes[] {
  const chunks: Bytes[] = [];
  let vp8x: Bytes | null = null, w = 0, h = 0, alpha = false;
  for (let i = 12; i + 8 <= file.length; ) {
    const type = ascii(file, i, 4), len = le32(file, i + 4), size = 8 + len + (len & 1);
    if (type === "VP8X") vp8x = file.slice(i, i + 18);
    else if (type !== "EXIF" && type !== "XMP ") chunks.push(file.subarray(i, i + size));
    if (type === "VP8 ") {
      w = le16(file, i + 14) & 0x3fff;
      h = le16(file, i + 16) & 0x3fff;
    } else if (type === "VP8L") {
      const v = le32(file, i + 9);
      w = (v & 0x3fff) + 1;
      h = ((v >>> 14) & 0x3fff) + 1;
      alpha = !!((v >>> 28) & 1);
    }
    i += size;
  }
  if (!vp8x && tiff) {
    // A simple WebP holds no metadata: the extended header (VP8X) is added, with the canvas size.
    vp8x = new Uint8Array(18);
    vp8x.set(latin1("VP8X"));
    vp8x[4] = 10;
    vp8x[8] = alpha ? 0x10 : 0;
    vp8x.set([(w - 1) & 255, ((w - 1) >> 8) & 255, (w - 1) >> 16, (h - 1) & 255, ((h - 1) >> 8) & 255, (h - 1) >> 16], 12);
  }
  if (vp8x) vp8x[8] = (vp8x[8] & ~0x0c) | (tiff ? 0x08 : 0); // the EXIF flag on, the XMP flag off
  if (tiff) {
    const head = new Uint8Array(8);
    head.set(latin1("EXIF"));
    head.set([tiff.length & 255, (tiff.length >> 8) & 255, (tiff.length >> 16) & 255, tiff.length >>> 24], 4);
    chunks.push(head, tiff, ...(tiff.length & 1 ? [new Uint8Array(1)] : []));
  }
  const body = [...(vp8x ? [vp8x] : []), ...chunks];
  const size = 4 + body.reduce((s, c) => s + c.length, 0);
  return [latin1("RIFF"), new Uint8Array([size & 255, (size >> 8) & 255, (size >> 16) & 255, size >>> 24]), latin1("WEBP"), ...body];
}

/**
 * The file with its photo details replaced by `tiff` (none if null): EXIF, XMP and IPTC are
 * removed and every other byte, including the picture and its colour profile, is kept.
 */
export function setExif(file: Bytes, format: "jpeg" | "png" | "webp", tiff: Bytes | null): Blob {
  const parts = format === "jpeg" ? jpeg(file, tiff) : format === "png" ? png(file, tiff) : webp(file, tiff);
  return new Blob(parts, { type: `image/${format}` });
}
