/**
 * Picture quality measurement shared by the photo and video compressors.
 *
 * SSIM (Wang et al. 2004) on luma, with 8×8 box windows every 4 px. The sums for each window are
 * built from 4×4-pixel cells, so every pixel is read once and a 12-megapixel photo takes a fraction
 * of a second. Luma uses BT.601 weights.
 *
 * With `chroma`, colour is checked as well, at half resolution (each aligned 2×2 block averaged),
 * which is about as much colour detail as the eye resolves. Halving also forgives 4:2:0 chroma
 * subsampling, which every JPEG and WebP encoder in browsers applies and which is invisible in
 * photos, while still catching blotchy or bleeding colour.
 *
 * Pure functions with no DOM access, so the photo worker can use them.
 */

const C1 = (0.01 * 255) ** 2;
const C2 = (0.03 * 255) ** 2;
/** Pixels in a window. */
const N = 64;

export interface SsimOptions {
  /** Also compare colour (Cb and Cr) at half resolution. */
  chroma?: boolean;
  /** Composite both images over mid-grey first, so transparency errors count and colour hidden under full transparency does not. */
  alpha?: boolean;
}

/** Running totals for one comparison, fed one region at a time by `ssimInto`. */
export interface SsimTotals {
  /** Luma window scores. */
  sum: number;
  count: number;
  /** Mean luma score of each 32×32-pixel area (8×8 windows), for the "lowest areas" figure. */
  areas: number[];
  /** The same for colour, when compared. */
  colorAreas: number[];
  /** Every pixel matched exactly. Fully transparent pixels match whatever colour they hold. */
  identical: boolean;
}

export const ssimTotals = (): SsimTotals => ({ sum: 0, count: 0, areas: [], colorAreas: [], identical: true });

function samePixels(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && a[i + 3] === b[i + 3]) continue;
    if (a[i + 3] === 0 && b[i + 3] === 0) continue;
    return false;
  }
  return true;
}

/** SSIM of one window from its sums (Σa, Σb, Σa², Σb², Σab over N samples). */
function windowScore(sa: number, sb: number, saa: number, sbb: number, sab: number) {
  const ma = sa / N, mb = sb / N;
  const va = saa / N - ma * ma, vb = sbb / N - mb * mb, cov = sab / N - ma * mb;
  return ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
}

/**
 * Adds the windows of one region to `t`. `a` and `b` are equally sized RGBA pixels, `w` wide and
 * `h` tall. To cover a large image in strips without missing or repeating a window, start each
 * strip on a multiple of 4 rows and let it overlap the next by 4 rows. Strips that start on a
 * multiple of 32 rows keep the 32-pixel areas aligned.
 */
