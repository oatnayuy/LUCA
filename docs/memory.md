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

Ask what is worth organizing in the current chat. The foreground `page_suggestions` tool lists suggestions on demand. Use `整理第一条` or `拒绝第一条` on the next turn (also 二/三 or 1/2/3). The display expires after ten minutes and cannot be confirmed in another session. A selection is single-use, even if the organizer cannot finish. Rejection removes the references from the window and suppresses the same normalized facts and proposal for 30 days. A new explicit request can still organize the subject. Suggestions are never temporary HS pages. Visible replies and tool results remain in that chat. Selected pages and their titles are shared across the account.

Use `锁定《标题》` and `解锁《标题》` for a uniquely named managed page. Check the inbox for the actual result. A lock prevents LUCA from refreshing the page. Changed, ambiguous and unrecognized pages are protected, including during erasure. Affected pages can remain hidden pending manual review. Unlocking cannot claim a manually created or edited page. Only a verified LUCA generation with matching identity and body can be managed. External concurrent edits are not transactional with HS. Use serialized writers.

This version adds Redis ownership receipts and short-lived references. No SQL migration is needed. Drain all pending memory work before switching versions, including control tasks. Never mix old and new consumers. Existing pages without receipts remain readable but protected. Loss of Redis receipts also protects pages, and discards active suggestions. Back up Redis with the other stores.

### Account Dreaming V1

Send these exact commands as the entire message. Only the server can interpret a decision. The model cannot authorize changes through tool arguments.

| User text | Effect |
| --- | --- |
| `复盘` or `深度复盘` | Queue a bounded account review. A second request for the same revision shares its result. |
| `查看复盘` | Show up to six reviewed defaults and proposals with an ID, status, support, opposition and expiry. |
| `查看复盘依据 <id>` | Check up to sixteen dated source fingerprints and event categories without opening chat transcripts. |
| `确认复盘 <id>` | Confirm a pending version. Conflicts cannot be activated. |
| `拒绝复盘 <id>`, `纠正复盘 <id>`, `撤回复盘 <id>` or `回滚复盘 <id>` | Return to defaults and suppress the supporting records. State a replacement separately. |
| `遗忘复盘 <id>` | Disable the conclusion and delete its supporting review records from HS. Repeat the command if interrupted. To remove underlying personal facts, use ordinary memory erasure separately. |
| `回滚专题《标题》` | Lock and remove an editable LUCA page from the shared directory. Retain original HS content. |

Replace `<id>` with the displayed 16 hex digits. A Skill is always a proposal. Confirmation never installs anything. Rollback never restores an older unverified version. Re-run review after a change. Existing delivered replies and the user's own statements remain history.

V1 uses the normal turn processor and stores only typed receipts in an account-specific HS bank suffixed `-review`. Legacy feedback must be the next user turn in the same session within a day, exactly `上次操作有用` or `上次操作有误`, after one supported memory lookup, task dispatch or status query. This captures intent category, outcome, and a hashed task link when available. It omits arguments and tool outputs. The 30-day admission window limits review, not physical HS retention.

The extraction call also proposes at most one grounded semantic record per turn. A record has a literal span, speaker, domain, participant scope, polarity or replacement, duration and a server-defined code. The receipt stores a span digest. Quoted, temporary, ambiguous or unsupported claims must abstain. Ordinary authorized facts remain separate. Side cannot publish a persona even when the extractor misroutes style to facts. Whole private Side messages of ten or more non-punctuation characters require paraphrasing. Short fragments and semantic disclosure still need independent privacy controls.

The review extension reads exact approved IDs in both banks and exposes numbered facts and signals. Only selected signal citations can support a finding. The server checks matching scope, identity, conflict, expiry and withdrawal. A single case stays pending. Low-impact activation needs independent support from two rooms. Addresses require confirmation. A correction starts a new evidence window within its scope. Experience expires after 14 days, other entries after 30. For active scoped hints the gate classifies the current request, then the runtime rechecks sources and versions. Unknown or mismatched scope fails closed. Only fixed labels enter the instruction, never user spans or model prose.

A reminder change requires an earlier matching list and a single mutation. Feedback must follow the operation in the same room. A delivery claim additionally needs the authorized database revision and actual failure or delivery time within a day before feedback. The system reads this state during review and rechecks before use. A delivery does not prove the user read it. No feedback, ambiguity or a stale operation cannot authorize an action. The ordinary tool path requests a fresh list before reporting a change even when learning is off. No notification is sent by review.

Configure `DREAMING_V1` as a JSON object. Defaults are `{"idleMinutes":15,"threshold":4,"cooldownSeconds":60,"maxTokens":1400}`. Add `"periodHours":168` to enable weekly review of changed accounts. Deep mode covers up to 64 world facts from 30 days and up to 96 receipts (ordinary mode 48). Reviews share one queue, one inference lease and the same per-account cooldown. No production idle or periodic reviews are enabled by default. Roll out the gateway and worker together. Preserve Redis along with PG and both HS banks, including review receipts, suppression markers, visibility and pending deletion records.

