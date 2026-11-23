/**
 * Photo compression engine. A classic worker: Turbopack loads worker chunks with importScripts,
 * so `{ type: "module" }` would break it.
 *
 * 1. Read the header: the real format, colour profile and metadata.
 * 2. Decode with the browser's colour management into a canvas in sRGB, or in Display P3 when the
 *    profile is wider, so wide-gamut colours survive. EXIF rotation is applied to the pixels.
 * 3. Find the lowest encoder quality that meets the goal (SSIM on luma and colour), searching on
 *    the whole picture when it is small, or on 16 tiles that span its detail range when it is large.
 * 4. Encode the whole picture and measure it against the original, raising the quality while it
 *    falls short. With a size limit, lower the quality, then the size, until the file fits.
 *
 * JPEG and lossy WebP keep one colour per 2×2 pixels, which turns small coloured text and thin
 * lines paler while SSIM barely moves. Pictures with such detail are found in step 2 and, as WebP
 * with no visible loss allowed, saved without loss; otherwise the result carries a warning.
 */
import { ssimInto, ssimTotals, summarize, type SsimOptions } from "@/lib/quality";
import { GOAL_TARGETS, MAX_PIXELS, formatSpec, outputFormat, unsupportedReason, type PhotoJob, type PhotoReply, type PhotoResult, type PhotoSettings } from "./compress";
import { FORMAT_NAMES, describeProfile, inspectImage } from "./format";

type Ctx = OffscreenCanvasRenderingContext2D;
type Space = PredefinedColorSpace;
interface Rect { x: number; y: number; w: number; h: number }
interface Score { mean: number; low: number; colorLow: number }
interface Report extends Score { identical: boolean }

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<PhotoJob>) => void) | null;
  postMessage(message: PhotoReply): void;
};

/** Edge of a sample tile, and the height of a strip read by the full check. */
const TILE = 256;
const STRIP = 256;
/** Highest encoder quality (×100) used. Above it files grow fast for no visible gain. */
const Q_MAX = 95;
/** Lowest quality used to meet a size limit: below it a smaller picture looks better than more compression. */
const Q_FLOOR = 50;
/** Pictures up to this many pixels are searched whole; larger ones on sample tiles. */
const WHOLE = 1_600_000;
/**
 * Small coloured details (see colourDetail): a 2×2 block is sharp when its pixels' colour differs
 * from the block's average by more than SHARP_BLOCK on average; an area is sharp when at least
 * SHARP_AREA of its blocks are; a picture has fine colour when at least FINE_PICTURE of its areas
 * are sharp. Screenshots and charts reach 15%, a text page with some coloured links 5%, photos at
 * most 0.7% (even scaled down) and a large logo 0.2%: see DEVELOPMENT_PROGRESS.md.
 */
const SHARP_BLOCK = 32;
const SHARP_AREA = 0.05;
const FINE_PICTURE = 0.03;

/** The original was kept on purpose; the message says why. */
class Kept extends Error {}

scope.onmessage = async ({ data: job }) => {
  const started = performance.now();
  let reached = 0;
  const say = (stage: string, fraction: number) => {
    reached = Math.max(reached, Math.min(1, fraction)); // progress never runs backwards
    scope.postMessage({ id: job.id, type: "progress", stage, fraction: reached });
  };
  try {
    const result = await compress(job.file, job.settings, say);
    scope.postMessage({ id: job.id, type: "done", result: { ...result, seconds: (performance.now() - started) / 1000 } });
  } catch (e) {
    if (e instanceof Kept) {
      scope.postMessage({ id: job.id, type: "kept", reason: e.message });
      return;
    }
    const text = e instanceof Error ? e.message : "";
    const memory = e instanceof RangeError || /alloc|memory/i.test(text);
    scope.postMessage({
      id: job.id,
      type: "error",
      message: memory ? "This photo is too large for the memory this browser can use. Close other tabs, or choose a smaller size." : text || "This photo could not be compressed.",
    });
  }
};

function canvas(w: number, h: number, space: Space, opaque: boolean): Ctx {
  const ctx = new OffscreenCanvas(w, h).getContext("2d", { colorSpace: space, alpha: !opaque, willReadFrequently: true });
  if (!ctx) throw new Error("This browser could not create a canvas this large.");
  return ctx;
}

