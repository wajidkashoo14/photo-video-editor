/**
 * HEIC/HEIF decoding for the photo worker. Only Safari opens HEIC, so the picture is decoded with
 * libheif (LGPL-3.0, compiled to WebAssembly, loaded only when a HEIC file arrives), then handed to
 * the browser with its colour description, so it is colour-managed like any other image:
 *
 * - sRGB and Display P3 (iPhones, most phones): as ImageData in that colour space.
 * - Any other ICC profile or code points, including HDR (PQ, HLG): as an uncompressed PNG carrying
 *   the profile (iCCP) or code points (cICP). The browser converts it, and tone-maps HDR to
 *   standard range, as when it shows such an image.
 */
import { adler32, latin1, pngChunk, u32be } from "./bytes";
import { describeProfile, type ImageInfo } from "./format";

export interface Decoded {
  data: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
  alpha: boolean;
}

/** Decodes the primary picture of a HEIC/HEIF file to 8-bit RGBA, in the file's own colour space. */
export async function decodeHeic(bytes: Uint8Array, maxPixels: number): Promise<Decoded> {
  const { default: factory } = await import("libheif-js/libheif-wasm/libheif-bundle.mjs");
  // A fresh instance for each photo: its memory grows to several hundred MB for a large photo and
  // can't shrink, so it is dropped (and reclaimed) with the instance once the pixels are copied out.
  const images = new (factory().HeifDecoder)().decode(bytes);
  try {
    const image = images.find((i) => i.is_primary()) ?? images[0];
    if (!image) throw new Error("This HEIC file could not be read. It may be damaged, or hold no photo.");
    const width = image.get_width(), height = image.get_height();
    if (width * height > maxPixels) throw new Error(`This photo has ${Math.round((width * height) / 1e6)} megapixels; the limit is ${maxPixels / 1e6}.`);
    const data = new Uint8ClampedArray(width * height * 4);
    const ok = await new Promise<boolean>((done) => image.display({ data, width, height }, (r) => done(!!r)));
    if (!ok) throw new Error("This HEIC photo could not be decoded. It may be damaged, or use a variant that isn't supported.");
    const alpha = image.has_alpha_channel();
    if (alpha && image.is_premultiplied_alpha()) {
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a && a < 255) for (let c = 0; c < 3; c++) data[i + c] = (data[i + c] * 255) / a;
      }
    }
    return { data, width, height, alpha };
  } finally {
    for (const i of images) i.free();
  }
}

/** The canvas colour space that holds the decoded values as they are, or null if the browser must convert them. */
function directSpace(info: ImageInfo): PredefinedColorSpace | null {
  if (info.icc) {
    const p = describeProfile(info.icc);
    if (p.space !== "rgb" || info.hdr) return null;
    return !p.wide ? "srgb" : p.p3 ? "display-p3" : null;
  }
  if (info.cicp) {
    if (info.hdr) return null;
    const p = info.cicp.primaries;
    return p === 1 || p === 2 ? "srgb" : p === 12 ? "display-p3" : null; // BT.709 or unspecified; Display P3
  }
  return "srgb";
}

/** Uncompressed (stored) deflate blocks hold at most this many bytes. */
const STORED = 65535;

/**
 * The pixels as a PNG that carries the photo's colour description. The data is stored without
 * compression, which is quick to write and to read: the file only lives until it is decoded.
 */
function taggedPng(d: Decoded, info: ImageInfo): Blob {
  const { data, width, height, alpha } = d;
  const channels = alpha ? 4 : 3, stride = width * channels + 1; // each row starts with its filter type, 0
  const head = new Uint8Array(13);
  head.set(u32be(width), 0);
  head.set(u32be(height), 4);
  head[8] = 8;
  head[9] = alpha ? 6 : 2;
  const parts: Uint8Array<ArrayBuffer>[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), ...pngChunk("IHDR", head)];
  if (info.icc) {
    // iCCP: a name, a compression method (0), then the profile as a zlib stream (here, stored blocks).
    parts.push(...pngChunk("iCCP", new Uint8Array([...latin1("ICC profile\0\0"), ...zlib(info.icc, true, true)])));
  } else if (info.cicp) {
    const transfer = info.cicp.transfer === 2 ? 13 : info.cicp.transfer; // unspecified: the sRGB curve
    parts.push(...pngChunk("cICP", new Uint8Array([info.cicp.primaries, transfer, 0, 1]))); // RGB, full range
  }
  // About 4 MB of rows per IDAT chunk; the zlib stream runs on across chunks.
  const band = Math.max(1, Math.floor((4 << 20) / stride));
  let sums = 1;
  for (let y = 0; y < height; y += band) {
    const rows = Math.min(band, height - y);
    const raw = new Uint8Array(rows * stride);
    for (let r = 0; r < rows; r++) {
      const src = (y + r) * width * 4, dst = r * stride + 1;
      if (alpha) raw.set(data.subarray(src, src + width * 4), dst);
      else for (let x = 0, s = src, o = dst; x < width; x++, s += 4, o += 3) {
        raw[o] = data[s];
        raw[o + 1] = data[s + 1];
        raw[o + 2] = data[s + 2];
      }
    }
    sums = adler32(raw, sums);
    const last = y + rows >= height;
    const z = zlib(raw, y === 0, last);
    if (last) z.set(u32be(sums), z.length - 4);
    parts.push(...pngChunk("IDAT", z));
  }
  parts.push(...pngChunk("IEND", new Uint8Array(0)));
  return new Blob(parts, { type: "image/png" });
}

/**
 * Part of a zlib stream made of stored deflate blocks: the 2-byte header when `first`, and room for
 * the Adler-32 checksum when `last` (filled here for a single-part stream, by the caller otherwise).
 */
function zlib(raw: Uint8Array, first: boolean, last: boolean) {
  const blocks = Math.max(1, Math.ceil(raw.length / STORED));
  const z = new Uint8Array((first ? 2 : 0) + raw.length + blocks * 5 + (last ? 4 : 0));
  let o = 0;
  if (first) {
    z[0] = 0x78;
    z[1] = 0x01;
    o = 2;
  }
  for (let k = 0; k < blocks; k++) {
    const part = raw.subarray(k * STORED, (k + 1) * STORED);
    z[o] = last && k === blocks - 1 ? 1 : 0; // the final block of the stream
    z[o + 1] = part.length & 255;
    z[o + 2] = part.length >> 8;
    z[o + 3] = ~part.length & 255;
    z[o + 4] = (~part.length >> 8) & 255;
    z.set(part, o + 5);
    o += 5 + part.length;
  }
  if (first && last) z.set(u32be(adler32(raw)), o);
  return z;
}

/**
 * Decodes a HEIC file into a bitmap, ready to draw into a canvas. With `converts`, the browser
 * still has to apply the colour description, which it does when the drawn pixels are first read:
 * for HDR, its tone mapping takes longer than the rest of the work (about 30 s for 45 megapixels).
 */
export async function heicBitmap(bytes: Uint8Array, info: ImageInfo, maxPixels: number): Promise<{ bitmap: ImageBitmap; converts: boolean }> {
  const decoded = await decodeHeic(bytes, maxPixels);
  const space = directSpace(info);
  if (space) return { bitmap: await createImageBitmap(new ImageData(decoded.data, decoded.width, decoded.height, { colorSpace: space })), converts: false };
  const png = taggedPng(decoded, info);
  try {
    return { bitmap: await createImageBitmap(png, { colorSpaceConversion: "default" }), converts: true };
  } catch {
    throw new Error("This HEIC photo's colour profile couldn't be applied by this browser.");
  }
}
