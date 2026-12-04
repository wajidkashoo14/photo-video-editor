"use client";

import { useEffect, useState } from "react";
import { Modal, Spinner } from "@/components/ui";
import { WipeCompare } from "@/components/WipeCompare";

function Picture({ src, alt }: { src: string; alt: string }) {
  // eslint-disable-next-line @next/next/no-img-element -- a local object URL, which next/image can't optimise
  return <img src={src} alt={alt} draggable={false} className="block h-full w-full" />;
}

/**
 * Before/after wipe between an original photo and its compressed or converted copy, at the copy's
 * size. Both are plain images, so the browser decodes and colour-manages each one as it would
 * anywhere else. A HEIC original, which the browser can't show, arrives as a lossless copy of its
 * decoded picture; until it does, `original` is null and `waiting` says why.
 */
export function ImageCompare({ original, compressed, width, height, title, transparent, labels, waiting, onClose }: {
  original: Blob | null;
  compressed: Blob;
  width: number;
  height: number;
  title: string;
  /** Show a checkerboard behind the pictures. */
  transparent?: boolean;
  labels?: [string, string];
  waiting?: string;
  onClose: () => void;
}) {
  const [urls, setUrls] = useState<{ a: string; b: string } | null>(null);

  useEffect(() => {
    if (!original) return;
    let dead = false;
    const a = URL.createObjectURL(original), b = URL.createObjectURL(compressed);
    // Decode both first, so the two sides appear together.
    Promise.all([a, b].map((src) => Object.assign(new Image(), { src }).decode()))
      .catch(() => {}) // a broken side still shows as broken, which is what the user should see
      .then(() => {
        if (!dead) setUrls({ a, b });
      });
    return () => {
      dead = true;
      URL.revokeObjectURL(a);
      URL.revokeObjectURL(b);
    };
  }, [original, compressed]);

  return (
    <Modal title={`Compare · ${title}`} onClose={onClose} width={1100}>
      {!urls || !original ? (
        <div className="flex h-64 flex-col items-center justify-center gap-3 text-xs text-muted"><Spinner />{!original && waiting}</div>
      ) : (
        <WipeCompare w={width} h={height} checker={transparent} labels={labels} before={<Picture src={urls.a} alt={labels?.[0] ?? "Original"} />} after={<Picture src={urls.b} alt={labels?.[1] ?? "Compressed"} />} />
      )}
    </Modal>
  );
}