/** Frees a canvas's pixels now rather than at the next garbage collection. */
function release(ctx: Ctx | null) {
  if (!ctx) return;
  ctx.canvas.width = 0;
  ctx.canvas.height = 0;
}

let p3: boolean | null = null;
/** Whether canvases here can hold Display P3 colours. */
function p3Supported() {
  if (p3 === null) {
    try {
      const ctx = new OffscreenCanvas(1, 1).getContext("2d", { colorSpace: "display-p3" });
      p3 = ctx?.getImageData(0, 0, 1, 1).colorSpace === "display-p3";
    } catch {
      p3 = false;
    }
  }
  return p3;
}

let avif: Promise<boolean> | null = null;
function avifSupported() {
  if (!avif) {
    const c = new OffscreenCanvas(2, 2);
    c.getContext("2d");
    avif = c.convertToBlob({ type: "image/avif" }).then((b) => b.type === "image/avif", () => false);
  }
  return avif;
}

/** Draws the decoded picture at w×h. `matte` fills transparent areas with white first. */
function paint(bitmap: ImageBitmap, w: number, h: number, space: Space, opaque: boolean, matte: boolean): Ctx {
  const ctx = canvas(w, h, space, opaque);
  if (matte) {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
  }
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, w, h);
  return ctx;
}

async function encode(ctx: Ctx, mime: string, quality?: number) {
  const blob = await ctx.canvas.convertToBlob(quality === undefined ? { type: mime } : { type: mime, quality: quality / 100 });
  if (blob.type !== mime) throw new Error(`This browser can't write ${mime.slice(6).toUpperCase()} files.`);
  return blob;
}

type Goal = (typeof GOAL_TARGETS)[keyof typeof GOAL_TARGETS];
const passes = (s: Score, g: Goal) => s.mean >= g.mean && s.low >= g.low && s.colorLow >= g.color;

/** Blue- and red-difference colour of pixel i (BT.601, 0 for grey), scaled by its opacity so that transparency reads as grey. */
const cbAt = (d: Uint8ClampedArray, i: number) => (-0.168736 * d[i] - 0.331264 * d[i + 1] + 0.5 * d[i + 2]) * (d[i + 3] / 255);
const crAt = (d: Uint8ClampedArray, i: number) => (0.5 * d[i] - 0.418688 * d[i + 1] - 0.081312 * d[i + 2]) * (d[i + 3] / 255);

/**
 * Counts the 32-pixel areas of a strip, and the sharp ones among them: areas where enough 2×2
 * blocks hold colour that differs pixel to pixel (see SHARP_BLOCK). JPEG and lossy WebP keep one
 * colour per 2×2 block, its average, so such detail turns paler. Coloured text and thin coloured
 * lines on a plain background are full of it; in photos, colour changes too gradually.
 */
function colourDetail(d: Uint8ClampedArray, w: number, rows: number, tally: { areas: number; sharp: number }) {
  const cols = Math.ceil(w / 32), bands = Math.ceil(rows / 32);
  const blocks = new Uint16Array(cols * bands), sharp = new Uint16Array(cols * bands);
  for (let y = 0; y + 1 < rows; y += 2) {
    const band = (y >> 5) * cols;
    for (let x = 0; x + 1 < w; x += 2) {
      const a = (y * w + x) * 4, b = a + 4, c = a + w * 4, e = c + 4;
      const u0 = cbAt(d, a), u1 = cbAt(d, b), u2 = cbAt(d, c), u3 = cbAt(d, e);
      const v0 = crAt(d, a), v1 = crAt(d, b), v2 = crAt(d, c), v3 = crAt(d, e);
      const mu = (u0 + u1 + u2 + u3) / 4, mv = (v0 + v1 + v2 + v3) / 4;
      const diff = Math.abs(u0 - mu) + Math.abs(u1 - mu) + Math.abs(u2 - mu) + Math.abs(u3 - mu) + Math.abs(v0 - mv) + Math.abs(v1 - mv) + Math.abs(v2 - mv) + Math.abs(v3 - mv);
      const k = band + (x >> 5);
      blocks[k]++;
      if (diff > 4 * SHARP_BLOCK) sharp[k]++;
    }
  }
  for (let k = 0; k < blocks.length; k++) {
    if (blocks[k] < 64) continue; // slivers under 256 pixels at the edges
    tally.areas++;
    if (sharp[k] >= SHARP_AREA * blocks[k]) tally.sharp++;
  }
}