#### Page suggestions

The gateway uses `PAGE_DREAMING=on-demand` by default. Ask “最近有什么值得整理的？” to see current suggestions and queue one background check for the latest eligible account revision. Ask again after it finishes. No notification is sent. Select a number only from the latest display in the same conversation. A changed list requires a fresh display. `PAGE_DREAMING=off` keeps online suggestions alone. `idle` additionally schedules checks after 15 quiet minutes, with an activity check across the account. Leave `DREAMING_CONFIG` unset. No separate worker, cron job or database migration is required.

- The two paths share three slots. Each cross-conversation suggestion needs distinct supporting facts from at least two sessions. A matching pending subject can gain evidence. “补充” is tied to a single editable page. “仅对照（疑似重复）” shows citation counts for two pages and can only acknowledge the comparison. Actual merges, edits, deletions and archives are outside discovery. The existing organizer handles approved selections, with HS generating the body. Normal authorized maintenance is unchanged.
- The gateway records up to 128 digests of successfully retained eligible claims for up to 30 days. The background check takes one list page of 24 world rows, keeps recent evidence from seven days, and can use a single ranked query anchored on the newest eligible claim for up to eight additional facts within 30 days. Model input is limited to 12,000 fact characters and 64 page titles. It reads no conversation text. Older unregistered facts, private legacy banks and unsupported source shapes do not enter discovery. Restricted batches invalidate the working set. Erasure clears conclusions and rechecks remaining eligible evidence. Redis loss requires new evidence.
- During discovery, display and execution, LUCA checks current native facts, source ownership and visibility. A restriction on the current turn does not establish a permanent HS access policy. After selection, HS independently retrieves same-bank world facts, including older ones. The organizer checks the bank inventory and source ownership before generation. It cannot confine HS to just the displayed facts. Avoid co-locating material that must never participate in native note generation. External mutations during an HS operation need separate coordination.
- The topic poller claims one check per deployment prefix and uses a separate 45-second lease, a 30-second deadline and a one-minute account cooldown. It never waits for inference under the account write lock. A revision and pool comparison discards late results. After three failed attempts that revision pauses for an hour. New evidence can start a new check. A successful empty result also marks the revision reviewed. Limited recall and semantic model errors can miss subjects or corrections.

## Switching versions

1. Stop accepting new work, drain old writers and take consistent PostgreSQL, Redis and Hindsight backups. Keep the deployment prefix stable. Avoid mixed writers. Old Main facts become searchable from Side. The former private Side banks remain separate, with no automatic migration or fallback. Old in-flight tagged plans replay in their original banks.
2. Check the legacy `:topics:due` index, the new `:topics:sessions:due` index, bank session sets, pending plans, leases, `:topics:pages:due`, per-bank `:pages` lists, running `internal_memory` rows and native operations. Leave optional legacy maintenance disabled. The old topic classifiers and root-page readers are compatibility utilities.
3. Before rollback stop new traffic and drain all new queues using this version. Old code cannot consume the new session queues. Keep any unresolved plans intact for recovery. Reverting code restores the old Side bank selection but cannot undo shared writes, quoted responses already delivered or persisted summaries. Restoring pre-switch visibility requires a separately reviewed data recovery plan.

## Legacy tagged Dreaming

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

### Learning levels

With review enabled, permitted low-risk, explicit Main preferences use a direct path once extraction and admission commit. A scoped semantic proposal must point to a user span and one retained fact, pass an independent semantic check, and match a server-defined code. Legacy direct forms still require a retained fact. The current version of a preference is scoped by dimension, topic, participants and period. Newer replacements and denials fence the previous version. Main and Side share allowed facts. Side cannot set a global reply style or manage account preferences. Sensitive candidates are not eligible for automatic settings.

Send 查看学习记录 in Main to view active settings, observations, conflicts and pending proposals. Use 查看复盘依据 ID for a redacted explanation. 确认复盘 ID accepts a pending suggestion. 拒绝复盘 ID and 撤回复盘 ID dismiss the supporting material. To change a setting, use 纠正复盘 ID and then state the new preference separately. 禁止学习 ID persists a scope digest to block future learning in that category. 遗忘复盘 ID removes the reviewed support documents, separate from erasing facts. These commands do not delete explicit reminders or grant execution privileges. A Skill remains a proposal only.

A single inferred choice is observational. Independent, matching sources are required for automatic inference through native Reflect. A verified failed reminder can trigger a narrow check on a related request without a learned habit. This reads current authorized receipts, not a user's delivery claim. Review does not send notifications. Deletion can clear the affected reminder's authorization quote without cancelling the reminder itself.
