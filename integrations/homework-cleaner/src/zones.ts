/**
 * Zones from the AI service: the model locates handwriting (student answers, teacher marks, names) and answers with
 * boxes in a 0..1000 grid; they become zones in page fractions, padded because a model's coordinates are approximate.
 * They are proposals: the user checks them before anything is erased, and printed structure is kept even inside.
 */
export interface Zone { x: number; y: number; w: number; h: number; mode: "clear" | "color"; review?: boolean; source?: "ai" | "local" | "user" }

export const AI_INSTRUCTIONS = [
  "The image is a photographed school worksheet. Find every handwritten mark on it:",
  "the student's answers (pencil or pen), the teacher's marks (grades, ticks, crosses, circles, underlines, corrections,",
  "comments, often red, green or pink), and handwritten names. Do not include printed text, printed lines, boxes,",
  "pictures or printed header bars. Give one box per handwritten answer or mark, tight around its ink, as integers",
  "from 0 to 1000 relative to the image width (x) and height (y). Set overPrint to true when the mark is drawn over",
  "printed text (a circled or crossed-out printed word).",
].join(" ");

const coord = { type: "integer", minimum: 0, maximum: 1000 };
export const AI_SCHEMA = {
  type: "object",
  properties: {
    zones: {
      type: "array",
      maxItems: 150,
      items: {
        type: "object",
        properties: {
          x0: coord, y0: coord, x1: coord, y1: coord,
          kind: { type: "string", enum: ["answer", "teacher", "name", "other"] },
          ink: { type: "string", enum: ["pencil", "black", "blue", "red", "green", "pink", "other"] },
          overPrint: { type: "boolean" },
        },
        required: ["x0", "y0", "x1", "y1", "kind", "ink", "overPrint"],
        additionalProperties: false,
      },
    },
  },
  required: ["zones"],
  additionalProperties: false,
} as const;

export interface AiAnswer {
  zones: { x0: number; y0: number; x1: number; y1: number; kind: string; ink: string; overPrint: boolean }[];
}
const COLOURED = new Set(["blue", "red", "green", "pink"]);

/** AI boxes → zones (fractions), padded by `pad` pixels-equivalent of a 1400 px wide page, clipped, tiny ones dropped. */
export function aiZones(a: AiAnswer, size: { width: number; height: number }, pad = 10): Zone[] {
  const px = pad / 1400;
  const py = (pad / 1400) * (size.width / size.height);
  const out: Zone[] = [];
  for (const z of a.zones) {
    // a box of a few units is noise (a dot the model saw), not a mark
    if (Math.abs(z.x1 - z.x0) < 3 || Math.abs(z.y1 - z.y0) < 3) continue;
    const x0 = Math.min(z.x0, z.x1) / 1000 - px, x1 = Math.max(z.x0, z.x1) / 1000 + px;
    const y0 = Math.min(z.y0, z.y1) / 1000 - py, y1 = Math.max(z.y0, z.y1) / 1000 + py;
    const x = Math.max(0, x0), y = Math.max(0, y0);
    const w = Math.min(1, x1) - x, h = Math.min(1, y1) - y;
    // Over printed text: a coloured mark is removed by colour (the print stays); a black or pencil one can't be told
    // from the print, so the zone is flagged for the user to check.
    const color = z.overPrint && COLOURED.has(z.ink);
    out.push({ x, y, w, h, mode: color ? "color" : "clear", source: "ai", ...(z.overPrint && !color ? { review: true } : {}) });
  }
  return out;
}
