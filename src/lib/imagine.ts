import { createServerFn } from "@tanstack/react-start";

const ASPECTS = new Set([
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "2:1",
  "1:2",
]);

export type EditInput = {
  imageDataUrl: string;
  prompt: string;
  aspectRatio: string;
  quality: "low" | "medium";
  resolution: "1k" | "2k";
};

export type EditResult =
  | { ok: true; mime: string; b64: string }
  | { ok: false; error: string };

const MAX_IMAGE = 5_500_000;
const MAX_PROMPT = 4_000;

function validate(input: unknown): EditInput {
  if (!input || typeof input !== "object") {
    throw new Error("Missing request.");
  }
  const raw = input as Record<string, unknown>;
  const imageDataUrl = raw.imageDataUrl;
  const prompt = raw.prompt;
  const aspectRatio = raw.aspectRatio;
  const quality = raw.quality;
  const resolution = raw.resolution;
  if (typeof imageDataUrl !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(imageDataUrl)) {
    throw new Error("Reference photo must be a JPEG, PNG, or WebP.");
  }
  if (imageDataUrl.length > MAX_IMAGE) {
    throw new Error("That photo is too large. Try a smaller image.");
  }
  if (typeof prompt !== "string" || prompt.trim().length < 8 || prompt.length > MAX_PROMPT) {
    throw new Error("Prompt is missing or too long.");
  }
  if (typeof aspectRatio !== "string" || !ASPECTS.has(aspectRatio)) {
    throw new Error("Unsupported aspect ratio.");
  }
  if (quality !== "low" && quality !== "medium") {
    throw new Error("Unsupported quality.");
  }
  if (resolution !== "1k" && resolution !== "2k") {
    throw new Error("Unsupported resolution.");
  }
  return {
    imageDataUrl,
    prompt: prompt.trim(),
    aspectRatio,
    quality,
    resolution,
  };
}

type ImagePayload = {
  b64_json?: string;
  url?: string;
  mime_type?: string;
};

function mimeFromDataUrl(value: string): string | null {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/.exec(value);
  return match?.[1] ?? null;
}

function stripDataUrl(value: string): { mime: string; b64: string } {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(value);
  if (!match) return { mime: "image/jpeg", b64: value };
  return { mime: match[1], b64: match[2] };
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const body = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof body.error === "string" && body.error) return body.error;
    if (body.error && typeof body.error === "object" && body.error.message) return body.error.message;
    if (body.message) return body.message;
  } catch {
    /* plain text */
  }
  return text.slice(0, 280) || `Image request failed (${res.status}).`;
}

function editBody(data: EditInput): Record<string, unknown> {
  return {
    model: "grok-imagine-image-2.0",
    prompt: data.prompt,
    image: { type: "image_url", url: data.imageDataUrl },
    aspect_ratio: data.aspectRatio,
    resolution: data.resolution,
    quality: data.quality,
    response_format: "b64_json",
    n: 1,
  };
}

async function decodeImage(payload: ImagePayload): Promise<{ mime: string; b64: string } | null> {
  if (payload.b64_json) {
    const decoded = stripDataUrl(payload.b64_json);
    const mime = payload.mime_type || mimeFromDataUrl(payload.b64_json) || decoded.mime;
    return { mime, b64: decoded.b64 };
  }
  if (payload.url) {
    const img = await fetch(payload.url);
    if (!img.ok) return null;
    const bytes = new Uint8Array(await img.arrayBuffer());
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const mime = img.headers.get("content-type")?.split(";")[0] || payload.mime_type || "image/jpeg";
    return { mime, b64: btoa(binary) };
  }
  return null;
}

async function postEdit(apiKey: string, body: Record<string, unknown>): Promise<Response> {
  return fetch("https://api.x.ai/v1/images/edits", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(110_000),
  });
}

const ORBIT_PROMPT = [
  "One continuous shot. The camera makes a single smooth 360-degree orbit around the person, constant speed, no zoom, no cuts.",
  "During the orbit the head changes direction several times: toward the person's left, then their right, a brief look up, a brief look down, then back.",
  "If a turn shows a side of the face that is not clear in the source image, assume that side is symmetric. Do not invent a new eye, ear, jaw, mole, or scar.",
  "Start on this exact framing and head angle. End on this exact same camera position, head angle, pose, expression, clothes, lighting, and background so the clip loops seamlessly.",
  "The person stays centered and full in frame. The body stays planted apart from a breath and a slight weight shift. Do not walk, do not spin the whole body, do not change identity.",
  "Silent. No speech, music, or sound effects. No text, watermark, or extra people.",
].join(" ");

export type OrbitStart = { ok: true; requestId: string } | { ok: false; error: string };

