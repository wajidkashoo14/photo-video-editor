"use client";

/**
 * The batch behind Compress Photo and Convert Photo. Photos are read and listed as they are added,
 * then processed one at a time in a worker (each can need several hundred MB), with progress,
 * cancel, retry, a before/after comparison and saving. Each page brings its settings, and decides
 * what to make of a finished result (`settle`).
 */
import { AlertTriangle, CheckCircle2, Download, FolderDown, ImageDown, Info, RotateCcw, SplitSquareHorizontal, Trash2, Upload, X } from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { Page } from "@/components/AppShell";
import { ImageCompare } from "@/components/photo/ImageCompare";
import { Button, IconButton, Progress, Spinner, toast } from "@/components/ui";
import { LIMITS, classifyFile } from "@/config/app";
import { db } from "@/lib/db";
import { useClientValue, usePageActivity } from "@/lib/hooks";
import { HEIC_HELP, formatSpec, type PhotoResult, type PhotoSettings } from "@/lib/photo/compress";
import { compressPhoto, previewPhoto, thumbnail } from "@/lib/photo/compressor";
import { FORMAT_NAMES, describeProfile, type ImageInfo } from "@/lib/photo/format";
import { verdict } from "@/lib/quality";
import { cn, downloadBlob, formatBytes, guardUnload, hasFolderPicker, pickFolder, uid, writeToFolder } from "@/lib/utils";

type Status = "reading" | "queued" | "working" | "done" | "kept" | "error" | "cancelled";

export interface Done {
  result: PhotoResult;
  filename: string;
  settings: PhotoSettings;
  saved: boolean;
}

export interface PhotoItem {
  id: string;
  file: File;
  /** The file name without its extension. */
  name: string;
  status: Status;
  info?: ImageInfo;
  thumb?: string;
  /** Short facts shown next to the size, such as "Wide colour". */
  badges?: string[];
  stage?: string;
  progress?: number;
  message?: string;
  done?: Done;
  /** For comparing a photo the browser can't show (HEIC): a lossless copy of the decoded original. */
  reference?: Blob;
}

interface Job {
  id: string;
  file: File;
  name: string;
  info: ImageInfo;
  /** Decode the original for comparison instead of processing it. */
  reference?: PhotoSettings;
}

/** What a page makes of a finished result: a file to offer, or the reason the original was kept. */
export type Settle = (r: PhotoResult, job: { file: File; name: string; info: ImageInfo }, s: PhotoSettings) => { filename: string } | { kept: string };

const isAbort = (e: unknown) => e instanceof DOMException && e.name === "AbortError";
const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
export const isHeicFile = (f: File) => /\.(heic|heif)$/i.test(f.name) || /hei[cf]/i.test(f.type);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** A size in kB of 1,000 bytes, as MB when it is a whole number of them. */
export const kb = (n: number) => (n >= 1000 && n % 1000 === 0 ? `${n / 1000} MB` : `${n.toLocaleString("en")} kB`);