/**
 * One pass over the picture: whether any pixel is transparent; (for large pictures) 16 tiles
 * chosen evenly across the range of detail, from the busiest texture to the smoothest gradient,
 * so the search sees what compresses worst without being dominated by it (flat areas are skipped:
 * they compress perfectly and would flatter the score); and (with `wantColour`) whether the
 * picture has small coloured details that JPEG and lossy WebP would make paler.
 */
function analyse(ctx: Ctx, w: number, h: number, checkAlpha: boolean, wantTiles: boolean, wantColour: boolean) {
  const gx = Math.floor(w / TILE), gy = Math.floor(h / TILE);
  const energy = new Float64Array(gx * gy), spread = new Float64Array(gx * gy);
  const colour = { areas: 0, sharp: 0 };
  let transparent = false;
  for (let y0 = 0; y0 < h; y0 += TILE) {
    const ty = y0 / TILE;
    const tiles = wantTiles && ty < gy;
    if (!tiles && !wantColour && (!checkAlpha || transparent)) continue;
    const rows = Math.min(TILE, h - y0);
    const d = ctx.getImageData(0, y0, w, rows).data;
    if (wantColour) colourDetail(d, w, rows, colour);
    if (checkAlpha && !transparent) {
      for (let i = 3; i < d.length; i += 4) {
        if (d[i] !== 255) {
          transparent = true;
          break;
        }
      }
    }
    if (!tiles) continue;
    for (let tx = 0; tx < gx; tx++) {
      let e = 0, sum = 0, sq = 0, n = 0;
      for (let y = 0; y < TILE - 1; y += 2) {
        for (let x = tx * TILE, end = x + TILE - 1; x < end; x += 2) {
          const i = (y * w + x) * 4, r = i + 4, dn = i + w * 4;
          const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          e += Math.abs(l - (0.299 * d[r] + 0.587 * d[r + 1] + 0.114 * d[r + 2])) + Math.abs(l - (0.299 * d[dn] + 0.587 * d[dn + 1] + 0.114 * d[dn + 2]));
          sum += l;
          sq += l * l;
          n++;
        }
      }
      const k = ty * gx + tx, m = sum / n;
      energy[k] = e / n;
      spread[k] = Math.sqrt(Math.max(0, sq / n - m * m));
    }
  }
  let tiles: Rect[] | null = null;
  if (wantTiles) {
    const all = Array.from(energy.keys());
    const textured = all.filter((i) => spread[i] > 2);
    const pool = (textured.length >= 16 ? textured : all).sort((a, b) => energy[b] - energy[a]);
    const pick = new Set<number>();
    for (let k = 0; k < 16 && pool.length; k++) pick.add(pool[Math.round((k * (pool.length - 1)) / 15)]);
    tiles = [...pick].map((i) => ({ x: (i % gx) * TILE, y: Math.floor(i / gx) * TILE, w: TILE, h: TILE }));
    if (tiles.length < 4) tiles = null; // a long, thin picture: search it whole
  }
  const fineColour = colour.areas > 0 && colour.sharp >= FINE_PICTURE * colour.areas;
  return { transparent, tiles, fineColour };
}

/** What the quality search encodes: the whole picture, or a mosaic of sample tiles. */
interface Probe {
  ctx: Ctx;
  mosaic: boolean;
  rects: Rect[];
  refs: Uint8ClampedArray[];
  scratch: Ctx;
}

function makeProbe(src: Ctx, w: number, h: number, tiles: Rect[] | null, space: Space, opaque: boolean): Probe {
  let ctx = src, rects: Rect[] = [{ x: 0, y: 0, w, h }];
  if (tiles) {
    // Tiles sit on a 16-pixel grid, as JPEG and WebP blocks do, so each is encoded as in the full picture.
    const cols = 4;
    ctx = canvas(cols * TILE, Math.ceil(tiles.length / cols) * TILE, space, opaque);
    ctx.imageSmoothingEnabled = false;
    rects = tiles.map((t, i) => {
      const x = (i % cols) * TILE, y = Math.floor(i / cols) * TILE;
      ctx.drawImage(src.canvas, t.x, t.y, TILE, TILE, x, y, TILE, TILE);
      return { x, y, w: TILE, h: TILE };
    });
  }
  const refs = rects.map((r) => ctx.getImageData(r.x, r.y, r.w, r.h).data);
  const scratch = canvas(ctx.canvas.width, ctx.canvas.height, space, opaque);
  scratch.imageSmoothingEnabled = false;
  return { ctx, mosaic: !!tiles, rects, refs, scratch };
}

