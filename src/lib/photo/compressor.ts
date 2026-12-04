/**
 * Page side of photo compression and conversion: the work runs in a worker (compress.worker.ts),
 * one photo at a time, so the page stays responsive during a batch.
 */
import { uid } from "@/lib/utils";
import { unsupportedReason, type PhotoJob, type PhotoReply, type PhotoResult, type PhotoSettings } from "./compress";
import { inspectImage, type ImageInfo } from "./format";

export type PhotoOutcome = { type: "done"; result: PhotoResult } | { type: "kept"; reason: string };

let worker: Worker | null = null;

/** Compresses or converts one photo. Aborting stops the worker at once; the next call starts a fresh one. */
export function compressPhoto(file: Blob, settings: PhotoSettings, onProgress: (stage: string, f: number) => void, signal: AbortSignal): Promise<PhotoOutcome> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("Cancelled", "AbortError"));
    const w = (worker ??= new Worker(new URL("./compress.worker.ts", import.meta.url)));
    const id = uid();
    const detach = () => {
      w.removeEventListener("message", onMessage);
      w.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const kill = () => {
      w.terminate();
      if (worker === w) worker = null;
    };
    const onMessage = (e: MessageEvent<PhotoReply>) => {
      const r = e.data;
      if (r.id !== id) return;
      if (r.type === "progress") return onProgress(r.stage, r.fraction);
      detach();
      if (r.type === "done") resolve({ type: "done", result: r.result });
      else if (r.type === "kept") resolve({ type: "kept", reason: r.reason });
      else reject(new Error(r.message));
    };
    // The worker failed to load, or died (for example out of memory): it is not trusted with another photo.
    const onError = (e: ErrorEvent) => {
      detach();
      kill();
      reject(new Error(e.message || "The compression engine stopped unexpectedly."));
    };
    const onAbort = () => {
      detach();
      kill();
      reject(new DOMException("Cancelled", "AbortError"));
    };
    w.addEventListener("message", onMessage);
    w.addEventListener("error", onError);
    signal.addEventListener("abort", onAbort);
    w.postMessage({ id, file, settings } satisfies PhotoJob);
  });
}

/** Whether this browser can write AVIF from a canvas (Chrome can read AVIF but not write it). */
export async function canWriteAvif() {
  try {
    const c = new OffscreenCanvas(2, 2);
    c.getContext("2d");
    return (await c.convertToBlob({ type: "image/avif" })).type === "image/avif";
  } catch {
    return false;
  }
}

/**
 * Header details and a small thumbnail for the list. Throws a readable error for files that can't
 * be used. The browser can't show HEIC, so a HEIC photo gets its thumbnail once it is converted.
 */
export async function previewPhoto(file: Blob, allowHeic: boolean): Promise<{ info: ImageInfo; thumb: string | null }> {
  const info = await inspectImage(new Uint8Array(await file.slice(0, 1 << 20).arrayBuffer()));
  const unsupported = unsupportedReason(info, allowHeic);
  if (unsupported) throw new Error(unsupported);
  return { info, thumb: info.format === "heic" ? null : await thumbnail(file, info) };
}

/** A small preview of an image the browser can open, as a data URL. */
export async function thumbnail(file: Blob, info?: Pick<ImageInfo, "width" | "height">): Promise<string> {
  const BOX = 160;
  const opts: ImageBitmapOptions = { imageOrientation: "from-image", resizeQuality: "medium" };
  // Only one side is given, so the browser keeps the proportions whichever way it applies rotation.
  if (info?.width && info.height) {
    if (info.width >= info.height) opts.resizeWidth = Math.min(info.width, BOX);
    else opts.resizeHeight = Math.min(info.height, BOX);
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, opts);
  } catch {
    throw new Error("This image could not be opened. It may be damaged, or use a variant this browser can't read.");
  }
  const k = Math.min(1, BOX / Math.max(bitmap.width, bitmap.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(bitmap.width * k));
  c.height = Math.max(1, Math.round(bitmap.height * k));
  c.getContext("2d")!.drawImage(bitmap, 0, 0, c.width, c.height);
  bitmap.close();
  return c.toDataURL("image/webp", 0.8);
}
