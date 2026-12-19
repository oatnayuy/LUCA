# Runtime and deployment

Use the [Docker deployment](deployment.md) to run the complete stack or the [manual quick start](../README.md#quick-start) to run Bun on the host. The [gateway and worker](../src/gateway/runtime.ts) share the same database, Redis namespace, model configuration, and memory service. Use a separate PostgreSQL database for each environment. Changing `REDIS_PREFIX` alone leaves the task tables shared.

## Upgrading an existing deployment

For an installation created by `./deploy.sh`, follow the [Docker upgrade procedure](deployment.md#upgrade-and-stop). The settings below apply to manually managed services.

- Preserve `DATABASE_URL`, `REDIS_URL`, and `REDIS_PREFIX`. LUCA derives queue names and memory partitions from the prefix.
- If the Compose project name has changed, set `LUCA_STACK_ID` to the previous base project name. Match `LUCA_DB_USER`, `LUCA_DB_PASSWORD`, `LUCA_DB_NAME`, and `TEST_DATABASE_URL` to the existing installation. Run `bun run db:migrate` before restarting both processes.
- Check `LLM_*` and `EVAL_*` settings against [the example environment](../.env.example). Reissue tokens that use an older audience with `aud: "luca"`.
- Check which embedding model created the existing Hindsight index. The [current stack](../compose.hindsight.yml) uses the `qwen3_06b_1024` volume. The [legacy Ark stack](../infra/compose.hindsight-ark.yml) uses the `data` volume. Both models produce 1,024-dimensional vectors in different vector spaces. Reindex older facts before searching them with the new model.

The two memory stacks share port `18888`. To access a legacy index, supply the original credentials and switch stacks from the repository root. Preserve the volumes by omitting `-v`.

```sh
docker compose -f compose.hindsight.yml down
docker compose --project-directory . -f infra/compose.hindsight-ark.yml up -d
```

To switch back, run `down` with the legacy file and `up -d` with the current file.

## Models and memory providers

Configure the primary and fallback models as `provider:model-id`. The [provider adapter](../src/llm/provider.ts) reads credentials for each selected provider.

| Provider prefix | Required configuration |
| --- | --- |
| `openai:` | `OPENAI_API_KEY` |
| `anthropic:` | `ANTHROPIC_API_KEY` |
| `compatible:` | `OPENAI_COMPATIBLE_BASE_URL` and `OPENAI_COMPATIBLE_API_KEY` |
| `ark:` | `ARK_API_KEY` or the legacy `API_KEY`. Set `ARK_BASE_URL` to override the endpoint. |

`LLM_GATE_MODEL` defaults to `LLM_PRIMARY_MODEL`. `LLM_DISCOVERY_MODEL` inherits the gate model, and `LLM_SUMMARY_MODEL` inherits `LLM_FALLBACK_MODEL`. The example uses `gpt-5.4-mini` for chat and classification, and `gpt-5.4` for fallback and summaries. OpenAI and Ark streams use session-based cache keys. Cache usage comes from provider responses.

The [Hindsight 1.3.2 stack](../compose.hindsight.yml) has independent provider settings. It uses OpenAI for memory processing, defaults to Chinese output, and sends text to SiliconFlow for `Qwen/Qwen3-Embedding-0.6B` embeddings. It sends queries and candidate records to `BAAI/bge-reranker-v2-m3` for reranking. Supply distinct OpenAI and SiliconFlow credentials. Set `HINDSIGHT_BASE_URL` and, if required, `HINDSIGHT_API_KEY` to connect to a separately managed instance.

Use `SILICONFLOW_RERANK_MODEL` to change the reranker. `HINDSIGHT_RERANK_CANDIDATES_LOW` and `HINDSIGHT_RERANK_CANDIDATES_MID` default to 48 candidates for snapshots and 128 for explicit recall. The stack falls back to reciprocal rank fusion if reranking fails. See [memory retrieval](memory.md#recall-and-snapshots) for evidence limits.

## Optional integrations

### Langfuse tracing

To use the local [Langfuse stack](../compose.services.yml), configure the model keys first. Run the setup script once, before starting the gateway and worker. It updates `.env` with tracing credentials and generates `AUTH_SECRET` if needed. It writes service credentials to `.env.services`. If that file already exists, skip the first command and reuse it.

```sh
bun scripts/setup-local-services.ts
docker compose --env-file .env --env-file .env.services -f compose.services.yml up -d --wait
```

Open `http://127.0.0.1:13000` with `LANGFUSE_LOCAL_EMAIL` and `LANGFUSE_LOCAL_PASSWORD` from `.env.services`. Traces include generation timing, usage, cache reads, and identifiers linking gateway and worker activity. Leave both `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` unset to disable tracing.

### Content moderation

The [local checks](../src/gateway/guardrails.ts) reject NUL characters. Setting both `WECHAT_APP_ID` and `WECHAT_APP_SECRET` also sends incoming text and outgoing fragments to WeChat for review. The adapter treats the token subject as the application's OpenID by default. Supply `resolveOpenId` when integrating an internal identity system. The adapter blocks flagged text and requests for review. If the external check times out or fails, the local decision stands.

## Stream recovery

The [gateway](../src/gateway/http.ts) accepts up to 8,192 UTF-8 bytes of nonblank text per request. A main conversation uses `{"scopeType":"main"}`. A side conversation requires a nonblank `scopeId` of up to 160 characters. The authenticated token subject must match `^[A-Za-z0-9_.:@-]{1,128}$`.

The [debouncer](../src/gateway/debouncer.ts) combines messages in one session after 1.2 seconds of inactivity. A new batch can interrupt the active generation. Redis leases control which gateway can write the stream. If the owner exits, another gateway can recover the batch and archive buffered output. Completed tool steps are committed before the next model request.

If a primary model step fails or times out before its first usable output, the gateway switches to the fallback model for the remainder of the turn. The initial timeout is eight seconds. After text, reasoning, or a tool call begins, the gateway avoids retrying that step to prevent duplicate output or actions.

To resume a disconnected stream, keep the `generationId` from `ready` and the `id` of the last processed event. Reconnect with the same user identity. Omitting the cursor replays from the beginning of the retained stream.

```sh
curl -N "http://127.0.0.1:3000/chat/stream?generationId=$GENERATION_ID" \
  -H "Authorization: Bearer $LUCA_TOKEN" \
  -H "Last-Event-ID: $LAST_EVENT_ID"
```

A `404` indicates that this user has no accessible generation with that ID. A terminal `interrupted` event ends the generation. Replaying it returns the recorded partial response.

## Context management

[Compaction](../src/context/compactor.ts) summarizes older messages while keeping each tool call with its result. `CONTEXT_THRESHOLD_TOKENS` defaults to 80,000 and `KEEP_RECENT_TOKENS` to 20,000. Keep the second value below the first. A session keeps its memory snapshot until compaction refreshes it. An initial snapshot failure allows another attempt on the next turn. A failed refresh preserves the previous snapshot.

At 03:00 the [worker](../src/workers/cron.ts) checks main conversations that have been idle for over four hours and exceed half the token threshold. It rechecks session activity before committing so that active chat takes precedence.

## Task delivery

PostgreSQL records the task before the gateway attempts to enqueue it. The worker [reconciles missed submissions](../src/workers/queue.ts) at startup and every minute. The execution timeout defaults to 60 seconds. An expired 90-second database lease allows another worker to claim the task. The previous worker cannot overwrite the newer claim. Use the task ID as an idempotency key for external actions that might run again.

For a user-visible task, [the terminal state and inbox event](../src/db/tasks.ts) commit together. Internal follow-up tasks wake their owning follow-up instead. Redis Pub/Sub wakes connected clients, and the gateway also polls for missed notifications.

Chat streams carry notifications for their session. `GET /events` covers all of the user's sessions. After reconnecting, read `GET /inbox`, deduplicate by ID, and acknowledge each item once the client displays it. Acknowledgment is idempotent. A task appearing in the model's context leaves the notification pending.

```sh
curl -fsS http://127.0.0.1:3000/inbox/ack \
  -H "Authorization: Bearer $LUCA_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"taskIds\":[\"$TASK_ID\"],\"messageIds\":[\"$MESSAGE_ID\"]}"
```

Supply at least one ID. Each array accepts up to 100 IDs and may be omitted when empty.
