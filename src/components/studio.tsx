import { useEffect, useRef, useState } from "react";
import { Download, ImagePlus, Orbit, RefreshCw, Trash2, X } from "lucide-react";
import { editIdentity, imagineReady, pollOrbit, startOrbit, type EditResult } from "@/lib/imagine";
import { buildCaption, buildEditPrompt, safeToken } from "@/lib/identity";
import {
  ASPECTS,
  CLASS_WORDS,
  packById,
  type Aspect,
  type ClassWord,
} from "@/lib/packs";
import { zipStore } from "@/lib/zip";

type Quality = "low" | "medium";
type Resolution = "1k" | "2k";

type Settings = {
  trigger: string;
  classWord: ClassWord;
  notes: string;
  packId: string;
  aspect: Aspect;
  quality: Quality;
  resolution: Resolution;
  direction: string;
};

type Reference = { id: string; dataUrl: string };

type Frame = {
  id: string;
  index: number;
  label: string;
  caption: string;
  scene: string;
  status: "queued" | "running" | "done" | "error";
  error?: string;
  url?: string;
  blob?: Blob;
  ext?: string;
  referenceId: string;
  variant: number;
  aspect: Aspect;
  quality: Quality;
  resolution: Resolution;
  notes: string;
  direction: string;
  shot: number;
  videoUrl?: string;
  videoStatus?: "idle" | "running" | "done" | "error";
  videoError?: string;
  videoProgress?: number;
};

const SETTINGS_KEY = "kiln-settings";

const DEFAULT_SETTINGS: Settings = {
  trigger: "ohwx",
  classWord: "person",
  notes: "",
  packId: "mixed",
  aspect: "3:4",
  quality: "medium",
  resolution: "1k",
  direction: "",
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<Settings>;
    const classWord = CLASS_WORDS.includes(parsed.classWord as ClassWord)
      ? (parsed.classWord as ClassWord)
      : DEFAULT_SETTINGS.classWord;
    const aspect = ASPECTS.includes(parsed.aspect as Aspect)
      ? (parsed.aspect as Aspect)
      : DEFAULT_SETTINGS.aspect;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      classWord,
      aspect,
      quality: parsed.quality === "low" ? "low" : "medium",
      resolution: parsed.resolution === "2k" ? "2k" : "1k",
      trigger: typeof parsed.trigger === "string" ? parsed.trigger : DEFAULT_SETTINGS.trigger,
      notes: typeof parsed.notes === "string" ? parsed.notes : "",
      direction: typeof parsed.direction === "string" ? parsed.direction : "",
      packId: typeof parsed.packId === "string" ? parsed.packId : "mixed",
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function extFor(mime: string): string {
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  return "jpg";
}

async function prepareReference(file: File): Promise<string> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) && !/\.(jpe?g|png|webp)$/i.test(file.name)) {
    throw new Error("Use a JPEG, PNG, or WebP photo.");
  }
  const bitmap = await createImageBitmap(file);
  const maxEdge = 1280;
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not read that photo.");
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
  if (!blob) throw new Error("Could not prepare that photo.");
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read that photo."));
    reader.readAsDataURL(blob);
  });
}

