import { z } from "zod";

export const ReplyStyleSchema = z.strictObject({
  tone: z.enum(["formal", "casual", "neutral", "unspecified"]),
  detail: z.enum(["concise", "detailed", "balanced", "unspecified"]),
  formatting: z.enum(["bullets", "paragraphs", "mixed", "unspecified"]),
});

// Null preserves the previous value. "unspecified" explicitly withdraws it.
export const StyleChangeSchema = z.strictObject({
  tone: ReplyStyleSchema.shape.tone.nullable(),
  detail: ReplyStyleSchema.shape.detail.nullable(),
  formatting: ReplyStyleSchema.shape.formatting.nullable(),
});
export type StyleChange = z.infer<typeof StyleChangeSchema>;

function parse(raw: string | null) {
  if (!raw) return;
  try { return ReplyStyleSchema.parse(JSON.parse(raw)); } catch { return; }
}

export function readReplyStyle(raw: string | null) {
  const style = parse(raw);
  return style && Object.values(style).some(value => value !== "unspecified") ? JSON.stringify(style) : "";
}

export function mergeReplyStyle(raw: string | null, changes?: StyleChange[]) {
  if (!changes?.length) return;
  const next = parse(raw) ?? ReplyStyleSchema.parse({ tone: "unspecified", detail: "unspecified", formatting: "unspecified" });
  for (const value of changes) {
    const change = StyleChangeSchema.parse(value);
    next.tone = change.tone ?? next.tone;
    next.detail = change.detail ?? next.detail;
    next.formatting = change.formatting ?? next.formatting;
  }
  const encoded = JSON.stringify(next);
  if (encoded !== raw) return encoded;
}
