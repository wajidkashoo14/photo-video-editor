"use client";

import { ALL_FORMATS, BlobSource, CanvasSink, Input } from "mediabunny";
import { useEffect, useRef, useState } from "react";
import { Modal, Slider, Spinner } from "@/components/ui";
import { WipeCompare } from "@/components/WipeCompare";

interface Sinks { a: CanvasSink; b: CanvasSink; fa: number; fb: number }

const clock = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;

/**
 * Before/after wipe between an original video and its compressed copy at any moment. Frames are
 * shown at the compressed file's resolution; at 100% every pixel is real, which is where
 * compression artefacts show first.
 */
export function FrameCompare({ original, compressed, title, onClose }: { original: Blob; compressed: Blob; title: string; onClose: () => void }) {
  const [info, setInfo] = useState<{ w: number; h: number; duration: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [t, setT] = useState(0);
  const [busy, setBusy] = useState(true);
  const sinks = useRef<Sinks | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const before = useRef<HTMLCanvasElement>(null);
  const after = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let dead = false;
    const inputs = [original, compressed].map((b) => new Input({ source: new BlobSource(b), formats: ALL_FORMATS }));
    (async () => {
      try {
        const [va, vb] = await Promise.all(inputs.map((i) => i.getPrimaryVideoTrack()));
        if (!va || !vb) throw new Error("A video track is missing.");
        const w = vb.displayWidth, h = vb.displayHeight;
        const same = va.displayWidth === w && va.displayHeight === h;
        const a = new CanvasSink(va, same ? { poolSize: 2 } : { width: w, height: h, fit: "fill", poolSize: 2 });
        const b = new CanvasSink(vb, { poolSize: 2 });
        const [fa, fb, end] = await Promise.all([va.getFirstTimestamp(), vb.getFirstTimestamp(), vb.computeDuration()]);
        if (dead) return;
        const duration = Math.max(0, end - fb);
        sinks.current = { a, b, fa, fb };
        setInfo({ w, h, duration });
        setT(+(duration * 0.3).toFixed(2)); // opening frames are often black
      } catch (e) {
        if (!dead) setError(e instanceof Error ? e.message : "The videos could not be opened.");
      }
    })();
    return () => {
      dead = true;
      sinks.current = null;
      inputs.forEach((i) => i.dispose());
    };
  }, [original, compressed]);

  // Draw both frames for the chosen moment. Requests run one after another so pooled canvases are never reused mid-draw.
  useEffect(() => {
    if (!info) return;
    let stale = false;
    const timer = setTimeout(() => {
      setBusy(true);
      chain.current = chain.current.then(async () => {
        const s = sinks.current;
        if (stale || !s) return;
        try {
          const fa = await s.a.getCanvas(s.fa + t);
          if (fa && before.current && !stale) paint(before.current, fa.canvas, info.w, info.h);
          const fb = await s.b.getCanvas(s.fb + t);
          if (fb && after.current && !stale) paint(after.current, fb.canvas, info.w, info.h);
        } catch {
          // A failed seek leaves the previous frame on screen.
        } finally {
          if (!stale) setBusy(false);
        }
      });
    }, 80);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [t, info]);

  return (
    <Modal title={`Compare · ${title}`} onClose={onClose} width={1100}>
      {error ? (
        <p className="rounded-md bg-danger/10 p-3 text-xs text-danger">{error}</p>
      ) : !info ? (
        <div className="flex h-64 items-center justify-center"><Spinner /></div>
      ) : (
        <WipeCompare
          w={info.w}
          h={info.h}
          busy={busy}
          before={<canvas ref={before} aria-label="Original frame" className="block h-full w-full" />}
          after={<canvas ref={after} aria-label="Compressed frame" className="block h-full w-full" />}
          controls={<Slider label="Moment" min={0} max={Math.max(0.01, info.duration)} step={0.04} def={0} value={t} format={clock} onChange={setT} />}
        />
      )}
    </Modal>
  );
}

function paint(target: HTMLCanvasElement, src: HTMLCanvasElement | OffscreenCanvas, w: number, h: number) {
  if (target.width !== w || target.height !== h) {
    target.width = w;
    target.height = h;
  }
  target.getContext("2d")!.drawImage(src, 0, 0, w, h);
}
