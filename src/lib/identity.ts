import type { ClassWord } from "@/lib/packs";

const SALTS = [
  "A distinct moment, not a duplicate of any previous frame.",
  "A few seconds later, weight shifted, a new shutter click.",
  "Another genuine instant from the same setup.",
  "Fresh timing, same situation, not a copy.",
];

/** One facing per frame in an 8-shot sheet. Order is the shot index. */
export const HEAD_TURNS = [
  {
    prompt:
      "Head facing the camera, level, eyes to the lens. This facing replaces any head direction written in the scene.",
    caption: "facing camera",
  },
  {
    prompt:
      "Head turned about forty degrees to the person's own left, a three-quarter view, eyes toward the lens. This facing replaces any head direction written in the scene.",
    caption: "head turned left, three-quarter",
  },
  {
    prompt:
      "Head turned about forty degrees to the person's own right, a three-quarter view, eyes toward the lens. This facing replaces any head direction written in the scene.",
    caption: "head turned right, three-quarter",
  },
  {
    prompt:
      "Head in a near profile, turned toward the person's own left, looking off that way. This facing replaces any head direction written in the scene.",
    caption: "near profile looking left",
  },
  {
    prompt:
      "Head in a near profile, turned toward the person's own right, looking off that way. This facing replaces any head direction written in the scene.",
    caption: "near profile looking right",
  },
  {
    prompt:
      "Chin raised, head tilted up, eyes just above the lens. This facing replaces any head direction written in the scene.",
    caption: "head tilted up",
  },
  {
    prompt:
      "Chin lowered, head tilted down, eyes a little below the lens and slightly aside. This facing replaces any head direction written in the scene.",
    caption: "head tilted down",
  },
  {
    prompt:
      "Body angled away, head turned back over the shoulder toward the camera. This facing replaces any head direction written in the scene.",
    caption: "looking over the shoulder",
  },
] as const;

export function headTurn(shot: number) {
  const index = ((shot % HEAD_TURNS.length) + HEAD_TURNS.length) % HEAD_TURNS.length;
  return HEAD_TURNS[index];
}

export function buildEditPrompt(opts: {
  scene: string;
  notes: string;
  direction: string;
  variant: number;
  shot: number;
}): string {
  const traits = opts.notes.trim();
  const direction = opts.direction.trim();
  const salt = SALTS[Math.abs(opts.variant) % SALTS.length];
  const turn = headTurn(opts.shot);
  return [
    "Create a new photoreal photograph of the exact same person shown in the reference image.",
    "Lock facial identity. Keep the same face shape, eye shape and color, eyebrows, nose, lips, jawline, ears, skin tone, age, facial hair, and every mole, scar, or freckle that is visible in the reference.",
    "Change the head direction from the reference. Do not copy the reference pose.",
    turn.prompt,
    "If that turn shows a side of the face the reference does not clearly show, assume the face is symmetric on that side. Do not invent a new eye, ear, jaw, mole, or scar there.",
    "Do not beautify, de-age, reshape, change ethnicity, or swap in a similar-looking person.",
    "Do not copy the reference crop, background, lighting, or clothing.",
    "Keep the same body type and age.",
    traits ? `Stable traits that must stay true: ${traits}.` : "",
    `New photograph: ${opts.scene}`,
    direction ? `Additional direction: ${direction}.` : "",
    "Exactly one person. No second face, no mirror twin, no collage, no contact sheet.",
    "Natural skin with pores, not plastic or airbrushed. No text, watermark, logo, or border.",
    salt,
  ]
    .filter(Boolean)
    .join(" ");
}

export function buildCaption(opts: {
  trigger: string;
  classWord: ClassWord;
  notes: string;
  caption: string;
  shot: number;
}): string {
  const parts = [opts.trigger.trim(), opts.classWord];
  const notes = opts.notes.trim();
  if (notes) parts.push(notes);
  parts.push(opts.caption);
  parts.push(headTurn(opts.shot).caption);
  return parts.join(", ");
}

export function safeToken(trigger: string): string {
  const slug = trigger
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "subject";
}