async function scoreProbe(p: Probe, mime: string, quality: number, opts: SsimOptions): Promise<Score> {
  const bitmap = await createImageBitmap(await encode(p.ctx, mime, quality));
  p.scratch.clearRect(0, 0, p.scratch.canvas.width, p.scratch.canvas.height);
  p.scratch.drawImage(bitmap, 0, 0);
  bitmap.close();
  const t = ssimTotals();
  p.rects.forEach((r, i) => ssimInto(t, p.refs[i], p.scratch.getImageData(r.x, r.y, r.w, r.h).data, r.w, r.h, opts));
  return summarize(t);
}

/** Lowest quality, from the goal's floor up, whose sample meets the goal, by bisection; the top of the range if none does. */
async function search(p: Probe, mime: string, goal: Goal, opts: SsimOptions, onStep: (f: number) => void) {
  let lo = goal.floor, hi = Q_MAX, best = Q_MAX, step = 0;
  const steps = Math.ceil(Math.log2(Q_MAX - goal.floor + 2));
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (passes(await scoreProbe(p, mime, mid, opts), goal)) {
      best = mid;
      hi = mid - 1;
    } else lo = mid + 1;
    onStep(++step / steps);
  }
  return best;
}

/** Compares an encoded file with the picture it came from, over every pixel, a strip at a time. */
async function measure(src: Ctx, blob: Blob, space: Space, opaque: boolean, opts: SsimOptions, onStep: (f: number) => void): Promise<Report> {
  const { width: w, height: h } = src.canvas;
  const bitmap = await createImageBitmap(blob);
  const scratch = canvas(w, Math.min(h, STRIP + 4), space, opaque);
  scratch.imageSmoothingEnabled = false;
  try {
    const t = ssimTotals();
    for (let y = 0; y < h; y += STRIP) {
      const rows = Math.min(STRIP + 4, h - y); // strips overlap by 4 rows so no window is missed
      const a = src.getImageData(0, y, w, rows).data;
      scratch.clearRect(0, 0, w, rows);
      scratch.drawImage(bitmap, 0, y, w, rows, 0, 0, w, rows);
      ssimInto(t, a, scratch.getImageData(0, 0, w, rows).data, w, rows, opts);
      onStep(Math.min(1, (y + STRIP) / h));
    }
    return { ...summarize(t), identical: t.identical };
  } finally {
    bitmap.close();
    release(scratch);
  }
}