export function ssimInto(t: SsimTotals, a: Uint8ClampedArray, b: Uint8ClampedArray, w: number, h: number, opts: SsimOptions = {}) {
  if (t.identical) t.identical = samePixels(a, b);
  const chroma = !!opts.chroma, alpha = !!opts.alpha;
  const M = chroma ? 15 : 5; // per plane: Σa, Σb, Σa², Σb², Σab, for luma then Cb and Cr
  const cw = w >> 2, ch = h >> 2;
  if (cw < 2 || ch < 2) return;
  let prev = new Float64Array(cw * M);
  let cur = new Float64Array(cw * M);
  const areaCols = Math.ceil((cw - 1) / 8);
  const lumaArea = new Float64Array(areaCols);
  const colorArea = new Float64Array(areaCols);
  const areaCount = new Uint8Array(areaCols);

  for (let cy = 0; cy < ch; cy++) {
    cur.fill(0);
    // A cell is read as four 2×2 blocks: luma per pixel, colour per block.
    for (let by = 0; by < 4; by += 2) {
      const row0 = (cy * 4 + by) * w * 4, row1 = row0 + w * 4;
      for (let cx = 0; cx < cw; cx++) {
        const o = cx * M;
        for (let bx = 0; bx < 4; bx += 2) {
          let ua = 0, ub = 0, va = 0, vb = 0;
          for (let k = 0; k < 4; k++) {
            const j = (k < 2 ? row0 : row1) + (cx * 4 + bx + (k & 1)) * 4;
            let ra = a[j], ga = a[j + 1], ba = a[j + 2];
            let rb = b[j], gb = b[j + 1], bb = b[j + 2];
            if (alpha) {
              const fa = a[j + 3] / 255, fb = b[j + 3] / 255;
              const greyA = 128 * (1 - fa), greyB = 128 * (1 - fb);
              ra = ra * fa + greyA; ga = ga * fa + greyA; ba = ba * fa + greyA;
              rb = rb * fb + greyB; gb = gb * fb + greyB; bb = bb * fb + greyB;
            }
            const ya = 0.299 * ra + 0.587 * ga + 0.114 * ba;
            const yb = 0.299 * rb + 0.587 * gb + 0.114 * bb;
            cur[o] += ya; cur[o + 1] += yb; cur[o + 2] += ya * ya; cur[o + 3] += yb * yb; cur[o + 4] += ya * yb;
            if (chroma) {
              ua += -0.168736 * ra - 0.331264 * ga + 0.5 * ba;
              ub += -0.168736 * rb - 0.331264 * gb + 0.5 * bb;
              va += 0.5 * ra - 0.418688 * ga - 0.081312 * ba;
              vb += 0.5 * rb - 0.418688 * gb - 0.081312 * bb;
            }
          }
          if (chroma) {
            // The block's average stands for its 4 pixels, so it is counted 4 times.
            ua = 128 + ua / 4; ub = 128 + ub / 4; va = 128 + va / 4; vb = 128 + vb / 4;
            cur[o + 5] += 4 * ua; cur[o + 6] += 4 * ub; cur[o + 7] += 4 * ua * ua; cur[o + 8] += 4 * ub * ub; cur[o + 9] += 4 * ua * ub;
            cur[o + 10] += 4 * va; cur[o + 11] += 4 * vb; cur[o + 12] += 4 * va * va; cur[o + 13] += 4 * vb * vb; cur[o + 14] += 4 * va * vb;
          }
        }
      }
    }
    if (cy > 0) {
      // Windows whose top row is in cell row cy - 1: each one covers 2×2 cells.
      for (let cx = 0; cx + 1 < cw; cx++) {
        const p = cx * M, q = p + M;
        const sum = (i: number) => prev[p + i] + prev[q + i] + cur[p + i] + cur[q + i];
        const luma = windowScore(sum(0), sum(1), sum(2), sum(3), sum(4));
        t.sum += luma;
        t.count++;
        lumaArea[cx >> 3] += luma;
        if (chroma) colorArea[cx >> 3] += (windowScore(sum(5), sum(6), sum(7), sum(8), sum(9)) + windowScore(sum(10), sum(11), sum(12), sum(13), sum(14))) / 2;
        areaCount[cx >> 3]++;
      }
      // Close a row of 32-pixel areas every 8 window rows, and at the bottom edge.
      if (((cy - 1) & 7) === 7 || cy === ch - 1) {
        for (let i = 0; i < areaCols; i++) {
          if (areaCount[i] >= 16) {
            t.areas.push(lumaArea[i] / areaCount[i]);
            if (chroma) t.colorAreas.push(colorArea[i] / areaCount[i]);
          }
          lumaArea[i] = 0;
          colorArea[i] = 0;
          areaCount[i] = 0;
        }
      }
    }
    [prev, cur] = [cur, prev];
  }
}

/** The score below which the worst 5% of areas fall. */
function lowest5(areas: number[], fallback: number) {
  if (!areas.length) return fallback;
  const sorted = Float64Array.from(areas).sort();
  return sorted[Math.floor(0.05 * (sorted.length - 1))];
}

/** Mean luma score, the luma score of the worst 5% of 32-pixel areas, and the same for colour. */
export function summarize(t: SsimTotals): { mean: number; low: number; colorLow: number } {
  const mean = t.count ? t.sum / t.count : 1;
  return { mean, low: lowest5(t.areas, mean), colorLow: lowest5(t.colorAreas, 1) };
}

/** Mean luma SSIM of two equally sized RGBA images. */
export function ssim(a: Uint8ClampedArray, b: Uint8ClampedArray, w: number, h: number): number {
  const t = ssimTotals();
  ssimInto(t, a, b, w, h);
  return t.count ? t.sum / t.count : 1;
}

/** Plain-language reading of an SSIM score. A rule of thumb, not a guarantee: the comparison view is the final judge. */
export function verdict(score: number): { label: string; tone: "good" | "warn" | "bad" } {
  if (score >= 0.98) return { label: "No visible difference expected", tone: "good" };
  if (score >= 0.95) return { label: "Very close: differences only up close", tone: "good" };
  if (score >= 0.9) return { label: "Some softening visible up close", tone: "warn" };
  return { label: "Visible quality loss", tone: "bad" };
}
