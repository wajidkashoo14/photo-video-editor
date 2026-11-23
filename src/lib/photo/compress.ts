/**
 * Photo compression: settings, goals and result types shared by the page and the worker
 * (compress.worker.ts), which does the work. Nothing here touches the DOM.
 */
import type { ImageInfo, SourceFormat } from "./format";

export type PhotoGoal = "lossless" | "balanced" | "smallest" | "size";
export type PhotoFormat = "jpeg" | "webp" | "png" | "avif";

export interface PhotoSettings {
  goal: PhotoGoal;
  /** Size limit for the "size" goal, in kB of 1,000 bytes. */
  targetKB: number;
  /** null keeps the original's format (BMP becomes PNG). */
  format: PhotoFormat | null;
  /** Longest edge of the result in pixels; null keeps the original size. Never upscales. */
  maxEdge: number | null;
}

export const DEFAULT_PHOTO_SETTINGS: PhotoSettings = { goal: "lossless", targetKB: 500, format: null, maxEdge: null };

export const PHOTO_GOALS: { id: PhotoGoal; label: string; desc: string }[] = [
  { id: "lossless", label: "Visually lossless", desc: "No visible difference. Big savings on phone and camera photos." },
  { id: "balanced", label: "Balanced", desc: "Smaller. Slight softening if you look closely at 100%." },
  { id: "smallest", label: "Smallest", desc: "Smallest file at the same size. Some visible loss up close." },
  { id: "size", label: "Target size", desc: "Fit under a limit, for example for an upload form or email." },
];

/**
 * What each goal must reach, in SSIM: on luma, the average over the picture and the score of the
 * worst 5% of 32-pixel areas, so a damaged patch can't hide behind a good average; on colour, the
 * worst 5% of areas at half resolution. `floor` is the lowest encoder quality (×100) the goal
 * uses, because SSIM barely registers faint banding in smooth gradients. The quality search picks
 * the smallest file that meets all four. Calibrated on real photos: see DEVELOPMENT_PROGRESS.md.
 */
export const GOAL_TARGETS: Record<Exclude<PhotoGoal, "size">, { mean: number; low: number; color: number; floor: number }> = {
  lossless: { mean: 0.985, low: 0.95, color: 0.85, floor: 80 },
  balanced: { mean: 0.97, low: 0.92, color: 0.8, floor: 65 },
  smallest: { mean: 0.95, low: 0.88, color: 0.75, floor: 45 },
};

export const PHOTO_FORMATS: { id: PhotoFormat; label: string; mime: string; ext: string; lossy: boolean; note: string }[] = [
  { id: "jpeg", label: "JPEG", mime: "image/jpeg", ext: "jpg", lossy: true, note: "Opens everywhere. No transparency: transparent areas become white." },
  { id: "webp", label: "WebP", mime: "image/webp", ext: "webp", lossy: true, note: "Usually a quarter to a third smaller than JPEG at the same quality, and keeps transparency. Opens in current browsers and most apps." },
  { id: "png", label: "PNG", mime: "image/png", ext: "png", lossy: false, note: "Lossless. For screenshots and graphics; much larger than JPEG or WebP for photos." },
  { id: "avif", label: "AVIF", mime: "image/avif", ext: "avif", lossy: true, note: "Smallest at the same quality. Slower to encode; opens in current browsers." },
];

export const formatSpec = (f: PhotoFormat) => PHOTO_FORMATS.find((x) => x.id === f)!;

/** Largest picture accepted, in pixels: two full copies are held in memory while working. */
export const MAX_PIXELS = 64_000_000;

export const HEIC_HELP = "HEIC photos can't be opened in this browser. Convert them to JPEG first; on an iPhone, Settings → Camera → Formats → Most Compatible saves new photos as JPEG.";

/** Why a file can't be compressed here, judged from its header, or null if it can. */
export function unsupportedReason(info: ImageInfo): string | null {
  if (!info.format) return "This file is not an image this tool can read. Use JPEG, PNG, WebP, AVIF or BMP.";
  if (info.format === "heic") return HEIC_HELP;
  if (info.format === "gif") return "GIF isn't supported: GIFs are usually animated, and only the first frame would be kept.";
  if (info.animated) return "Animated images aren't supported: only the first frame would be kept.";
  const px = (info.width ?? 0) * (info.height ?? 0);
  if (px > MAX_PIXELS) return `This photo has ${Math.round(px / 1e6)} megapixels; the limit is ${MAX_PIXELS / 1e6}.`;
  return null;
}

/** The format a result is written in. "Same as original" maps formats this tool cannot write to the nearest one it can. */
export function outputFormat(source: SourceFormat, choice: PhotoFormat | null): PhotoFormat {
  if (choice) return choice;
  return source === "jpeg" || source === "heic" ? "jpeg" : source === "webp" ? "webp" : source === "avif" ? "avif" : "png";
}

export interface PhotoJob {
  id: string;
  file: Blob;
  settings: PhotoSettings;
}

export interface PhotoResult {
  blob: Blob;
  format: PhotoFormat;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  /** Encoder quality from 0 to 1, or null for a lossless encode. */
  quality: number | null;
  /** Every pixel of the result matches the original (after any resize). */
  identical: boolean;
  /** Measured against the original over the whole picture. */
  ssim: { mean: number; low: number };
  /** The size goal could not be met even at the lowest quality and size tried. */
  overTarget: boolean;
  /**
   * The picture has small coloured details, such as coloured text or thin lines, and this result
   * shows them paler: JPEG and lossy WebP keep colour at half resolution, which SSIM barely registers.
   */
  fineColour: boolean;
  /** Things the user should know about this result, as short sentences. */
  notes: string[];
  seconds: number;
}

export type PhotoReply = { id: string } & (
  | { type: "progress"; stage: string; fraction: number }
  | { type: "done"; result: PhotoResult }
  | { type: "kept"; reason: string }
  | { type: "error"; message: string }
);