async function compress(file: Blob, s: PhotoSettings, say: (stage: string, f: number) => void): Promise<Omit<PhotoResult, "seconds">> {
  say("Reading the file", 0);
  // Everything the header reader needs sits near the start of the file.
  const info = await inspectImage(new Uint8Array(await file.slice(0, 4 << 20).arrayBuffer()));
  const unsupported = unsupportedReason(info);
  if (unsupported || !info.format) throw new Error(unsupported ?? "This file can't be read.");

  const format = outputFormat(info.format, s.format);
  const spec = formatSpec(format);
  if (format === "avif" && !(await avifSupported())) {
    if (s.format) throw new Error("This browser can't write AVIF files. Choose WebP or JPEG.");
    throw new Kept("AVIF is already one of the most compact formats, and this browser can't write it, so the original was kept. To convert it, choose WebP or JPEG.");
  }
  const target = s.goal === "size" ? Math.max(1, s.targetKB) * 1000 : 0;
  const shrinks = !!s.maxEdge && (info.width === null || Math.max(info.width, info.height ?? 0) > s.maxEdge);
  if (target && file.size <= target && format === info.format && !shrinks) {
    throw new Kept(`Already under ${s.targetKB.toLocaleString("en")} kB, so the original was kept.`);
  }

  say("Decoding", 0.02);
  let bitmap: ImageBitmap | null;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image", colorSpaceConversion: "default" });
  } catch {
    throw new Error(`This ${FORMAT_NAMES[info.format]} file could not be decoded. It may be damaged, or use a variant this browser can't open.`);
  }
  const sw = bitmap.width, sh = bitmap.height;
  let ctx: Ctx | null = null;
  try {
    // The header was checked already; this catches formats whose size the header reader can't see.
    if (sw * sh > MAX_PIXELS) throw new Error(`This photo has ${Math.round((sw * sh) / 1e6)} megapixels; the limit is ${MAX_PIXELS / 1e6}.`);
    const profile = info.icc ? describeProfile(info.icc) : null;
    const space: Space = profile?.wide && p3Supported() ? "display-p3" : "srgb";
    let scale = s.maxEdge ? Math.min(1, s.maxEdge / Math.max(sw, sh)) : 1;
    const sized = (k: number) => ({ w: Math.max(1, Math.round(sw * k)), h: Math.max(1, Math.round(sh * k)) });
    let { w, h } = sized(scale);

    say("Analysing the picture", 0.05);
    ctx = paint(bitmap, w, h, space, !info.alpha, false);
    // JPEG and lossy WebP keep one colour per 2×2 pixels. (Opacity-scaled colour reads the same over
    // any grey or white background, so the check holds when JPEG later fills transparency with white.)
    const halfColour = format === "jpeg" || format === "webp";
    const { transparent, tiles, fineColour } = analyse(ctx, w, h, info.alpha, spec.lossy && w * h > WHOLE, halfColour);
    const matte = transparent && format === "jpeg";
    const opaque = !transparent || matte;
    if (info.alpha && opaque) {
      // No transparency in use (or JPEG, which has none): an opaque canvas saves an alpha channel in PNG.
      const next = paint(bitmap, w, h, space, true, matte);
      release(ctx);
      ctx = next;
    }
    if (!target) {
      bitmap.close(); // only a size limit can need a smaller copy later
      bitmap = null;
    }
    const opts: SsimOptions = { chroma: true, alpha: !opaque };
    const work = ctx;
    const check = (blob: Blob, from: number, to: number) => measure(work, blob, space, opaque, opts, (f) => say("Checking quality against the original", from + (to - from) * f));

    const notes: string[] = [];
    if (matte) notes.push("Transparent areas were filled with white: JPEG can't store transparency.");
    if (profile?.space === "cmyk") notes.push(`Converted from CMYK to RGB${space === "display-p3" ? " (Display P3)" : ""}.`);
    else if (space === "display-p3") notes.push(/p3/i.test(profile?.name ?? "") ? "Wide-gamut colours kept (Display P3)." : `Wide-gamut colours kept: converted from ${profile?.name ?? "the embedded profile"} to Display P3.`);
    else if (profile?.wide) notes.push("This browser can't keep wide-gamut colours here, so they were converted to sRGB.");
    if (info.bitDepth > 8) notes.push(`Saved at 8 bits per channel (the original has ${info.bitDepth}): the same on screen, with less room for heavy editing.`);
    if (info.metadata) notes.push("Camera details and location were removed.");

    let blob: Blob;
    let quality: number | null = null;
    let report: Report;
    let fitted = false;
    // Small coloured text and lines would look paler in lossy WebP, so where the goal is no visible
    // loss, save without loss: for pictures like these, lossless WebP is usually small anyway.
    let exact: Blob | null = null;
    if (format === "webp" && fineColour && (s.goal === "lossless" || s.goal === "size")) {
      say("Encoding without loss", 0.1);
      exact = await encode(ctx, spec.mime, 100);
    }
    if (exact && (!target || exact.size <= target)) {
      blob = exact;
      report = await check(blob, 0.5, 1);
      notes.push("Saved without loss: lossy WebP would make the small coloured text and lines paler.");
    } else if (!spec.lossy) {
      say("Encoding", 0.3);
      blob = await encode(ctx, spec.mime);
      // Lossless: a size limit can only be met with a smaller picture.
      for (let round = 0; target && blob.size > target && bitmap && round < 4; round++) {
        say("Resizing to fit the target", 0.4 + round * 0.08);
        scale *= Math.sqrt(target / blob.size) * 0.95;
        ({ w, h } = sized(scale));
        const next = paint(bitmap, w, h, space, opaque, matte);
        release(ctx);
        ctx = next;
        blob = await encode(ctx, spec.mime);
        fitted = true;
      }
      report = await measure(ctx, blob, space, opaque, opts, (f) => say("Checking quality against the original", 0.7 + 0.3 * f));
    } else {
      const goal = GOAL_TARGETS[s.goal === "size" ? "lossless" : s.goal];
      say("Finding the lowest quality that meets the goal", 0.1);
      const probe = makeProbe(ctx, w, h, tiles, space, opaque);
      let q: number;
      try {
        q = await search(probe, spec.mime, goal, opts, (f) => say("Finding the lowest quality that meets the goal", 0.1 + 0.45 * f));
      } finally {
        if (probe.mosaic) release(probe.ctx);
        release(probe.scratch);
      }
      say("Encoding", 0.56);
      blob = await encode(ctx, spec.mime, q);

      if (target && blob.size > target) {
        // Too big at the goal's quality: the highest quality that fits, down to a floor; then a smaller picture.
        const floor = Math.min(Q_FLOOR, q);
        let ceiling = q - 1; // q itself was just measured too big
        let floorSize = floor === q ? blob.size : 0;
        let fit: { blob: Blob; q: number } | null = null;
        for (let round = 0; round < 4 && !fit; round++) {
          if (round > 0) {
            if (!bitmap) break;
            if (!floorSize) floorSize = (await encode(ctx, spec.mime, floor)).size;
            scale *= Math.sqrt(target / floorSize) * 0.95;
            ({ w, h } = sized(scale));
            const next = paint(bitmap, w, h, space, opaque, matte);
            release(ctx);
            ctx = next;
            fitted = true;
            ceiling = q; // at the smaller size the goal's quality may fit
            floorSize = 0;
          }
          say("Fitting the target size", 0.6 + round * 0.05);
          for (let lo = floor, hi = ceiling; lo <= hi; ) {
            const mid = (lo + hi) >> 1;
            const b = await encode(ctx, spec.mime, mid);
            if (mid === floor) floorSize = b.size;
            if (b.size <= target) {
              fit = { blob: b, q: mid };
              lo = mid + 1;
            } else hi = mid - 1;
          }
        }
        if (fit) {
          blob = fit.blob;
          q = fit.q;
        } else {
          q = floor; // still over: the smallest file tried at the smallest size
          blob = await encode(ctx, spec.mime, q);
        }
        report = await measure(ctx, blob, space, opaque, opts, (f) => say("Checking quality against the original", 0.8 + 0.2 * f));
      } else {
        report = await check(blob, 0.6, 0.85);
        // The sample can miss a weak spot: raise the quality until the whole picture meets the goal.
        for (let tries = 0; !passes(report, goal) && q < Q_MAX && tries < 2; tries++) {
          q = Math.min(Q_MAX, q + 3);
          say("Raising the quality", 0.86);
          blob = await encode(ctx, spec.mime, q);
          report = await check(blob, 0.86, 0.95);
        }
      }
      quality = q;

      if (format === "webp" && info.lossless && !fitted) {
        // Graphics and screenshots are often smaller as lossless WebP, which keeps every pixel.
        say("Trying lossless WebP", 0.95);
        exact ??= await encode(ctx, spec.mime, 100);
        if (exact.size < blob.size && (!target || exact.size <= target)) {
          blob = exact;
          quality = null;
          report = await measure(ctx, blob, space, opaque, opts, (f) => say("Checking quality against the original", 0.95 + 0.05 * f));
        }
      }
      if (fineColour && quality !== null) {
        const why = `${format === "jpeg" ? "JPEG" : "Lossy WebP"} keeps colour at half resolution, so small coloured text and thin lines look paler.`;
        const fix = exact && target
          ? `Without loss this picture needs ${Math.ceil(exact.size / 1000).toLocaleString("en")} kB.`
          : format === "jpeg" ? "To keep them exact, choose PNG, or WebP with Visually lossless." : "To keep them exact, choose Visually lossless.";
        notes.push(`${why} ${fix}`);
      }
    }

    if (w !== sw || h !== sh) notes.unshift(`Resized from ${sw}×${sh}${fitted ? " to fit the target" : ""}.`);
    say("Done", 1);
    return {
      blob,
      format,
      width: w,
      height: h,
      sourceWidth: sw,
      sourceHeight: sh,
      quality: quality === null ? null : quality / 100,
      identical: report.identical,
      ssim: { mean: report.mean, low: report.low },
      overTarget: !!target && blob.size > target,
      fineColour: fineColour && quality !== null,
      notes,
    };
  } finally {
    bitmap?.close();
    release(ctx);
  }
}