function b64ToBlob(b64: string, mime: string): Blob {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export function Studio() {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [ready, setReady] = useState<boolean | null>(null);
  const [reference, setReference] = useState<Reference | null>(null);
  const [photoError, setPhotoError] = useState("");
  const [frames, setFrames] = useState<Frame[]>([]);
  const [references, setReferences] = useState<Record<string, string>>({});
  const [variant, setVariant] = useState(0);
  const [armClear, setArmClear] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [zipping, setZipping] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const nextIndex = useRef(1);
  const queue = useRef<Array<() => Promise<void>>>([]);
  const activeJobs = useRef(0);
  const urls = useRef<string[]>([]);
  const orbitLock = useRef(false);
  const referenceStore = useRef<Record<string, string>>({});

  useEffect(() => {
    setSettings(loadSettings());
    let cancelled = false;
    imagineReady()
      .then((result) => {
        if (!cancelled) setReady(result.ok);
      })
      .catch(() => {
        if (!cancelled) setReady(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }, [settings]);

  useEffect(() => {
    const held = urls.current;
    return () => {
      for (const url of held) URL.revokeObjectURL(url);
    };
  }, []);

  const pack = packById(settings.packId);
  const doneCount = frames.filter((frame) => frame.status === "done").length;
  const running = frames.some((frame) => frame.status === "queued" || frame.status === "running");
  const openFrame = frames.find((frame) => frame.id === openId) ?? null;

  function patch(partial: Partial<Settings>) {
    setSettings((current) => ({ ...current, ...partial }));
  }

  function pump() {
    while (activeJobs.current < 2 && queue.current.length > 0) {
      const job = queue.current.shift();
      if (!job) return;
      activeJobs.current += 1;
      void job().finally(() => {
        activeJobs.current -= 1;
        pump();
      });
    }
  }

  function enqueue(frame: Frame) {
    queue.current.push(async () => {
      setFrames((current) =>
        current.map((item) =>
          item.id === frame.id ? { ...item, status: "running", error: undefined } : item,
        ),
      );
      const source = referenceStore.current[frame.referenceId];
      if (!source) {
        setFrames((current) =>
          current.map((item) =>
            item.id === frame.id
              ? { ...item, status: "error", error: "The reference photo is missing." }
              : item,
          ),
        );
        return;
      }
      let result: EditResult;
      try {
        result = await editIdentity({
          data: {
            imageDataUrl: source,
            prompt: buildEditPrompt({
              scene: frame.scene,
              notes: frame.notes,
              direction: frame.direction,
              variant: frame.variant,
              shot: frame.shot,
            }),
            aspectRatio: frame.aspect,
            quality: frame.quality,
            resolution: frame.resolution,
          },
        });
      } catch (error) {
        result = {
          ok: false,
          error: error instanceof Error ? error.message : "That frame failed.",
        };
      }
      if (!result.ok) {
        setFrames((current) =>
          current.map((item) =>
            item.id === frame.id ? { ...item, status: "error", error: result.error } : item,
          ),
        );
        return;
      }
      const blob = b64ToBlob(result.b64, result.mime);
      const url = URL.createObjectURL(blob);
      urls.current.push(url);
      setFrames((current) =>
        current.map((item) => {
          if (item.id !== frame.id) return item;
          if (item.url) URL.revokeObjectURL(item.url);
          return { ...item, status: "done", url, blob, ext: extFor(result.mime), error: undefined };
        }),
      );
    });
    pump();
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setPhotoError("");
    try {
      const dataUrl = await prepareReference(file);
      const id = crypto.randomUUID();
      referenceStore.current[id] = dataUrl;
      setReference({ id, dataUrl });
      setReferences((current) => ({ ...current, [id]: dataUrl }));
    } catch (error) {
      setPhotoError(error instanceof Error ? error.message : "Could not use that photo.");
    }
  }

  function fire() {
    if (!reference || running) return;
    const trigger = settings.trigger.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,40}$/.test(trigger)) {
      setPhotoError("Trigger token: letters, numbers, spaces. Start with a letter or number.");
      return;
    }
    setPhotoError("");
    setArmClear(false);
    const batchVariant = variant;
    setVariant((value) => value + 1);
    const created: Frame[] = pack.scenes.map((scene, shot) => {
      const index = nextIndex.current;
      nextIndex.current += 1;
      return {
        id: crypto.randomUUID(),
        index,
        label: scene.label,
        caption: buildCaption({
          trigger,
          classWord: settings.classWord,
          notes: settings.notes,
          caption: scene.caption,
          shot,
        }),
        scene: scene.scene,
        status: "queued",
        referenceId: reference.id,
        variant: batchVariant,
        aspect: settings.aspect,
        quality: settings.quality,
        resolution: settings.resolution,
        notes: settings.notes,
        direction: settings.direction,
        shot,
      };
    });
    setFrames((current) => [...current, ...created]);
    for (const frame of created) enqueue(frame);
  }

  function release(url?: string) {
    if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
  }

  async function orbit(frame: Frame) {
    if (!frame.blob || frame.videoStatus === "running" || orbitLock.current) return;
    orbitLock.current = true;
    const id = frame.id;
    setFrames((current) =>
      current.map((item) =>
        item.id === id ? { ...item, videoStatus: "running", videoError: undefined, videoProgress: 0 } : item,
      ),
    );
    const fail = (message: string) => {
      setFrames((current) =>
        current.map((item) =>
          item.id === id ? { ...item, videoStatus: "error", videoError: message } : item,
        ),
      );
    };
    try {
      const bitmap = await createImageBitmap(frame.blob);
      const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not read that frame.");
      ctx.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      const still = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
      if (!still) throw new Error("Could not read that frame.");
      const imageDataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("Could not read that frame."));
        reader.readAsDataURL(still);
      });
      const started = await startOrbit({ data: { imageDataUrl } });
      if (!started.ok) {
        fail(started.error);
        return;
      }
      for (let attempt = 0; attempt < 45; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 4000));
        const polled = await pollOrbit({ data: { requestId: started.requestId } });
        if (!polled.ok) {
          fail(polled.error);
          return;
        }
        if (polled.status === "pending") {
          setFrames((current) =>
            current.map((item) =>
              item.id === id ? { ...item, videoStatus: "running", videoProgress: polled.progress } : item,
            ),
          );
          continue;
        }
        let playUrl = polled.url;
        try {
          const media = await fetch(polled.url);
          if (media.ok) {
            const blob = await media.blob();
            playUrl = URL.createObjectURL(blob);
            urls.current.push(playUrl);
          }
        } catch {
          playUrl = polled.url;
        }
        setFrames((current) =>
          current.map((item) => {
            if (item.id !== id) return item;
            release(item.videoUrl);
            return {
              ...item,
              videoStatus: "done",
              videoUrl: playUrl,
              videoError: undefined,
              videoProgress: 100,
            };
          }),
        );
        return;
      }
      fail("The orbit is taking too long. Open the frame and try again.");
    } catch (error) {
      fail(error instanceof Error ? error.message : "The orbit failed.");
    } finally {
      orbitLock.current = false;
    }
  }

  function retry(frame: Frame) {
    if (frame.status === "running" || frame.status === "queued") return;
    const next = { ...frame, variant: frame.variant + 4 };
    setFrames((current) =>
      current.map((item) => (item.id === frame.id ? { ...next, status: "queued", error: undefined } : item)),
    );
    enqueue(next);
  }

  function removeFrame(frame: Frame) {
    release(frame.url);
    release(frame.videoUrl);
    setFrames((current) => current.filter((item) => item.id !== frame.id));
    if (openId === frame.id) setOpenId(null);
  }

  function clearSet() {
    if (!armClear) {
      setArmClear(true);
      return;
    }
    for (const frame of frames) {
      release(frame.url);
      release(frame.videoUrl);
    }
    setFrames([]);
    setArmClear(false);
    setOpenId(null);
    nextIndex.current = 1;
  }

  async function download() {
    const readyFrames = frames.filter((frame) => frame.status === "done" && frame.blob);
    if (readyFrames.length === 0) return;
    setZipping(true);
    try {
      const token = safeToken(settings.trigger);
      const entries: { name: string; data: Uint8Array }[] = [];
      const manifest: { file: string; caption: string; label: string }[] = [];
      for (const frame of readyFrames) {
        const stem = `${token}_${String(frame.index).padStart(4, "0")}`;
        const ext = frame.ext ?? "jpg";
        const bytes = new Uint8Array(await frame.blob!.arrayBuffer());
        entries.push({ name: `${stem}.${ext}`, data: bytes });
        const caption = new TextEncoder().encode(frame.caption);
        entries.push({ name: `${stem}.txt`, data: caption });
        manifest.push({ file: `${stem}.${ext}`, caption: frame.caption, label: frame.label });
      }
      const readme = new TextEncoder().encode(
        [
          "Kiln set",
          `Trigger: ${settings.trigger.trim()}`,
          `Class: ${settings.classWord}`,
          "",
          "Each image is paired with a .txt caption of the same name.",
          "Delete frames whose face drifted before you train.",
          "Repeat is up to your trainer. This zip is the dataset, not a trained LoRA.",
          "",
        ].join("\n"),
      );
      entries.push({ name: "README.txt", data: readme });
      entries.push({
        name: "manifest.json",
        data: new TextEncoder().encode(JSON.stringify({ trigger: settings.trigger.trim(), class: settings.classWord, frames: manifest }, null, 2)),
      });
      const blob = zipStore(entries);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `kiln-${token}.zip`;
      link.click();
      URL.revokeObjectURL(url);
    } finally {
      setZipping(false);
    }
  }

  const triggerOk = /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,40}$/.test(settings.trigger.trim());
  const canFire = Boolean(reference) && triggerOk && ready === true && !running;

  return (
    <div className="flex min-h-dvh flex-col lg:h-dvh lg:overflow-hidden">
      <header className="mx-auto flex w-full max-w-6xl shrink-0 items-end justify-between gap-4 px-4 pt-5 pb-3">
        <div>
          <p className="text-xs font-medium tracking-widest text-muted uppercase">Identity sets</p>
          <h1 className="mt-1 text-4xl text-fg">Kiln</h1>
        </div>
        <p className="max-w-56 text-right text-sm text-muted tabular-nums">
          {doneCount > 0 ? `${doneCount} kept ${doneCount === 1 ? "frame" : "frames"}` : "No frames yet"}
        </p>
      </header>

      <main className="mx-auto grid w-full max-w-6xl flex-1 gap-6 px-4 pb-28 lg:min-h-0 lg:grid-cols-12 lg:overflow-hidden lg:pb-4">
        <aside className="flex flex-col gap-5 lg:col-span-4 lg:overflow-y-auto lg:pr-2 lg:pb-4">
          <p className="text-sm text-muted">
            One photo in. Eight new photographs out — different light, places, and actions, face held still.
            Each frame is an edit of your picture, not a new person invented from a description.
          </p>

          {ready === false && (
            <p className="rounded-xl border border-line bg-surface px-3 py-3 text-sm text-danger">
              Image generation is not available in this environment.
            </p>
          )}

          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              void onFile(event.dataTransfer.files[0]);
            }}
            className="flex min-h-36 items-center gap-4 rounded-3xl border border-dashed border-line bg-surface p-3 text-left"
          >
            {reference ? (
              <img
                src={reference.dataUrl}
                alt="Reference portrait"
                className="h-28 w-20 rounded-xl object-cover"
              />
            ) : (
              <span className="flex h-28 w-20 items-center justify-center rounded-xl bg-elevated text-muted">
                <ImagePlus strokeWidth={1.5} />
              </span>
            )}
            <span>
              <span className="block text-sm font-medium text-fg">
                {reference ? "Replace reference" : "Upload one photo"}
              </span>
              <span className="mt-1 block text-sm text-muted">
                A clear face, JPEG, PNG, or WebP. It is sent to make this batch and not stored.
              </span>
            </span>
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="sr-only"
            onChange={(event) => {
              void onFile(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
          {photoError && <p className="text-sm text-danger">{photoError}</p>}

          <label className="flex flex-col gap-2 text-sm">
            <span className="font-medium text-fg">Trigger token</span>
            <input
              className="field"
              value={settings.trigger}
              maxLength={41}
              spellCheck={false}
              onChange={(event) => patch({ trigger: event.target.value })}
              aria-describedby="token-help"
            />
            <span id="token-help" className="text-muted">
              A rare word the trainer will bind to this face. Captions start with it. Files use{" "}
              <span className="font-mono text-fg">{safeToken(settings.trigger)}</span>.
            </span>
          </label>

          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-medium">Class word</legend>
            <div className="flex flex-wrap gap-2">
              {CLASS_WORDS.map((word) => (
                <button
                  key={word}
                  type="button"
                  className="chip"
                  data-on={settings.classWord === word}
                  onClick={() => patch({ classWord: word })}
                >
                  {word}
                </button>
              ))}
            </div>
          </fieldset>

          <div className="hidden flex-col gap-2 lg:flex">
            <button type="button" className="btn btn-primary w-full" disabled={!canFire} onClick={fire}>
              {running ? "Developing 8 frames" : "Fire 8 frames"}
            </button>
            <p className="text-xs text-muted">
              Eight image edits on your xAI quota. Another fire is a new moment of the same sheet.
            </p>
          </div>

          <label className="flex flex-col gap-2 text-sm">
            <span className="font-medium">Stable traits</span>
            <input
              className="field"
              value={settings.notes}
              placeholder="short brown hair, round glasses"
              onChange={(event) => patch({ notes: event.target.value })}
            />
            <span className="text-muted">Optional. Repeated in every caption and locked in the edit.</span>
          </label>

          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-medium">Sheet</legend>
            <div className="flex flex-wrap gap-2">
              {["mixed", "light", "places", "motion", "angles"].map((id) => {
                const item = packById(id);
                return (
                  <button
                    key={id}
                    type="button"
                    className="chip"
                    data-on={settings.packId === id}
                    onClick={() => patch({ packId: id })}
                  >
                    {item.name}
                  </button>
                );
              })}
            </div>
            <p className="text-sm text-muted">{pack.blurb}</p>
            <p className="text-sm text-muted">
              Each frame turns the head a different way. A side the photo does not show is treated as symmetric.
            </p>
          </fieldset>

          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-medium">Frame</legend>
            <div className="flex flex-wrap gap-2">
              {ASPECTS.map((aspect) => (
                <button
                  key={aspect}
                  type="button"
                  className="chip"
                  data-on={settings.aspect === aspect}
                  onClick={() => patch({ aspect })}
                >
                  {aspect}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="chip"
                data-on={settings.quality === "medium"}
                onClick={() => patch({ quality: "medium" })}
              >
                Studio
              </button>
              <button
                type="button"
                className="chip"
                data-on={settings.quality === "low"}
                onClick={() => patch({ quality: "low" })}
              >
                Draft
              </button>
              <button
                type="button"
                className="chip"
                data-on={settings.resolution === "1k"}
                onClick={() => patch({ resolution: "1k" })}
              >
                1K
              </button>
              <button
                type="button"
                className="chip"
                data-on={settings.resolution === "2k"}
                onClick={() => patch({ resolution: "2k" })}
              >
                2K
              </button>
            </div>
          </fieldset>

          <label className="flex flex-col gap-2 text-sm">
            <span className="font-medium">Extra direction</span>
            <textarea
              className="field min-h-20 py-2"
              value={settings.direction}
              placeholder="plain clothes, no jewelry, indoor only"
              onChange={(event) => patch({ direction: event.target.value })}
            />
          </label>

        </aside>

        <section className="lg:col-span-8 lg:overflow-y-auto lg:pb-4">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-2xl">Contact sheet</h2>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={frames.length === 0 || running}
                onClick={clearSet}
              >
                {armClear ? "Confirm clear" : "Clear"}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={doneCount === 0 || zipping}
                onClick={() => void download()}
              >
                <Download size={16} strokeWidth={1.75} />
                {zipping ? "Packing" : "Download zip"}
              </button>
            </div>
          </div>

          {frames.length === 0 ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {pack.scenes.map((scene, index) => (
                <article
                  key={scene.id}
                  className="flex min-h-40 flex-col justify-between rounded-2xl border border-line bg-surface p-3"
                >
                  <p className="text-xs text-muted tabular-nums">{String(index + 1).padStart(2, "0")}</p>
                  <div>
                    <p className="text-sm text-fg">{scene.label}</p>
                    <p className="mt-1 line-clamp-3 text-xs text-muted">
                      {buildCaption({
                        trigger: settings.trigger.trim() || "token",
                        classWord: settings.classWord,
                        notes: settings.notes,
                        caption: scene.caption,
                        shot: index,
                      })}
                    </p>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {frames.map((frame) => (
                <article key={frame.id} className="frame-in flex flex-col rounded-2xl border border-line bg-surface p-2">
                  <button
                    type="button"
                    className={`relative block w-full overflow-hidden rounded-lg bg-elevated text-left ${frame.status === "queued" || frame.status === "running" ? "animate-pulse" : ""}`}
                    style={{ aspectRatio: frame.aspect.replace(":", " / ") }}
                    onClick={() => frame.url && setOpenId(frame.id)}
                    disabled={!frame.url}
                  >
                    {frame.url ? (
                      <img src={frame.url} alt={frame.label} className="h-full w-full object-cover" />
                    ) : (
                      <span className="flex h-full items-end p-2 text-xs text-muted">
                        {frame.status === "error" ? "Failed" : frame.status === "running" ? "Developing" : "Queued"}
                      </span>
                    )}
                  </button>
                  <div className="mt-2 flex items-start justify-between gap-2 px-1">
                    <div>
                      <p className="text-xs text-muted tabular-nums">{String(frame.index).padStart(4, "0")}</p>
                      <p className="text-sm text-fg">{frame.label}</p>
                    </div>
                    <div className="flex">
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        aria-label={`Redo ${frame.label}`}
                        disabled={frame.status === "running" || frame.status === "queued"}
                        onClick={() => retry(frame)}
                      >
                        <RefreshCw size={16} strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        aria-label={`Remove ${frame.label}`}
                        onClick={() => removeFrame(frame)}
                      >
                        <Trash2 size={16} strokeWidth={1.75} />
                      </button>
                    </div>
                  </div>
                  {frame.error && <p className="px-1 text-xs text-danger">{frame.error}</p>}
                  <label className="mt-1 flex flex-col gap-1 px-1 pb-1 text-xs text-muted">
                    Caption
                    <textarea
                      className="field min-h-20 py-2 text-sm text-fg"
                      value={frame.caption}
                      onChange={(event) =>
                        setFrames((current) =>
                          current.map((item) =>
                            item.id === frame.id ? { ...item, caption: event.target.value } : item,
                          ),
                        )
                      }
                    />
                  </label>
                </article>
              ))}
            </div>
          )}
        </section>
      </main>

      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-bg px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] lg:hidden">
        <button type="button" className="btn btn-primary w-full" disabled={!canFire} onClick={fire}>
          {running ? "Developing 8 frames" : "Fire 8 frames"}
        </button>
      </div>

      {openFrame?.url && (
        <div
          className="fixed inset-0 z-30 flex items-end justify-center bg-bg/90 p-4 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label={openFrame.label}
        >
          <button
            type="button"
            className="btn btn-ghost btn-icon absolute top-4 right-4"
            aria-label="Close"
            onClick={() => setOpenId(null)}
          >
            <X size={18} />
          </button>
          <div className="flex w-full max-w-4xl flex-col gap-3">
            <div className="grid gap-4 sm:grid-cols-[8rem_1fr] sm:items-start">
              {references[openFrame.referenceId] && (
                <img
                  src={references[openFrame.referenceId]}
                  alt="Reference used for this frame"
                  className="h-28 w-20 rounded-xl object-cover sm:h-auto sm:w-full"
                />
              )}
              {openFrame.videoUrl ? (
                <video
                  key={openFrame.videoUrl}
                  src={openFrame.videoUrl}
                  className="max-h-[70dvh] w-full rounded-2xl bg-elevated object-contain"
                  controls
                  loop
                  muted
                  autoPlay
                  playsInline
                />
              ) : (
                <img
                  src={openFrame.url}
                  alt={openFrame.label}
                  className="max-h-[70dvh] w-full rounded-2xl object-contain"
                />
              )}
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <button
                type="button"
                className="btn btn-primary"
                disabled={openFrame.videoStatus === "running" || !openFrame.blob || ready === false}
                onClick={() => void orbit(openFrame)}
              >
                <Orbit size={16} strokeWidth={1.75} />
                {openFrame.videoStatus === "running"
                  ? "Circling"
                  : openFrame.videoUrl
                    ? "Orbit again"
                    : "Orbit 360"}
              </button>
              <p className="text-sm text-muted">
                {openFrame.videoStatus === "running"
                  ? `Camera is circling${openFrame.videoProgress ? `, ${Math.round(openFrame.videoProgress)}%` : ""}.`
                  : "One 5-second loop. The camera circles once, the head turns through several directions, and both land back on this frame."}
              </p>
            </div>
            {openFrame.videoError && <p className="text-sm text-danger">{openFrame.videoError}</p>}
          </div>
        </div>
      )}
      <p className="sr-only" aria-live="polite">
        {running ? `Developing frames. ${doneCount} ready.` : `${doneCount} frames ready.`}
      </p>
    </div>
  );
}
