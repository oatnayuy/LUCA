// Sequence annotations belong to the memory writer. Clean before truncating a
// result so that a length limit cannot split a marker in half.
// Generated notes sometimes change the brackets or print a bare reference.
// Limit bare matches to standalone tokens, preserving words such as 工序2.
const wrappedOrder = /[〔【（(\[]\s*序\s*(?:[0-9０-９]+|N)\s*[〕】）)\]]/giu;
const standaloneOrder = /(?<![\p{L}\p{N}])序[ \t]*(?:[0-9０-９]+|N)(?![A-Za-z0-9０-９])(?:[：:][ \t]*)?/giu;

export function publicMemory(text: string) {
  return text.replace(wrappedOrder, "").replace(standaloneOrder, "").trim();
}

export function noMemoryReply(request: string) {
  return /\p{Script=Han}/u.test(request)
    ? "这次没能从当前会话可用的记忆里查到依据，暂时无法确认你问的信息。"
    : "I couldn't verify that from the memories available in this conversation.";
}

export const noEvidence = { status: "no_evidence" } as const;

// Keep the raw receipt for auditing. Show the model the limits of a ranked
// search, both when a tool returns and when a previous turn is replayed.
export function recallForModel<T>(value: T) {
  return typeof value === "string"
    ? { coverage: "partial", can_rule_out_other_records: false, matches: value }
    : value;
}

export function isNoEvidence(value: unknown) {
  return !!value && typeof value === "object" && "status" in value && value.status === noEvidence.status;
}

export const digest = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