/** Adds -2, -3… before the extension when a name is already taken in this save. */
function uniqueName(name: string, used: Set<string>) {
  const dot = name.lastIndexOf(".");
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${name.slice(0, dot)}-${n}${name.slice(dot)}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

function badgesOf(info: ImageInfo) {
  const wide = info.icc ? describeProfile(info.icc).wide : !!info.cicp && info.cicp.primaries !== 1 && info.cicp.primaries !== 2;
  return [info.hdr && "HDR", wide && "Wide colour", info.bitDepth > 8 && `${info.bitDepth}-bit`].filter((b): b is string => !!b);
}

export function usePhotoBatch({ tool, heic, settings, settle }: {
  /** The page's name, for Export History and messages. */
  tool: string;
  /** HEIC photos are accepted. */
  heic: boolean;
  settings: RefObject<PhotoSettings>;
  settle: Settle;
}) {
  const [items, setItems] = useState<PhotoItem[]>([]);
  const [saving, setSaving] = useState(false);
  const queue = useRef<Job[]>([]);
  const removed = useRef(new Set<string>());
  const working = useRef(false);
  const current = useRef<{ id: string; ctrl: AbortController } | null>(null);
  const canPickFolder = useClientValue(hasFolderPicker, false);
  // The batch carries on while another page is open, and stops if this page is dropped.
  const { attach, gone } = usePageActivity();
  // Nothing on screen would show that the batch stopped, so say it where the user is.
  const dropped = (unfinished: number) => {
    queue.current = [];
    toast(`${tool} stopped with ${plural(unfinished, "photo")} unfinished: the page was unloaded after you opened other pages. Add ${unfinished === 1 ? "it" : "them"} again to continue.`, "error");
  };
  const patch = (id: string, p: Partial<PhotoItem>) => setItems((list) => list.map((it) => (it.id === id ? { ...it, ...p } : it)));

  const add = (files: File[]) => {
    const fresh: PhotoItem[] = [];
    for (const f of files) {
      try {
        if (isHeicFile(f)) {
          if (!heic) throw new Error(`"${f.name}": ${HEIC_HELP}`);
          if (f.size > LIMITS.maxImageBytes) throw new Error(`"${f.name}" is larger than the ${Math.round(LIMITS.maxImageBytes / 1048576)} MB limit for image files.`);
        } else if (classifyFile(f) !== "image") throw new Error(`"${f.name}" is not a photo.`);
        fresh.push({ id: uid(), file: f, name: f.name.replace(/\.\w+$/, ""), status: "reading" });
      } catch (e) {
        toast(errText(e, "Unsupported file."), "error");
      }
    }
    if (!fresh.length) return;
    setItems((cur) => [...cur, ...fresh]);
    // Read the files one after another so they are processed in the order they are listed.
    void (async () => {
      for (const it of fresh) {
        if (gone()) return;
        if (removed.current.has(it.id)) continue;
        try {
          const { info, thumb } = await previewPhoto(it.file, heic);
          if (gone()) return;
          if (removed.current.has(it.id)) continue; // removed while it was being read
          patch(it.id, { info, thumb: thumb ?? undefined, badges: badgesOf(info), status: "queued" });
          queue.current.push({ id: it.id, file: it.file, name: it.name, info });
          void pump();
        } catch (e) {
          patch(it.id, { status: "error", message: errText(e, "This file could not be read.") });
        }
      }
    })();
  };

  // One photo at a time in a worker: each can need several hundred MB while it is worked on. While
  // the batch runs, closing or reloading the tab asks first (guardUnload).
  const pump = async () => {
    if (working.current) return;
    working.current = true;
    const release = guardUnload();
    for (let job = queue.current.shift(); job; job = queue.current.shift()) {
      if (gone()) {
        dropped(1 + queue.current.filter((j) => !j.reference).length);
        break;
      }
      const s = job.reference ?? settings.current;
      const ctrl = new AbortController();
      current.current = { id: job.id, ctrl };
      const id = job.id;
      try {
        if (job.reference) {
          const out = await compressPhoto(job.file, s, () => gone() && ctrl.abort(), ctrl.signal);
          if (out.type === "done") patch(id, { reference: out.result.blob });
          continue;
        }
        patch(id, { status: "working", stage: "Starting", progress: 0, message: undefined, done: undefined, reference: undefined });
        const out = await compressPhoto(job.file, s, (stage, f) => (gone() ? ctrl.abort() : patch(id, { stage, progress: f })), ctrl.signal);
        if (out.type === "kept") {
          patch(id, { status: "kept", message: out.reason });
          continue;
        }
        const r = out.result;
        const outcome = settle(r, job, s);
        if ("kept" in outcome) {
          patch(id, { status: "kept", message: outcome.kept });
          continue;
        }
        patch(id, { status: "done", done: { result: r, filename: outcome.filename, settings: s, saved: false } });
        // The browser can't show HEIC, so its thumbnail comes from the result.
        if (job.info.format === "heic") thumbnail(r.blob, r).then((thumb) => patch(id, { thumb }), () => {});
      } catch (e) {
        if (isAbort(e) && gone()) {
          dropped(1 + queue.current.filter((j) => !j.reference).length);
          break;
        }
        if (job.reference) {
          if (!isAbort(e)) toast(`The original of "${job.name}" couldn't be prepared for comparison: ${errText(e, "decoding failed.")}`, "error");
          continue;
        }
        patch(id, isAbort(e) ? { status: "cancelled", message: "Cancelled." } : { status: "error", message: errText(e, "This photo could not be processed.") });
      } finally {
        current.current = null;
      }
    }
    working.current = false;
    release();
  };

  const requeue = (it: PhotoItem) => {
    if (!it.info) return;
    patch(it.id, { status: "queued", message: undefined, done: undefined, progress: 0 });
    queue.current.push({ id: it.id, file: it.file, name: it.name, info: it.info });
    void pump();
  };
  /** Decodes the original of a finished photo the browser can't show, at the result's size, ahead of the queue. */
  const prepareReference = (it: PhotoItem) => {
    if (!it.info || !it.done || it.reference || queue.current.some((j) => j.id === it.id && j.reference)) return;
    const reference: PhotoSettings = { ...it.done.settings, goal: "maximum", format: "webp", details: "none", keepSameFormat: false };
    queue.current.unshift({ id: it.id, file: it.file, name: it.name, info: it.info, reference });
    void pump();
  };
  const cancel = (id: string) => {
    if (current.current?.id === id) current.current.ctrl.abort();
  };
  const remove = (id: string) => {
    removed.current.add(id);
    cancel(id);
    queue.current = queue.current.filter((j) => j.id !== id);
    setItems((l) => l.filter((x) => x.id !== id));
  };

  /** Adds the file to Export History the first time it is saved. */
  const record = (it: PhotoItem) => {
    const d = it.done!;
    if (d.saved) return;
    patch(it.id, { done: { ...d, saved: true } });
    db.putExport({ id: uid(), projectId: "", projectName: tool, kind: "photo", filename: d.filename, mime: d.result.blob.type, width: d.result.width, height: d.result.height, size: d.result.blob.size, createdAt: Date.now(), blob: d.result.blob }).catch(() => {});
  };
  const save = (it: PhotoItem) => {
    downloadBlob(it.done!.result.blob, it.done!.filename);
    record(it);
  };
  const downloadAll = async () => {
    setSaving(true);
    for (const it of items.filter((i) => i.done)) {
      save(it);
      await new Promise((r) => setTimeout(r, 350)); // browsers drop downloads fired in the same tick
    }
    setSaving(false);
  };
  const saveToFolder = async () => {
    const ready = items.filter((i) => i.done);
    const dir = ready.length ? await pickFolder() : null;
    if (!dir) return;
    setSaving(true);
    const release = guardUnload(); // the remaining files would be lost with the tab
    const used = new Set<string>();
    try {
      for (const it of ready) {
        await writeToFolder(dir, uniqueName(it.done!.filename, used), it.done!.result.blob);
        record(it);
      }
      toast(`Saved ${plural(ready.length, "photo")} to "${dir.name}".`, "success");
    } catch (e) {
      toast(`Saving to the folder failed: ${errText(e, "the browser refused to write the file.")}`, "error");
    } finally {
      release();
      setSaving(false);
    }
  };

  return { items, attach, add, requeue, prepareReference, cancel, remove, save, downloadAll, saveToFolder, saving, canPickFolder };
}

export type PhotoBatch = ReturnType<typeof usePhotoBatch>;

/** The page: actions, the drop area and list, the page's own settings beside it, and the comparison. */
export function PhotoBatchPage({ title, subtitle, batch, accept, empty, summary, verb, resultLabel, children }: {
  title: string;
  subtitle: string;
  batch: PhotoBatch;
  /** File types offered by the file picker. */
  accept: string;
  /** Shown in the empty drop area, under "Drop photos here". */
  empty: string;
  /** A line above the list, once photos are done. */
  summary?: ReactNode;
  /** "Compress" or "Convert", for the retry button. */
  verb: string;
  /** What the comparison calls the result, such as "Compressed". */
  resultLabel: string;
  /** The settings panel. */
  children: ReactNode;
}) {
  const [over, setOver] = useState(false);
  const [comparing, setComparing] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // Taken apart here: the compiler's ref checks treat an object passed around whole, with a ref callback inside, as a ref.
  const { items, attach, add, cancel, remove, requeue, save, prepareReference, saving, canPickFolder, saveToFolder, downloadAll } = batch;
  const finished = items.filter((i) => i.done);
  const pending = items.filter((i) => ["reading", "queued", "working"].includes(i.status)).length;
  const compared = items.find((i) => i.id === comparing && i.done);
  // The browser shows the original as it is, except HEIC, which is decoded for the comparison.
  const viewable = (it: PhotoItem) => it.info?.format !== "heic";
  const compare = (it: PhotoItem) => {
    if (!viewable(it)) prepareReference(it);
    setComparing(it.id);
  };

  return (
    <Page
      title={title}
      subtitle={subtitle}
      actions={
        <>
          <Button onClick={() => fileRef.current?.click()}><Upload size={14} /> Add photos</Button>
          {canPickFolder && <Button disabled={!finished.length || saving} onClick={saveToFolder}><FolderDown size={14} /> Save all to folder</Button>}
          <Button variant="primary" disabled={!finished.length || saving} loading={saving} onClick={downloadAll}><Download size={14} /> Download all ({finished.length})</Button>
        </>
      }
    >
      <input ref={fileRef} type="file" accept={accept} multiple hidden onChange={(e) => { if (e.target.files) add(Array.from(e.target.files)); e.target.value = ""; }} />
      <div ref={attach} className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div
          onDragOver={(e) => { e.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); add(Array.from(e.dataTransfer.files)); }}
          className={cn("min-h-[320px] min-w-0 rounded-xl border border-dashed p-4 transition-colors", over ? "border-accent bg-accent-soft" : "border-line")}
        >
          {finished.length > 0 && summary && (
            <p className="mb-3 flex items-center gap-2 rounded-lg bg-success/10 px-3 py-2 text-xs">
              <CheckCircle2 size={14} className="shrink-0 text-success" />
              {summary}
            </p>
          )}
          {items.length === 0 ? (
            <div className="flex h-72 flex-col items-center justify-center text-center">
              <ImageDown size={30} className="mb-3 text-muted" />
              <p className="text-sm font-medium">Drop photos here</p>
              <p className="mt-1 max-w-md text-xs leading-relaxed text-muted">{empty}</p>
            </div>
          ) : (
            <ul className="space-y-2.5">
              {items.map((it) => (
                <Row
                  key={it.id}
                  it={it}
                  verb={verb}
                  onCancel={() => cancel(it.id)}
                  onRemove={() => {
                    remove(it.id);
                    if (comparing === it.id) setComparing(null);
                  }}
                  onRetry={() => requeue(it)}
                  onSave={() => save(it)}
                  onCompare={() => compare(it)}
                />
              ))}
            </ul>
          )}
          {pending > 0 && <p className="mt-3 text-[11px] text-muted">{plural(pending, "photo")} waiting or in progress, one at a time. Keep this tab open until they finish.</p>}
        </div>

        <aside className="h-fit rounded-xl border border-line bg-panel p-4">{children}</aside>
      </div>
      {compared && (
        <ImageCompare
          original={viewable(compared) ? compared.file : compared.reference ?? null}
          compressed={compared.done!.result.blob}
          width={compared.done!.result.width}
          height={compared.done!.result.height}
          title={compared.name}
          labels={["Original", resultLabel]}
          waiting={pending > 0 ? "The original is decoded for comparison after the photos in progress." : "Decoding the original for comparison."}
          transparent={!!compared.info?.alpha && compared.done!.result.format !== "jpeg"}
          onClose={() => setComparing(null)}
        />
      )}
    </Page>
  );
}

