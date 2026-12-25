# Long-term memory and maintenance

LUCA groups durable facts by topic. The [memory service](../src/memory/service.ts) selects a partition for each request, the [recall policy](../src/memory/recall.ts) selects evidence, and the [Hindsight adapter](../src/memory/hindsight/store.ts) implements the [storage interface](../src/memory/store.ts). The same partition applies to fact searches and subsequent page reads.

## Conversation boundaries

Each user has one main memory bank. Each side session has its own bank. The server derives the [partition key](../src/memory/scope.ts) from the deployment prefix, user, scope, and, for a side conversation, the session ID.

A side session can inherit three [reply preferences](../src/memory/replyStyle.ts) from the main conversation through its initial snapshot. These fields contain enumerated values for tone, level of detail, and formatting. Topic titles and free text stay in the originating bank. Only a successful main memory batch can update the shared preferences. Omitted fields retain their values, and explicit withdrawals reset them to `unspecified`.

Existing banks and queued batches retain their identifiers across upgrades. LUCA no longer reads legacy profile keys. New side sessions receive an empty snapshot until the main conversation publishes preferences. By default, existing sessions retain their snapshot until context compaction refreshes it.

Set `SIDE_STYLE_REFRESH=turn` on all gateways to read the published reply style once per Side generation. This replaces the shared defaults in that turn's prompt only. An empty, invalid, failed or timed-out read (250 ms) supplies no shared style. Only changes already published when the gateway reads the style are visible. Compaction still takes its own snapshot. Switching back to `frozen` or unsetting the option can restore a previous snapshot until compaction.

When embedding `createGateway`, pass `sideStyle: { mode: "turn", local }` to provide explicit room settings. The synchronous callback receives the server session ID, user ID and scope type. Return a validated style change for that room or `undefined`. Use `null` to inherit a field and `unspecified` to suppress it. No local settings are inferred or persisted by this option. Explicit conversational instructions retain priority in the prompt.

## How a turn becomes a memory

1. After output checks, the gateway queues eligible turns in Redis. A batch becomes due after five turns or 45 seconds from the first turn. The gateway checks every two seconds. An explicit request to remember something triggers `remember_memory()`, which prioritizes the batch. Its receipt confirms only that the request is pending.
2. The [topic queue](../src/memory/topicQueue.ts) serializes writes within each bank. The [classifier](../src/memory/topics.ts) uses `LLM_GATE_MODEL`, which defaults to the primary model. It considers up to 12 topics, giving priority to names mentioned in the turn, recently used topics, page search results, and keyword matches. It can assign several topics, ignore a turn, or defer an ambiguous reference for one more batch.
3. The adapter stores extracted facts, entities, topic metadata, and source references with timestamps in Hindsight. It sets the bank's extraction mode to `chunks` because LUCA has already extracted the facts. Communication preferences and other facts use separate topic categories. Renaming a topic preserves its ID. Hindsight builds and refreshes topic pages asynchronously.

If storage fails, the queue retains the pending batch and its validated plan for retry. Redis keeps the previous two turns and unresolved references for 24 hours and deduplicates message IDs for seven days.

When embedding the service, call `memory.startTopicProcessing()` and keep the returned stop function. Use `await memory.flush(session)` to request immediate processing for one bank. On shutdown, stop polling and call `await memory.drain()` to wait for local work.

## Recall and snapshots

| Read path | Time limit | Hindsight candidate budget | Evidence |
| --- | --- | --- | --- |
| Main snapshot | 1.5 seconds | 900 tokens | Selected records without linked source expansion |
| `recall_memory({ query })` | 3 seconds | 4,096 tokens | Up to 2,000 characters, including any page excerpts and linked facts |

The first lookup favors consolidated observations. A second lookup removes that preference. LUCA checks source links before adding up to three supporting facts. It can also read excerpts from two relevant pages and check recent evidence from up to three explicitly named topics. If pages are unavailable, recall can still return facts. Only an explicit request for earlier values or changes should use `recall_memory({ query, includeHistory: true })`.

The [chat tools](../src/orchestrator/controlTools.ts) share two reads per turn between recall and task status. Dispatch, cancellation, and priority memory requests share two writes. If the first step consists entirely of empty recall results, the orchestrator returns a short response explaining that it could not verify the requested information.

## Dreaming

Dreaming is optional background maintenance. Run `bun run db:migrate` and give the gateway and worker the same `DREAMING_CONFIG`. The following example enables the default schedules for main conversations.

```dotenv
DREAMING_CONFIG='{"enabled":true,"scopes":["main"],"model":"gate","daily":{"cron":"0 2 * * *","sources":"selective"},"deep":{"cron":"30 4 * * 0","sources":"full","budget":"mid"}}'
```

The [worker](../src/workers/dreaming.ts) uses the process time zone and a dedicated BullMQ queue. Jobs produce no inbox notifications. Both modes require 30 minutes of inactivity by default. Add `"side"` to `scopes` to review each side session independently.

| Mode | Default schedule | Cooldown | Review scope |
| --- | --- | --- | --- |
| `daily` | 02:00 daily | 12 hours | Updated topics and related topics |
| `deep` | 04:30 Sunday | 144 hours | Existing topics and eligible sources pending a deep review |

Enabling Dreaming registers eligible turns as the online queue processes them. Earlier chat logs are excluded from backfills. A deep review can still examine existing facts. The [source reader](../src/memory/dreaming/sources.ts) excludes assistant replies, tools, and task lists. Set `sources` to `off` to omit original wording, `selective` to include assigned user turns, or `full` to include unassigned eligible turns as well.

### Review policies