export type OrbitPoll =
  | { ok: true; status: "pending"; progress: number }
  | { ok: true; status: "done"; url: string }
  | { ok: false; error: string };

function validateStill(input: unknown): { imageDataUrl: string } {
  if (!input || typeof input !== "object") throw new Error("Missing request.");
  const imageDataUrl = (input as { imageDataUrl?: unknown }).imageDataUrl;
  if (typeof imageDataUrl !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(imageDataUrl)) {
    throw new Error("That frame could not be sent.");
  }
  if (imageDataUrl.length > MAX_IMAGE) throw new Error("That frame is too large to orbit.");
  return { imageDataUrl };
}

function validateRequestId(input: unknown): { requestId: string } {
  if (!input || typeof input !== "object") throw new Error("Missing video request.");
  const requestId = (input as { requestId?: unknown }).requestId;
  if (typeof requestId !== "string" || !/^[A-Za-z0-9-]{8,80}$/.test(requestId)) {
    throw new Error("Missing video request.");
  }
  return { requestId };
}

export const startOrbit = createServerFn({ method: "POST" })
  .validator((input: unknown) => validateStill(input))
  .handler(async ({ data }): Promise<OrbitStart> => {
    const apiKey = process.env.XAI_API_KEY;
    if (!apiKey) return { ok: false, error: "Video is not available in this environment." };
    const still = { url: data.imageDataUrl };
    let res: Response;
    try {
      res = await fetch("https://api.x.ai/v1/videos/generations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: "grok-imagine-video-1.5",
          prompt: ORBIT_PROMPT,
          image: still,
          last_frame: still,
          duration: 5,
          resolution: "720p",
        }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      return { ok: false, error: "The video request timed out before it started." };
    }
    if (!res.ok) return { ok: false, error: await errorText(res) };
    const json = (await res.json()) as { request_id?: string };
    if (!json.request_id) return { ok: false, error: "The video service did not start." };
    return { ok: true, requestId: json.request_id };
  });

export const pollOrbit = createServerFn({ method: "POST" })
  .validator((input: unknown) => validateRequestId(input))
  .handler(async ({ data }): Promise<OrbitPoll> => {
    const apiKey = process.env.XAI_API_KEY;
    if (!apiKey) return { ok: false, error: "Video is not available in this environment." };
    let res: Response;
    try {
      res = await fetch(`https://api.x.ai/v1/videos/${data.requestId}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return { ok: true, status: "pending", progress: 0 };
    }
    let json: {
      status?: string;
      progress?: number;
      video?: { url?: string };
      error?: { message?: string } | string;
    };
    try {
      json = (await res.json()) as typeof json;
    } catch {
      return { ok: false, error: "The video status could not be read." };
    }
    if (json.status === "failed" || (!res.ok && res.status !== 202)) {
      const message =
        typeof json.error === "string"
          ? json.error
          : json.error?.message || (await Promise.resolve(`Video request failed (${res.status}).`));
      return { ok: false, error: message };
    }
    if (json.status === "done") {
      const url = json.video?.url;
      if (!url) return { ok: false, error: "The orbit finished without a video." };
      return { ok: true, status: "done", url };
    }
    const progress = typeof json.progress === "number" ? json.progress : 0;
    return { ok: true, status: "pending", progress };
  });

export const imagineReady = createServerFn({ method: "GET" }).handler(() => {
  return { ok: Boolean(process.env.XAI_API_KEY) };
});

export const editIdentity = createServerFn({ method: "POST" })
  .validator((input: unknown) => validate(input))
  .handler(async ({ data }): Promise<EditResult> => {
    const apiKey = process.env.XAI_API_KEY;
    if (!apiKey) {
      return { ok: false, error: "Image generation is not available in this environment." };
    }

    const body = editBody(data);
    let lastError = "The image edit failed.";

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res: Response;
      try {
        res = await postEdit(apiKey, body);
      } catch {
        lastError = "The image request timed out. Try that frame again.";
        continue;
      }
      if (res.status === 429) {
        lastError = "The image service is busy. Wait a moment and fire again.";
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      if (!res.ok) {
        lastError = await errorText(res);
        if (res.status >= 500 && attempt === 0) continue;
        return { ok: false, error: lastError };
      }
      const json = (await res.json()) as { data?: ImagePayload[] };
      const first = json.data?.[0];
      if (!first) return { ok: false, error: "The image service returned an empty frame." };
      try {
        const image = await decodeImage(first);
        if (!image?.b64) return { ok: false, error: "The image service returned a frame that could not be read." };
        return { ok: true, mime: image.mime, b64: image.b64 };
      } catch {
        return { ok: false, error: "The finished frame could not be downloaded." };
      }
    }

    return { ok: false, error: lastError };
  });
