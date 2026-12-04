"use client";

import { ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { PhotoBatchPage, usePhotoBatch, type Settle } from "@/components/photo/PhotoBatch";
import { Button, Select } from "@/components/ui";
import { IMAGE_TYPES } from "@/config/app";
import { CONVERT_QUALITY, DEFAULT_CONVERT_SETTINGS, PHOTO_DETAILS, formatSpec, type PhotoFormat, type PhotoSettings } from "@/lib/photo/compress";
import { canWriteAvif } from "@/lib/photo/compressor";
import { cn, formatBytes } from "@/lib/utils";

const EDGES = [3840, 2560, 1920, 1280];
const ACCEPT = [...IMAGE_TYPES, "image/heic", "image/heif", ".heic", ".heif"].join(",");

const FORMATS: { id: PhotoFormat; label: string; note: string }[] = [
  { id: "jpeg", label: "JPG", note: "Opens everywhere: phones, computers, websites and email. No transparency: transparent areas become white." },
  { id: "png", label: "PNG", note: "Keeps every pixel and transparency. Files are large for photos; best for screenshots and graphics." },
  { id: "webp", label: "WebP", note: "Smaller than JPG and keeps transparency. Opens in current browsers and most apps." },
  { id: "avif", label: "AVIF", note: "The smallest files at the same quality. Opens in current browsers." },
];

/** The original name with the new extension; only characters that file systems refuse are replaced. */
const fileName = (name: string, ext: string) => `${name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").trim() || "photo"}.${ext}`;

const settle: Settle = (r, job) => ({ filename: fileName(job.name, formatSpec(r.format).ext) });

export default function ConvertPhotoPage() {
  const [settings, setSettings] = useState<PhotoSettings>(DEFAULT_CONVERT_SETTINGS);
  const [avif, setAvif] = useState(false);
  const settingsRef = useRef(settings);
  const batch = usePhotoBatch({ tool: "Convert Photo", heic: true, settings: settingsRef, settle });

  useEffect(() => {
    canWriteAvif().then(setAvif);
  }, []);

  const set = (p: Partial<PhotoSettings>) => {
    const next = { ...settingsRef.current, ...p }; // the ref, so two changes before a re-render both stick
    settingsRef.current = next;
    setSettings(next);
  };

  const format = settings.format ?? "jpeg";
  const finished = batch.items.filter((i) => i.done);
  const before = finished.reduce((n, i) => n + i.file.size, 0);
  const after = finished.reduce((n, i) => n + i.done!.result.blob.size, 0);
  const formats = FORMATS.filter((f) => f.id !== "avif" || avif);
  const option = (on: boolean) => cn("w-full rounded-md border px-2.5 py-1.5 text-left", on ? "border-accent bg-accent-soft" : "border-line hover:border-muted/60");

  return (
    <PhotoBatchPage
      title="Convert Photo"
      subtitle="Change photos to JPG, PNG or WebP on this device, including iPhone HEIC photos, without losing quality."
      batch={batch}
      accept={ACCEPT}
      empty="HEIC, JPEG, PNG, WebP, AVIF, BMP or GIF, up to 80 MB and 64 megapixels each. Your originals are never changed, and nothing is uploaded."
      summary={`${finished.length} photo${finished.length > 1 ? "s" : ""} converted: ${formatBytes(before)} → ${formatBytes(after)} in total.`}
      verb="Convert"
      resultLabel="Converted"
    >
      <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">Convert to</h2>
      <div className="flex gap-1" role="group" aria-label="Format">
        {formats.map((f) => (
          <button key={f.id} aria-pressed={format === f.id} onClick={() => set({ format: f.id })} className={cn("flex-1 rounded-md border py-1.5 text-xs font-medium", format === f.id ? "border-accent bg-accent-soft text-accent" : "border-line text-muted hover:text-fg")}>
            {f.label}
          </button>
        ))}
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-muted">{FORMATS.find((f) => f.id === format)?.note}</p>
      {!avif && <p className="mt-1 text-[11px] text-muted">Not available in this browser: AVIF.</p>}

      <h2 className="mb-2 mt-5 text-[11px] font-semibold uppercase tracking-wider text-muted">Quality</h2>
      {format === "png" ? (
        <p className="text-[11px] leading-relaxed text-muted">PNG keeps every pixel, so there is nothing to choose.</p>
      ) : (
        <ul className="space-y-1">
          {CONVERT_QUALITY.map((q) => (
            <li key={q.id}>
              <button aria-pressed={settings.goal === q.id} onClick={() => set({ goal: q.id })} className={option(settings.goal === q.id)}>
                <span className="block text-xs font-medium">{q.label}</span>
                <span className="block text-[11px] leading-snug text-muted">{q.desc}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <h2 className="mb-1 mt-5 text-[11px] font-semibold uppercase tracking-wider text-muted">Size</h2>
      <Select label="Size" className="w-full" value={String(settings.maxEdge ?? "original")} onChange={(v) => set({ maxEdge: v === "original" ? null : Number(v) })} options={[{ value: "original", label: "Keep original size" }, ...EDGES.map((e) => ({ value: String(e), label: `Up to ${e} px${e === 3840 ? " (4K)" : e === 1920 ? " (Full HD)" : ""}` }))]} />
      <p className="mt-1 text-[11px] leading-relaxed text-muted">Longest side. Never upscales.</p>

      <h2 className="mb-2 mt-5 text-[11px] font-semibold uppercase tracking-wider text-muted">Photo details</h2>
      <ul className="space-y-1">
        {PHOTO_DETAILS.map((d) => (
          <li key={d.id}>
            <button aria-pressed={settings.details === d.id} onClick={() => set({ details: d.id })} className={option(settings.details === d.id)}>
              <span className="block text-xs font-medium">{d.label}</span>
              <span className="block text-[11px] leading-snug text-muted">{d.desc}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-[11px] leading-relaxed text-muted">Details are the photo&apos;s EXIF. XMP and IPTC aren&apos;t carried over. The colour profile is kept, including wide-gamut Display P3, and rotation is applied to the pixels.</p>

      <p className="mt-5 flex gap-2 rounded-lg bg-panel-2 p-2.5 text-[11px] leading-relaxed text-muted">
        <ShieldCheck size={14} className="mt-0.5 shrink-0 text-success" />
        Runs entirely on this device. Photos already in the chosen format are kept as they are; only their details change.
      </p>
      <Button size="sm" variant="ghost" className="mt-3 w-full" onClick={() => set(DEFAULT_CONVERT_SETTINGS)}>Reset settings</Button>
    </PhotoBatchPage>
  );
}
