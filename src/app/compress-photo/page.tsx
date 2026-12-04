"use client";

import { ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { PhotoBatchPage, kb, usePhotoBatch, type Settle } from "@/components/photo/PhotoBatch";
import { Button, Field, NumberInput, Select } from "@/components/ui";
import { IMAGE_TYPES } from "@/config/app";
import { DEFAULT_PHOTO_SETTINGS, PHOTO_FORMATS, PHOTO_GOALS, formatSpec, type PhotoFormat, type PhotoResult, type PhotoSettings } from "@/lib/photo/compress";
import { canWriteAvif } from "@/lib/photo/compressor";
import type { ImageInfo } from "@/lib/photo/format";
import { cn, formatBytes, safeName } from "@/lib/utils";

const EDGES = [3840, 2560, 1920, 1280];
const SIZE_CHIPS = [200, 500, 1000, 2000];

/** What to try after a setting gave no real saving. */
function noSavingTip(s: PhotoSettings, r: PhotoResult, source: ImageInfo["format"]) {
  if (r.format === "png") return source === "png" || source === "bmp" || source === "gif" ? "WebP, which keeps transparency and is usually much smaller" : "JPEG or WebP: PNG is lossless, so photos get large";
  if (s.goal === "size") return "a smaller target";
  const next = s.goal === "lossless" ? "the Balanced goal" : s.goal === "balanced" ? "the Smallest goal" : "a smaller size";
  return r.format === "jpeg" ? `WebP, or ${next}` : next;
}

/** A size target is met by any smaller file; the quality goals must save at least 3% to be worth a new file. */
const settle: Settle = (r, job, s) => {
  if (r.blob.size >= (s.goal === "size" ? job.file.size : job.file.size * 0.97)) {
    const tip = noSavingTip(s, r, job.info.format);
    return {
      kept: r.blob.size >= job.file.size
        ? `No saving: this setting made ${formatBytes(r.blob.size)}, ${r.blob.size > job.file.size ? "more than" : "the same as"} the original. The original is already compressed at least this much, so it was kept. Try ${tip}.`
        : `No real saving: this setting made ${formatBytes(r.blob.size)}, less than 3% smaller, so the original was kept. Try ${tip}.`,
    };
  }
  return { filename: `${safeName(job.name)}-compressed.${formatSpec(r.format).ext}` };
};

export default function CompressPhotoPage() {
  const [settings, setSettings] = useState<PhotoSettings>(DEFAULT_PHOTO_SETTINGS);
  const [avif, setAvif] = useState(false);
  const settingsRef = useRef(settings);
  const batch = usePhotoBatch({ tool: "Compress Photo", heic: false, settings: settingsRef, settle });

  useEffect(() => {
    canWriteAvif().then(setAvif);
  }, []);

  const set = (p: Partial<PhotoSettings>) => {
    const next = { ...settingsRef.current, ...p }; // the ref, so two changes before a re-render both stick
    settingsRef.current = next;
    setSettings(next);
  };

  const finished = batch.items.filter((i) => i.done);
  const before = finished.reduce((n, i) => n + i.file.size, 0);
  const after = finished.reduce((n, i) => n + i.done!.result.blob.size, 0);
  const formats = PHOTO_FORMATS.filter((f) => f.id !== "avif" || avif);
  const formatNote = settings.format ? formatSpec(settings.format).note : "JPEG stays JPEG, PNG stays PNG and WebP stays WebP; BMP and GIF become PNG.";

  return (
    <PhotoBatchPage
      title="Compress Photo"
      subtitle="Shrink photos on this device. Each result is checked against the original before you download it."
      batch={batch}
      accept={IMAGE_TYPES.join(",")}
      empty="JPEG, PNG, WebP, AVIF, BMP or GIF, up to 80 MB and 64 megapixels each. Your originals are never changed, and nothing is uploaded."
      summary={`${formatBytes(before)} → ${formatBytes(after)}: saved ${formatBytes(before - after)} (${Math.round((1 - after / before) * 100)}%) across ${finished.length} photo${finished.length > 1 ? "s" : ""}.`}
      verb="Compress"
      resultLabel="Compressed"
    >
      <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">Goal</h2>
      <ul className="space-y-1">
        {PHOTO_GOALS.map((g) => (
          <li key={g.id}>
            <button aria-pressed={settings.goal === g.id} onClick={() => set({ goal: g.id })} className={cn("w-full rounded-md border px-2.5 py-1.5 text-left", settings.goal === g.id ? "border-accent bg-accent-soft" : "border-line hover:border-muted/60")}>
              <span className="block text-xs font-medium">{g.label}</span>
              <span className="block text-[11px] leading-snug text-muted">{g.desc}</span>
            </button>
          </li>
        ))}
      </ul>
      {settings.goal === "size" && (
        <div className="mt-2">
          <Field label="Target size (kB)"><NumberInput value={settings.targetKB} min={10} max={80000} step={10} onChange={(v) => set({ targetKB: v })} /></Field>
          <div className="mt-1 flex gap-1">
            {SIZE_CHIPS.map((n) => (
              <button key={n} aria-pressed={settings.targetKB === n} onClick={() => set({ targetKB: n })} className={cn("flex-1 rounded-md border py-1 text-[11px]", settings.targetKB === n ? "border-accent text-accent" : "border-line text-muted hover:text-fg")}>{kb(n)}</button>
            ))}
          </div>
          <p className="mt-1.5 text-[11px] leading-relaxed text-muted">Counted as 1,000 bytes per kB, the stricter reading, so the file fits however a site counts. If the photo already looks identical at a smaller size, that smaller file is used.</p>
        </div>
      )}

      <h2 className="mb-1 mt-5 text-[11px] font-semibold uppercase tracking-wider text-muted">Format</h2>
      <Select<PhotoFormat | "same"> label="Format" className="w-full" value={settings.format ?? "same"} onChange={(v) => set({ format: v === "same" ? null : v })} options={[{ value: "same", label: "Same as original" }, ...formats.map((f) => ({ value: f.id, label: f.label }))]} />
      <p className="mt-1 text-[11px] leading-relaxed text-muted">{formatNote}</p>
      {!avif && <p className="mt-1 text-[11px] text-muted">Not available in this browser: AVIF.</p>}

      <h2 className="mb-1 mt-5 text-[11px] font-semibold uppercase tracking-wider text-muted">Size</h2>
      <Select label="Size" className="w-full" value={String(settings.maxEdge ?? "original")} onChange={(v) => set({ maxEdge: v === "original" ? null : Number(v) })} options={[{ value: "original", label: "Keep original size" }, ...EDGES.map((e) => ({ value: String(e), label: `Up to ${e} px${e === 3840 ? " (4K)" : e === 1920 ? " (Full HD)" : ""}` }))]} />
      <p className="mt-1 text-[11px] leading-relaxed text-muted">Longest side. Never upscales. {settings.goal === "size" && settings.maxEdge === null ? "With a size target, the photo is made smaller only when the target can't be met at good quality." : "A smaller size saves the most space, but fine detail is lost."}</p>

      <h2 className="mb-1 mt-5 text-[11px] font-semibold uppercase tracking-wider text-muted">Photo details</h2>
      <p className="text-[11px] leading-relaxed text-muted">Camera details and location (EXIF and XMP) are removed. The colour profile is kept, including wide-gamut Display P3, and rotation is applied to the pixels so the photo stays upright everywhere.</p>

      <p className="mt-5 flex gap-2 rounded-lg bg-panel-2 p-2.5 text-[11px] leading-relaxed text-muted">
        <ShieldCheck size={14} className="mt-0.5 shrink-0 text-success" />
        Runs entirely on this device. Results that would not be smaller are discarded, so you never get a bigger file.
      </p>
      <Button size="sm" variant="ghost" className="mt-3 w-full" onClick={() => set(DEFAULT_PHOTO_SETTINGS)}>Reset settings</Button>
    </PhotoBatchPage>
  );
}
