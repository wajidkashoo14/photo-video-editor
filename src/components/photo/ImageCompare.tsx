"use client";

import { useEffect, useState } from "react";
import { Modal, Spinner } from "@/components/ui";
import { WipeCompare } from "@/components/WipeCompare";

function Picture({ src, alt }: { src: string; alt: string }) {
  // eslint-disable-next-line @next/next/no-img-element -- a local object URL, which next/image can't optimise
  return <img src={src} alt={alt} draggable={false} className="block h-full w-full" />;
}

/**
 * Before/after wipe between an original photo and its compressed copy, at the copy's size. Both
 * are plain images, so the browser decodes and colour-manages each one as it would anywhere else.
 */
export function ImageCompare({ original, compressed, width, height, title, transparent, onClose }: {
  original: Blob;
  compressed: Blob;
  width: number;
  height: number;
  title: string;
  /** Show a checkerboard behind the pictures. */
  transparent?: boolean;
  onClose: () => void;
}) {
  const [urls, setUrls] = useState<{ a: string; b: string } | null>(null);

  useEffect(() => {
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
      {!urls ? (
        <div className="flex h-64 items-center justify-center"><Spinner /></div>
      ) : (
        <WipeCompare w={width} h={height} checker={transparent} before={<Picture src={urls.a} alt="Original" />} after={<Picture src={urls.b} alt="Compressed" />} />
      )}
    </Modal>
  );
}