The [configuration schema](../src/memory/dreaming/config.ts) defines independent `daily` and `deep` policies. The [review planner](../src/memory/dreaming/plan.ts) validates proposed edits against source evidence, identifiers, and enabled operations.

| Controls | Defaults and behavior |
| --- | --- |
| Batch size | `topicBatch` 12, `sourceBatch` 64, `maxSourceChars` 12,000, `factBatch` 96, and `maxEdits` 24. Daily runs process up to two batches and deep runs up to 16. |
| Topic matching | `neighborThreshold` defaults to 0.3 for title comparisons. Similarity selects candidates for review. A merge requires evidence that the topics cover the same subject. |
| Fact matching | `factNeighbors` adds up to one related topic per topic by default. Weak lexical matches can trigger up to four semantic searches per batch (`factQueryLimit`), with `factSimilarity` 0.6 and `factTimeoutMs` 2,000. A timeout preserves local matches. |
| Reassignment | `factCheckLimit` defaults to four individual checks per batch. Setting it to zero or disabling `split` skips these checks. Disabling `merge` also disables related fact searches. |
| Omissions | With `sources: "full"` and `omissions: true`, the planner separately reviews unassigned turns. Recovered text must occur in the source. A partial batch cannot establish an omission when relevant facts are outside the batch. |
| Retention | `verifyRetirements` checks proposed replacements and nonidentical duplicates. `preserveCompoundFacts` keeps multi-part records unless an exact copy survives. An older value may therefore remain alongside its correction. Set `decayDays` to zero to disable age-based demotion. |
| Inference | The default is `off`. The `conservative` policy requires three distinct sources and `adaptive` requires two. Hypotheses carry separate tags and are excluded from ordinary recall. |

### Page refresh and verification

With Dreaming enabled, new pages default to 360 tokens. The default `pageRefreshSeconds` of 30 lets Hindsight combine automatic refreshes. Use zero to disable the interval. Existing pages adopt updated timing on their next write.

- **Evidence pages** are the default. With `reuseVerifiedPages` enabled, LUCA can reuse a short page that matches all active facts. During recall, a mismatch causes LUCA to use the verified facts from that topic. Set `compactPageChars` to zero to disable the short-page check. The default is 400.
- **Current-state pages** use `"pageMode":"current"` to order new facts by user turn within the session, including changes in the same minute. LUCA strips internal order markers from returned evidence. Legacy page instructions migrate on save or refresh while retaining topic identity. This mode disables short-page substitution.

For current-state pages, `verifyCurrentPages` and the policy's `repairPages` enable coverage checks. `refreshAll` bypasses selective verification and forces refreshes. A page with confirmed omissions can receive one additional rebuild by default. `pageRepairRetries` accepts zero through two. Inspect `unresolvedPages` for persistent omissions and `unverifiedPages` for inconclusive checks. Verification runs after the write and does not restore previous wording automatically.

### Manual runs and undo

Run one mode for a session. To undo the latest batch, use its ID from the returned `runs` array and the same mode.

```sh
bun run dreaming --session "$SESSION_ID" --mode daily
bun run dreaming --session "$SESSION_ID" --mode daily --undo "$RUN_ID"
```

Use `--mode deep` for a deep review. Manual runs follow the same enablement, idle, and cooldown rules as scheduled runs. The [maintenance cycle](../src/memory/dreaming/cycle.ts) checks for competing chat or memory activity before each write. The `dream_sources` table tracks message and topic references and progress. The `dream_runs` table records revisions, checkpoints, and inverse operations.

PostgreSQL and Hindsight commit independently. A partial run may leave applied changes. Undo requires the latest eligible batch in the same partition, a matching mode, and an unchanged revision. A stale request returns `stale`. Regenerated pages may differ in wording. Maintenance leaves the active conversation snapshot and shared reply preferences unchanged.

## Evaluation

Run `bun test src/tests/memory-service.test.ts` with a local test Redis instance to check partitioning, write recovery, and preference handling.

The following live evaluations incur model charges. They use local services and the [DeepEval environment](../scripts/agent-eval/README.md). The [maintenance trials](../scripts/eval-dreaming.ts) use a temporary user, bank, and queue prefix on local PostgreSQL, Redis, and Hindsight. They compare the same sample before maintenance, after daily review, and after deep review, with idle periods and cooldowns disabled.

| Command | What it measures |
| --- | --- |
| `bun run eval:dreaming --live` | Seven structural checks, eight questions, and four page assessments per stage, plus four judge calibration cases. |
| `bun run eval:dreaming:long --live` | [Fifty synthetic turns](../scripts/agent-eval/dream-long.ts) with extraction every five turns. Each stage has 12 structural checks, 18 questions, and nine page assessments. |
| `bun run eval:dreaming:replay --live` | [Fixed assignments](../scripts/agent-eval/dream-replay.ts) for 42 facts across 14 topics. Hindsight regenerates observations and pages while the extracted facts remain fixed at initialization. |
| `bun run eval:dreaming:language --live` | [Chinese and English retrieval](../scripts/eval-dream-language.ts) using paired facts and questions, followed by an answer comparison with identical Chinese evidence. |

For long and replay trials, add `--ordered` to select current-state pages and disable replacement, deduplication, expiration, and age-based demotion. Add `--same-minute` to place the turns within one minute. These options apply only to the trial.

The trials call recall directly, so their scores cover memory quality independently of the agent's tool selection. DeepEval GEval scores answers and pages separately from structural checks and keyword matches. Review `reports/dreaming-<id>/report.md` or `reports/dream-language-<id>/report.md` alongside the evidence, judgments, and usage records. For cost estimates, set `EVAL_PRICES_JSON` by model ID with rates per million uncached input, cached input, and output tokens, in that order. Models without configured rates remain unpriced.
