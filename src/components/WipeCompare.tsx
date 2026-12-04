"use client";

import { useRef, useState, type ReactNode } from "react";
import { Slider, Spinner } from "@/components/ui";
import { clamp, cn } from "@/lib/utils";

/**
 * Before/after wipe at a fixed picture size, used to compare an original with its compressed copy.
 * `before` and `after` fill the frame (canvases or images). At 100% every pixel is real, which is
 * where compression artefacts show first. `controls` adds inputs ahead of the divider slider.
 */
export function WipeCompare({ w, h, before, after, busy, controls, checker, labels = ["Original", "Compressed"] }: { w: number; h: number; before: ReactNode; after: ReactNode; busy?: boolean; controls?: ReactNode; checker?: boolean; labels?: [string, string] }) {
  const [wipe, setWipe] = useState(50);
  const [zoom, setZoom] = useState<"fit" | "full">("fit");
  const area = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const wipeAt = (clientX: number) => {
    const r = area.current?.getBoundingClientRect();
    if (r) setWipe(clamp(((clientX - r.left) / r.width) * 100, 0, 100));
  };

  return (
    <>
      {/* Labels sit on the viewer, not the picture, so they stay visible while scrolling at 100%. */}
      <div className={cn("relative overflow-hidden rounded-lg border border-line", checker ? "cs-checker" : "bg-black")}>
        <div className={cn(zoom === "full" && "max-h-[60vh] overflow-auto")}>
          <div
            ref={area}
            className="relative mx-auto cursor-ew-resize touch-none select-none"
            style={zoom === "fit" ? { width: `min(100%, calc(60vh * ${w / h}))`, aspectRatio: `${w} / ${h}` } : { width: w, height: h }}
            onPointerDown={(e) => { dragging.current = true; e.currentTarget.setPointerCapture(e.pointerId); wipeAt(e.clientX); }}
            onPointerMove={(e) => dragging.current && wipeAt(e.clientX)}
            onPointerUp={() => { dragging.current = false; }}
          >
            <div className="absolute inset-0">{before}</div>
            <div className="absolute inset-0" style={{ clipPath: `inset(0 0 0 ${wipe}%)` }}>{after}</div>
            <div className="pointer-events-none absolute inset-y-0 w-px bg-white shadow-[0_0_4px_rgba(0,0,0,0.8)]" style={{ left: `${wipe}%` }} />
          </div>
        </div>
        <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/65 px-1.5 py-0.5 text-[11px] text-white">{labels[0]}</span>
        <span className="pointer-events-none absolute right-4 top-2 rounded bg-black/65 px-1.5 py-0.5 text-[11px] text-white">{labels[1]}</span>
        {busy && <span className="pointer-events-none absolute bottom-4 right-4 rounded bg-black/65 p-1"><Spinner size={14} /></span>}
      </div>
      <div className={cn("mt-3 grid gap-x-6 sm:items-end", controls ? "sm:grid-cols-[1fr_200px_auto]" : "sm:grid-cols-[minmax(0,260px)_auto]")}>
        {controls}
        <Slider label="Divider" min={0} max={100} def={50} value={Math.round(wipe)} format={(v) => `${v}%`} onChange={setWipe} />
        <div className="flex gap-1 py-1" role="group" aria-label="Zoom">
          {(["fit", "full"] as const).map((z) => (
            <button key={z} aria-pressed={zoom === z} onClick={() => setZoom(z)} className={cn("rounded-md border px-2.5 py-1 text-xs", zoom === z ? "border-accent bg-accent-soft text-accent" : "border-line text-muted hover:text-fg")}>
              {z === "fit" ? "Fit" : "100%"}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-2 text-[11px] text-muted">Drag across the picture to move the divider. Both sides are shown at {w}×{h}; use 100% to inspect real pixels in fine detail, textures and dark areas.</p>
    </>
  );
}