/** The change in size: green when smaller. */
function SizeChange({ from, to }: { from: number; to: number }) {
  const pct = Math.round((to / from - 1) * 100);
  return (
    <span className={cn("ml-2 rounded px-1.5 py-0.5 font-mono text-[11px]", pct < 0 ? "bg-success/15 text-success" : "bg-panel-3 text-muted")}>
      {pct === 0 ? "same size" : `${pct > 0 ? "+" : "−"}${Math.abs(pct)}%`}
    </span>
  );
}

function Row({ it, verb, onCancel, onRemove, onRetry, onSave, onCompare }: { it: PhotoItem; verb: string; onCancel: () => void; onRemove: () => void; onRetry: () => void; onSave: () => void; onCompare: () => void }) {
  const running = it.status === "working";
  const d = it.done;
  const r = d?.result;
  // SSIM barely registers colour lost at half resolution, so a picture with small coloured details gets its own warning.
  const q = r && !r.identical ? (r.fineColour ? { label: "Small coloured text and lines look paler", tone: "warn" as const } : verdict(r.ssim.mean)) : null;
  const info = it.info;
  const source = info?.format ? FORMAT_NAMES[info.format] : null;
  const target = r ? formatSpec(r.format).label : null;
  return (
    <li className="flex gap-3 rounded-lg border border-line bg-panel p-2.5">
      <span className="cs-checker flex h-[72px] w-24 shrink-0 items-center justify-center overflow-hidden rounded-md">
        {/* eslint-disable-next-line @next/next/no-img-element -- a small local data URL, which next/image can't optimise */}
        {it.thumb ? <img src={it.thumb} alt="" className="h-full w-full object-cover" /> : <ImageDown size={18} className="text-muted" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium" title={it.file.name}>{it.name}</p>
            <p className="truncate font-mono text-[10.5px] text-muted">
              {[info?.width && info.height && `${info.width}×${info.height}`, source, formatBytes(it.file.size)].filter(Boolean).join(" · ")}
              {it.badges?.map((b) => <span key={b} className="ml-1.5 rounded bg-panel-3 px-1 text-fg/80">{b}</span>)}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {d && <Button size="sm" variant="primary" onClick={onSave}><Download size={13} /> Download</Button>}
            {d && <IconButton label="Compare with the original" onClick={onCompare}><SplitSquareHorizontal size={15} /></IconButton>}
            {running && <IconButton label="Cancel" onClick={onCancel}><X size={15} /></IconButton>}
            {info && ["done", "kept", "error", "cancelled"].includes(it.status) && <IconButton label={`${verb} again with the current settings`} onClick={onRetry}><RotateCcw size={14} /></IconButton>}
            <IconButton label={`Remove ${it.name}`} onClick={onRemove}><Trash2 size={14} /></IconButton>
          </div>
        </div>

        <div className="mt-1.5 text-xs">
          {it.status === "reading" && <p className="flex items-center gap-2 text-muted"><Spinner size={13} /> Reading the file</p>}
          {it.status === "queued" && <p className="text-muted">Waiting</p>}
          {running && (
            <div className="max-w-md">
              <div className="mb-1 flex justify-between text-[11px] text-muted"><span>{it.stage}</span><span className="font-mono">{Math.round((it.progress ?? 0) * 100)}%</span></div>
              <Progress value={it.progress ?? 0} />
            </div>
          )}
          {(it.status === "error" || it.status === "cancelled") && <p className={cn("flex items-start gap-1.5", it.status === "error" ? "text-danger" : "text-muted")}>{it.status === "error" && <AlertTriangle size={13} className="mt-0.5 shrink-0" />}{it.message}</p>}
          {it.status === "kept" && <p className="flex items-start gap-1.5 text-muted"><Info size={13} className="mt-0.5 shrink-0" />{it.message}</p>}
          {d && r && (
            <div className="space-y-1">
              <p>
                <span className="font-medium">{formatBytes(it.file.size)} → {formatBytes(r.blob.size)}</span>
                <SizeChange from={it.file.size} to={r.blob.size} />
                <span className="ml-2 text-[11px] text-muted">
                  {source && source !== target ? `${source} → ` : ""}
                  {target} · {r.unchanged ? "kept as it is" : r.quality === null ? "lossless" : `quality ${Math.round(r.quality * 100)}`} · {r.width}×{r.height} · {r.seconds < 10 ? r.seconds.toFixed(1) : Math.round(r.seconds)} s
                </span>
              </p>
              {r.identical ? (
                <p className="flex items-center gap-1.5 text-success"><CheckCircle2 size={13} /> Identical: every pixel matches the original</p>
              ) : (
                q && (
                  <p className={cn("flex flex-wrap items-center gap-x-1.5", q.tone === "good" ? "text-success" : q.tone === "warn" ? "text-warn" : "text-danger")}>
                    {q.tone === "good" ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                    {q.label}
                    <span className="text-[11px] text-muted">SSIM {r.ssim.mean.toFixed(3)}, lowest areas {r.ssim.low.toFixed(3)}, every pixel compared</span>
                  </p>
                )
              )}
              {r.overTarget && <p className="text-[11px] text-warn">Still above the {kb(d.settings.targetKB)} target at the lowest quality and size tried. Try a larger target or WebP.</p>}
              {r.notes.map((n) => <p key={n} className="text-[11px] text-muted">{n}</p>)}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}
