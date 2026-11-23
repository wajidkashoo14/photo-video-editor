"use client";

import { AlertTriangle, CheckCircle2, Download, FolderDown, ImageDown, Info, RotateCcw, ShieldCheck, SplitSquareHorizontal, Trash2, Upload, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Page } from "@/components/AppShell";
import { ImageCompare } from "@/components/photo/ImageCompare";
import { Button, Field, IconButton, NumberInput, Progress, Select, Spinner, toast } from "@/components/ui";
import { IMAGE_TYPES, classifyFile } from "@/config/app";
import { db } from "@/lib/db";
import { useClientValue, usePageActivity } from "@/lib/hooks";
import { DEFAULT_PHOTO_SETTINGS, HEIC_HELP, PHOTO_FORMATS, PHOTO_GOALS, formatSpec, type PhotoFormat, type PhotoResult, type PhotoSettings } from "@/lib/photo/compress";
import { canWriteAvif, compressPhoto, previewPhoto } from "@/lib/photo/compressor";
import { FORMAT_NAMES, describeProfile, type ImageInfo } from "@/lib/photo/format";
import { verdict } from "@/lib/quality";
import { cn, downloadBlob, formatBytes, guardUnload, hasFolderPicker, pickFolder, safeName, uid, writeToFolder } from "@/lib/utils";

type Status = "reading" | "queued" | "working" | "done" | "kept" | "error" | "cancelled";

interface Done {
  result: PhotoResult;
  filename: string;
  settings: PhotoSettings;
  saved: boolean;
}

interface Item {
  id: string;
  file: File;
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
}

interface Job { id: string; file: File; name: string; info: ImageInfo }

const EDGES = [3840, 2560, 1920, 1280];
const SIZE_CHIPS = [200, 500, 1000, 2000];
const ACCEPT = IMAGE_TYPES.filter((t) => t !== "image/gif").join(",");
const isAbort = (e: unknown) => e instanceof DOMException && e.name === "AbortError";
const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const kb = (n: number) => (n >= 1000 && n % 1000 === 0 ? `${n / 1000} MB` : `${n.toLocaleString("en")} kB`);

/** What to try after a setting gave no real saving. */
function noSavingTip(s: PhotoSettings, r: PhotoResult, source: ImageInfo["format"]) {
  if (r.format === "png") return source === "png" || source === "bmp" ? "WebP, which keeps transparency and is usually much smaller" : "JPEG or WebP: PNG is lossless, so photos get large";
  if (s.goal === "size") return "a smaller target";
  const next = s.goal === "lossless" ? "the Balanced goal" : s.goal === "balanced" ? "the Smallest goal" : "a smaller size";
  return r.format === "jpeg" ? `WebP, or ${next}` : next;
}

