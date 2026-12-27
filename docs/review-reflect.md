# Scoped Reflect on Hindsight 1.3.2

The private, single-tenant Hindsight Compose stack mounts `infra/luca_review.py` as an HTTP extension. Recreate this service before enabling LUCA review. Keep it private to the trusted backend. The stock server has no ID allowlist for Reflect. If the extension is unavailable, fail closed. Never fall back to account-wide recall. Do not expose this route or Hindsight to end users. Custom policy and tenant plugins are unsupported and the route refuses them. The bundled configuration disables persistent LLM tracing for the HS instance, including non-review operations.

LUCA authorizes each row and sends a nonce, ordered UUIDs and content stamps, plus the catalog and review contract. Inside the native Reflect agent, recall is exhaustive exact-ID retrieval via Hindsight get_memory_units. It does not rank a larger set. The extension checks the scope before generation and again inside the tool. It reads only the indicated account and its review bank. No text is retained by the extension, no tag changes are needed and no documents, related memories, pages or observations can be fetched by the model. A 23 second deadline bounds the request. The record cap and a 16000-token guard fail closed on oversized sets.

Local fact and signal numbers are separate. Every cited number must resolve to a retrieved row selected by native done. The raw JSON answer and subsequent schema extraction must agree. Zero in replaces means no pending draft to replace. LUCA still audits each rule against all signals and rechecks visibility before publication and use. Model output cannot authorize a page or an action. A valid empty result may complete a revision. Invalid output leaves it incomplete under the existing bounded retry policy.

The HTTP extension interface is supported, but the agent and provider imports are pinned implementation APIs. Before upgrading verify the native tool trace, returned selected IDs, scope isolation, deletion fences, strict output schema and timeout behavior. Keep the read-only mount and disable prompt storage in any external telemetry.

## Lightweight mode

With the legacy scheduler disabled, both off and on use ordinary extraction. One qualifier per turn may be attached to its admitted world fact. The server seals it into the admission stamp. Main-only defaults use a version fence containing a time and a digest. Room-only directives and reply style stay with their normal owners. The main model receives bounded, conditional data and decides applicability. Never rely on preferences for authorization.

Background review can suggest notes or return numbered citations for repeated choices or a newer correction. The suggestion pool retains only short-lived hashes. An incomplete window, missing ownership, withdrawal, conflict or unknown value fails closed. A compare, split or archive choice is advisory only. No automatic merge, editing, archive, skill or personality change. Inspect in Main with 查看学习记录. 撤回复盘 and 禁止学习 take the displayed identifier. Deleting original material is a separate memory operation.

Old signals and decisions remain readable for management. No legacy defaults are injected in configured mode. actionProposals is experimental and off by default. It permits technical receipts and pending suggestions only. Never enable the separate legacy job with the new worker.
