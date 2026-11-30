// Three UTF-8 bytes per token is a conservative planning heuristic for common chat text.
export function estimateTokens(value: unknown) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return Math.ceil(Buffer.byteLength(serialized, "utf8") / 3);
}
