# Long-term memory and maintenance

LUCA saves each durable fact independently. The [memory service](../src/memory/service.ts) selects a partition for each request, the [recall policy](../src/memory/recall.ts) selects evidence, and the [Hindsight adapter](../src/memory/hindsight/store.ts) implements the [storage interface](../src/memory/store.ts). The same partition applies to fact searches and subsequent page reads.

## Conversation boundaries

One [bank key](../src/memory/scope.ts) covers Main and Side for the same deployment prefix and authenticated user. Account changes or different deployment prefixes select different banks. A Side chat belongs to its account and is unsuitable for a separate viewer. Messages, summaries, reply references, pending confirmations, batches and retry plans remain session-specific. Only foreground Main can [request original Side wording](architecture.md#looking-up-side-messages).

A side session can inherit three [reply preferences](../src/memory/replyStyle.ts) from the main conversation through its initial snapshot. These fields contain enumerated values for tone, level of detail, and formatting. Only a successful main memory batch can update the shared preferences. Omitted fields retain their values, and explicit withdrawals reset them to `unspecified`.

Main checks the bank revision before reusing a frozen snapshot. Side starts with style alone, even though it can search the shared facts on demand. The extractor excludes local reply instructions from shared communication preferences.

Set `SIDE_STYLE_REFRESH=turn` on all gateways to read the published reply style once per Side generation. This replaces the shared defaults in that turn's prompt only. An empty, invalid, failed or timed-out read (250 ms) supplies no shared style. Only changes already published when the gateway reads the style are visible. Compaction still takes its own snapshot. Switching back to `frozen` or unsetting the option can restore a previous snapshot until compaction.

When embedding `createGateway`, pass `sideStyle: { mode: "turn", local }` to provide explicit room settings. The synchronous callback receives the server session ID, user ID and scope type. Return a validated style change for that room or `undefined`. Use `null` to inherit a field and `unspecified` to suppress it. No local settings are inferred or persisted by this option. Explicit conversational instructions retain priority in the prompt.

## How a turn becomes a memory

1. After output checks, the gateway queues eligible turns in Redis. A batch becomes due after five turns or 45 seconds from the first turn. The gateway checks every two seconds. The foreground agent can relay one explicit request with `request_memory({goal})`. It stages the goal and prioritizes this batch only after a normal, authorized reply.
2. The [queue](../src/memory/topicQueue.ts) batches each session separately and takes a shared bank lease. The [extractor](../src/memory/topics.ts) uses `LLM_GATE_MODEL`, which defaults to the primary model. It can retain multiple independent claims, distinguish reply preferences, ignore a turn or defer a reference for one more batch.
3. The adapter sets `retain_extraction_mode=chunks` and writes each retained claim without a topic assignment, tag, directory read or page mutation. The document ID combines the source message ID and the claim's ordinal within it. Metadata retains the message and session IDs. The timestamp comes from the original user message, even if another room finishes first.

If storage fails, the queue retains the pending batch and its validated plan for retry. Redis keeps the previous two turns and unresolved references for 24 hours and deduplicates message IDs for seven days.

When embedding the service, call `memory.startTopicProcessing()` and keep the returned stop function. Use `await memory.flush(session)` to request immediate processing for one bank. On shutdown, stop polling and call `await memory.drain()` to wait for local work.

The extractor marks temporary and no-retention scopes before considering durable claims. A restricted turn cannot be deferred, become reference history or initiate page maintenance. For mixed turns only separately allowed, verbatim user clauses are eligible. This controls new long-term extraction, not chat transcripts or deletion of previously saved records. Detection still depends on the model. Finish pending plans before upgrading, since partially committed writes use their saved decision.

## Recall and snapshots

| Read path | Time limit | Hindsight candidate budget | Evidence |
| --- | --- | --- | --- |
| Main snapshot | 1.5 seconds | 900 tokens | Selected records without linked source expansion |
| `recall_memory({ query })` | 3 seconds | 4,096 tokens | Up to 2,000 characters, including linked facts |

The first lookup favors consolidated observations. A second lookup removes that preference. LUCA checks source links before adding up to three supporting facts. Ordinary recall reads tagged and untagged records directly, including when pages are unavailable. Within the selected window, dated source facts appear newest first. A prior value can remain valid alongside an explicit correction. Check the changed field and keep other constraints. Only an explicit request for earlier values or changes should use `recall_memory({ query, includeHistory: true })`.

The [chat tools](../src/orchestrator/controlTools.ts) share two reads per turn between recall and task status. Dispatch and cancellation share two writes. The relay has a separate one-call limit. Empty lookup results leave the next step available for mixed requests. Embedders without pages retain the legacy priority-only tool and empty lookup behavior.

## Thematic pages

`list_memory_pages` and `read_memory_page` use the current account's directory. Only direct, untagged children of the supported top-level folders are eligible. After the organizer checks accuracy and rereads the native page, Redis stores a per-page digest bound to its identity, generation, native watermark, body and verified citations. The bank revision still protects snapshots, in-flight reads and out-of-order work. A later revision alone does not expire a page.

New pages request delta mode. Hindsight 1.3.2 creates the first full document and runs its configured mode on an empty refresh request. LUCA permits that path only for a checked predecessor with strictly newer incoming facts. Otherwise it requests full when a refresh is needed. Reads resolve the page through the account tree and read its backing model once. Basic directory views skip the native batch stale calculation. Live recall, batched citation checks and semantic review still apply.

The conservative v5 guard compares a complete world digest under the bank lease, in pages of up to 1,000 rows ordered by updated_at and ID. There is no fixed total-row cutoff. The request deadline, available memory and time still bound large banks. Missing rows, duplicates, inconsistent totals and broken citations prevent delivery. An advance requires an exact predecessor and an explicit unaffected decision. Earlier receipts are ignored. The current Hindsight API exposes separate reads, so concurrent external mutations can still race the checks. Use a dedicated bank and serialized writers.

The tool returns an escaped partial summary, never a user quote. If verification fails or the summary is oversized, it falls back to verified dated records when available. Use `recall_memory` for missing information or a page outage.

The foreground agent can relay `remember`, `organize` or `append`. Temporary summaries stay in chat. A blocked, interrupted or recovered turn grants no new authority. A Side transcript hit revokes an earlier staged goal and disables page maintenance for that turn. The normal reply transaction registers the request under its source message ID. The SSE `done.memory` field indicates acceptance only. The internal task cannot be dispatched, replaced or cancelled through generic task tools.

The existing memory consumer recovers missed enqueues from PostgreSQL. A successful Redis batch atomically appends separate page work, including an explicit request with zero new facts. The organizer uses the gate model and verified shared facts to select a subject in the five folders. A catalog over 64 pages requires a separate review. Only `organize` can allocate a page. An unmatched append requires clarification. Ordinary new facts can update a related existing page without creating or notifying.

The consumer checkpoints the target and required sources before submission. It releases the bank lease between checks. After a lost response it checks the tree and evidence without blindly resubmitting. A page result requires a current native body and matching citations, plus a gate-model review of coverage and corrections. This review is fallible. The account's `/tasks` endpoint shows pending work and its source session. Read `resultSummary` in `/inbox` for the separate fact and page outcomes. A completed request can return a clarification or an unconfirmed result. Acknowledge its ID through `/inbox/ack`.

### Online page suggestions

In the standard gateway, successful eligible fact batches can also propose notes. The proposal step sees at most 16 recent verified fact references (seven days), the directory and no transcript. It can emit zero to three suggestions with at least two distinct supporting facts. This window is shared by Main and Side. It is independent of the legacy Dreaming worker. A later bank revision invalidates outstanding proposals until reconsidered. A skipped or failed review can miss a useful subject. It does not roll back the retained facts.

Ask what is worth organizing in the current chat. The foreground `page_suggestions` tool lists suggestions on demand. Use `整理第一条` or `拒绝第一条` on the next turn (also 二/三 or 1/2/3). The display expires after ten minutes and cannot be confirmed in another session. A selection is single-use, even if the organizer cannot finish. Rejection removes those references from the window and suppresses the normalized title for 30 days. A new explicit request can still organize the subject. Suggestions are never temporary HS pages. Visible replies and tool results remain in that chat. Selected pages and their titles are shared across the account.

Use `锁定《标题》` and `解锁《标题》` for a uniquely named managed page. Check the inbox for the actual result. A lock prevents LUCA from refreshing the page. Changed, ambiguous and unrecognized pages are protected, including during erasure. Affected pages can remain hidden pending manual review. Unlocking cannot claim a manually created or edited page. Only a verified LUCA generation with matching identity and body can be managed. External concurrent edits are not transactional with HS. Use serialized writers.

This version adds Redis ownership receipts and short-lived references. No SQL migration is needed. Drain all pending memory work before switching versions, including control tasks. Never mix old and new consumers. Existing pages without receipts remain readable but protected. Loss of Redis receipts also protects pages, and discards active suggestions. Back up Redis with the other stores.

## Switching versions

1. Stop accepting new work, drain old writers and take consistent PostgreSQL, Redis and Hindsight backups. Keep the deployment prefix stable. Avoid mixed writers. Old Main facts become searchable from Side. The former private Side banks remain separate, with no automatic migration or fallback. Old in-flight tagged plans replay in their original banks.
2. Check the legacy `:topics:due` index, the new `:topics:sessions:due` index, bank session sets, pending plans, leases, `:topics:pages:due`, per-bank `:pages` lists, running `internal_memory` rows and native operations. Leave optional legacy maintenance disabled. The old topic classifiers and root-page readers are compatibility utilities.
3. Before rollback stop new traffic and drain all new queues using this version. Old code cannot consume the new session queues. Keep any unresolved plans intact for recovery. Reverting code restores the old Side bank selection but cannot undo shared writes, quoted responses already delivered or persisted summaries. Restoring pre-switch visibility requires a separately reviewed data recovery plan.

## Dreaming

The following settings describe the legacy tagged path. Leave it disabled for shared facts and explicit pages.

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