/** Adds -2, -3… before the extension when a name is already taken in this save. */
function uniqueName(name: string, used: Set<string>) {
  const dot = name.lastIndexOf(".");
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${name.slice(0, dot)}-${n}${name.slice(dot)}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

export default function CompressPhotoPage() {
  const [items, setItems] = useState<Item[]>([]);
  const [settings, setSettings] = useState<PhotoSettings>(DEFAULT_PHOTO_SETTINGS);
  const [avif, setAvif] = useState(false);
  const [over, setOver] = useState(false);
  const [comparing, setComparing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const settingsRef = useRef(settings);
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
    toast(`Compress Photo stopped with ${unfinished} photo${unfinished === 1 ? "" : "s"} unfinished: the page was unloaded after you opened other pages. Add ${unfinished === 1 ? "it" : "them"} again to continue.`, "error");
  };

  useEffect(() => {
    canWriteAvif().then(setAvif);
  }, []);

  const set = (p: Partial<PhotoSettings>) => {
    const next = { ...settingsRef.current, ...p }; // the ref, so two changes before a re-render both stick
    settingsRef.current = next;
    setSettings(next);
  };
  const patch = (id: string, p: Partial<Item>) => setItems((list) => list.map((it) => (it.id === id ? { ...it, ...p } : it)));

  const add = (files: File[]) => {
    const fresh: Item[] = [];
    for (const f of files) {
      try {
        if (/\.(heic|heif)$/i.test(f.name) || /hei[cf]/i.test(f.type)) throw new Error(`"${f.name}": ${HEIC_HELP}`);
        if (classifyFile(f) !== "image") throw new Error(`"${f.name}" is not a photo.`);
        fresh.push({ id: uid(), file: f, name: f.name.replace(/\.\w+$/, ""), status: "reading" });
      } catch (e) {
        toast(errText(e, "Unsupported file."), "error");
      }
    }
    if (!fresh.length) return;
    setItems((cur) => [...cur, ...fresh]);
    // Read the files one after another so they are compressed in the order they are listed.
    void (async () => {
      for (const it of fresh) {
        if (gone()) return;
        if (removed.current.has(it.id)) continue;
        try {
          const { info, thumb } = await previewPhoto(it.file);
          if (gone()) return;
          if (removed.current.has(it.id)) continue; // removed while it was being read
          const badges = [info.icc && describeProfile(info.icc).wide && "Wide colour", info.bitDepth > 8 && `${info.bitDepth}-bit`].filter((b): b is string => !!b);
          patch(it.id, { info, thumb, badges, status: "queued" });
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
        dropped(1 + queue.current.length);
        break;
      }
      const s = settingsRef.current;
      const ctrl = new AbortController();
      current.current = { id: job.id, ctrl };
      const id = job.id;
      try {
        patch(id, { status: "working", stage: "Starting", progress: 0, message: undefined, done: undefined });
        const out = await compressPhoto(job.file, s, (stage, f) => (gone() ? ctrl.abort() : patch(id, { stage, progress: f })), ctrl.signal);
        if (out.type === "kept") {
          patch(id, { status: "kept", message: out.reason });
          continue;
        }
        const r = out.result;
        // A size target is met by any smaller file; the quality goals must save at least 3% to be worth a new file.
        if (r.blob.size >= (s.goal === "size" ? job.file.size : job.file.size * 0.97)) {
          const tip = noSavingTip(s, r, job.info.format);
          const message = r.blob.size >= job.file.size
            ? `No saving: this setting made ${formatBytes(r.blob.size)}, ${r.blob.size > job.file.size ? "more than" : "the same as"} the original. The original is already compressed at least this much, so it was kept. Try ${tip}.`
            : `No real saving: this setting made ${formatBytes(r.blob.size)}, less than 3% smaller, so the original was kept. Try ${tip}.`;
          patch(id, { status: "kept", message });
          continue;
        }
        patch(id, { status: "done", done: { result: r, filename: `${safeName(job.name)}-compressed.${formatSpec(r.format).ext}`, settings: s, saved: false } });
      } catch (e) {
        if (isAbort(e) && gone()) {
          dropped(1 + queue.current.length);
          break;
        }
        patch(id, isAbort(e) ? { status: "cancelled", message: "Cancelled." } : { status: "error", message: errText(e, "Compression failed.") });
      } finally {
        current.current = null;
      }
    }
    working.current = false;
    release();
  };

  const requeue = (it: Item) => {
    if (!it.info) return;
    patch(it.id, { status: "queued", message: undefined, done: undefined, progress: 0 });
    queue.current.push({ id: it.id, file: it.file, name: it.name, info: it.info });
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
    if (comparing === id) setComparing(null);
  };

  /** Adds the file to Export History the first time it is saved. */
  const record = (it: Item) => {
    const d = it.done!;
    if (d.saved) return;
    patch(it.id, { done: { ...d, saved: true } });
    db.putExport({ id: uid(), projectId: "", projectName: "Compress Photo", kind: "photo", filename: d.filename, mime: d.result.blob.type, width: d.result.width, height: d.result.height, size: d.result.blob.size, createdAt: Date.now(), blob: d.result.blob }).catch(() => {});
  };
  const save = (it: Item) => {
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
      toast(`Saved ${ready.length} photo${ready.length > 1 ? "s" : ""} to "${dir.name}".`, "success");
    } catch (e) {
      toast(`Saving to the folder failed: ${errText(e, "the browser refused to write the file.")}`, "error");
    } finally {
      release();
      setSaving(false);
    }
  };

  const finished = items.filter((i) => i.done);
  const before = finished.reduce((n, i) => n + i.file.size, 0);
  const after = finished.reduce((n, i) => n + i.done!.result.blob.size, 0);
  const pending = items.filter((i) => ["reading", "queued", "working"].includes(i.status)).length;
  const compared = items.find((i) => i.id === comparing && i.done);
  const formats = PHOTO_FORMATS.filter((f) => f.id !== "avif" || avif);
  const formatNote = settings.format ? formatSpec(settings.format).note : "JPEG stays JPEG, PNG stays PNG and WebP stays WebP; BMP becomes PNG.";

  return (
    <Page
      title="Compress Photo"
      subtitle="Shrink photos on this device. Each result is checked against the original before you download it."
      actions={
        <>
          <Button onClick={() => fileRef.current?.click()}><Upload size={14} /> Add photos</Button>
          {canPickFolder && <Button disabled={!finished.length || saving} onClick={saveToFolder}><FolderDown size={14} /> Save all to folder</Button>}
          <Button variant="primary" disabled={!finished.length || saving} loading={saving} onClick={downloadAll}><Download size={14} /> Download all ({finished.length})</Button>
        </>
      }
    >
      <input ref={fileRef} type="file" accept={ACCEPT} multiple hidden onChange={(e) => { if (e.target.files) add(Array.from(e.target.files)); e.target.value = ""; }} />
      <div ref={attach} className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div
          onDragOver={(e) => { e.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); add(Array.from(e.dataTransfer.files)); }}
          className={cn("min-h-[320px] min-w-0 rounded-xl border border-dashed p-4 transition-colors", over ? "border-accent bg-accent-soft" : "border-line")}
        >
          {finished.length > 0 && (
            <p className="mb-3 flex items-center gap-2 rounded-lg bg-success/10 px-3 py-2 text-xs">
              <CheckCircle2 size={14} className="text-success" />
              {formatBytes(before)} → {formatBytes(after)}: saved {formatBytes(before - after)} ({Math.round((1 - after / before) * 100)}%) across {finished.length} photo{finished.length > 1 ? "s" : ""}.
            </p>
          )}
          {items.length === 0 ? (
            <div className="flex h-72 flex-col items-center justify-center text-center">
              <ImageDown size={30} className="mb-3 text-muted" />
              <p className="text-sm font-medium">Drop photos here</p>
              <p className="mt-1 max-w-md text-xs leading-relaxed text-muted">JPEG, PNG, WebP, AVIF or BMP, up to 80 MB and 64 megapixels each. Your originals are never changed, and nothing is uploaded.</p>
            </div>
          ) : (
            <ul className="space-y-2.5">
              {items.map((it) => (
                <Row key={it.id} it={it} onCancel={() => cancel(it.id)} onRemove={() => remove(it.id)} onRetry={() => requeue(it)} onSave={() => save(it)} onCompare={() => setComparing(it.id)} />
              ))}
            </ul>
          )}
          {pending > 0 && <p className="mt-3 text-[11px] text-muted">{pending} photo{pending > 1 ? "s" : ""} waiting or in progress, one at a time. Keep this tab open until they finish.</p>}
        </div>

        <aside className="h-fit rounded-xl border border-line bg-panel p-4">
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
        </aside>
      </div>
      {compared && (
        <ImageCompare
          original={compared.file}
          compressed={compared.done!.result.blob}
          width={compared.done!.result.width}
          height={compared.done!.result.height}
          title={compared.name}
          transparent={!!compared.info?.alpha && compared.done!.result.format !== "jpeg"}
          onClose={() => setComparing(null)}
        />
      )}
    </Page>
  );
}

function Row({ it, onCancel, onRemove, onRetry, onSave, onCompare }: { it: Item; onCancel: () => void; onRemove: () => void; onRetry: () => void; onSave: () => void; onCompare: () => void }) {
  const running = it.status === "working";
  const d = it.done;
  const r = d?.result;
  // SSIM barely registers colour lost at half resolution, so a picture with small coloured details gets its own warning.
  const q = r && !r.identical ? (r.fineColour ? { label: "Small coloured text and lines look paler", tone: "warn" as const } : verdict(r.ssim.mean)) : null;
  const info = it.info;
  return (
    <li className="flex gap-3 rounded-lg border border-line bg-panel p-2.5">
      <span className="cs-checker flex h-[72px] w-24 shrink-0 items-center justify-center overflow-hidden rounded-md bg-cover bg-center" style={it.thumb ? { backgroundImage: `url(${it.thumb})` } : undefined}>
        {!it.thumb && <ImageDown size={18} className="text-muted" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium" title={it.file.name}>{it.name}</p>
            <p className="truncate font-mono text-[10.5px] text-muted">
              {[info?.width && info.height && `${info.width}×${info.height}`, info?.format && FORMAT_NAMES[info.format], formatBytes(it.file.size)].filter(Boolean).join(" · ")}
              {it.badges?.map((b) => <span key={b} className="ml-1.5 rounded bg-panel-3 px-1 text-fg/80">{b}</span>)}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {d && <Button size="sm" variant="primary" onClick={onSave}><Download size={13} /> Download</Button>}
            {d && <IconButton label="Compare with the original" onClick={onCompare}><SplitSquareHorizontal size={15} /></IconButton>}
            {running && <IconButton label="Cancel" onClick={onCancel}><X size={15} /></IconButton>}
            {info && ["done", "kept", "error", "cancelled"].includes(it.status) && <IconButton label="Compress again with the current settings" onClick={onRetry}><RotateCcw size={14} /></IconButton>}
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
                <span className="ml-2 rounded bg-success/15 px-1.5 py-0.5 font-mono text-[11px] text-success">−{Math.round((1 - r.blob.size / it.file.size) * 100)}%</span>
                <span className="ml-2 text-[11px] text-muted">
                  {info?.format && FORMAT_NAMES[info.format] !== formatSpec(r.format).label ? `${FORMAT_NAMES[info.format]} → ` : ""}
                  {formatSpec(r.format).label} · {r.quality === null ? "lossless" : `quality ${Math.round(r.quality * 100)}`} · {r.width}×{r.height} · {r.seconds < 10 ? r.seconds.toFixed(1) : Math.round(r.seconds)} s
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
