const base = "https://ark.cn-beijing.volces.com/api/v3";
const key = process.env.ARK_API_KEY;
if (!key) throw new Error("ARK_API_KEY is required");

function ark(path: string, body: object, signal: AbortSignal) {
  return fetch(base + path, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
}

Bun.serve({
  port: 8080,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/health") return new Response("ok");
    if (request.method !== "POST") return new Response(null, { status: 404 });
    if (!["/v1/chat/completions", "/v1/embeddings"].includes(path)) return new Response(null, { status: 404 });

    try {
      const body = await request.json();
      if (path === "/v1/chat/completions") {
        const { reasoning_effort: _reasoningEffort, ...chat } = body;
        const upstream = await ark("/chat/completions", { ...chat, thinking: { type: "disabled" } }, request.signal);
        // Fetch decodes the upstream body even though compression headers still describe the wire bytes.
        return new Response(upstream.body, {
          status: upstream.status,
          headers: { "Content-Type": upstream.headers.get("Content-Type") ?? "application/json" },
        });
      }

      // Ark's multimodal endpoint builds one vector per request. Preserve OpenAI batch order.
      const inputs = typeof body.input === "string" ? [body.input] : body.input;
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > 10 ||
          inputs.some((text) => typeof text !== "string")) {
        return Response.json({ error: { message: "Expected up to 10 texts" } }, { status: 400 });
      }
      const vectors = await Promise.all(inputs.map(async (text) => {
        const response = await ark("/embeddings/multimodal", {
          model: body.model,
          input: [{ type: "text", text }],
          dimensions: 1024,
        }, request.signal);
        const result = await response.json();
        if (!response.ok || !Array.isArray(result.data?.embedding) || result.data.embedding.length !== 1024) {
          throw new Error(`Ark embedding response: ${response.status} ${result.error?.code ?? "invalid_vector"}`);
        }
        return { embedding: result.data.embedding, tokens: result.usage?.prompt_tokens ?? 0 };
      }));
      const tokens = vectors.reduce((sum, vector) => sum + vector.tokens, 0);
      return Response.json({
        object: "list", model: body.model,
        data: vectors.map(({ embedding }, index) => ({ object: "embedding", index, embedding })),
        usage: { prompt_tokens: tokens, total_tokens: tokens },
      });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Ark embedding response: ")) console.error(error.message);
      return Response.json({ error: { message: "Ark provider request failed" } }, { status: 502 });
    }
  },
});
