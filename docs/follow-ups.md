# Scheduled and proactive follow-ups

LUCA can deliver a reminder at a user's request, respond to an application event, or revisit an unresolved issue from a conversation. Each follow-up belongs to its original session. Scheduling a review leaves the decision to notify the user until the review is due.

Run `bun run db:migrate` from the repository root, then start the gateway and worker with the same database, Redis instance, `REDIS_PREFIX`, and `PROACTIVE_CONFIG`. See the [setup instructions](../README.md) and [configuration schema](../src/proactive/config.ts).

By default, the main session accepts user requests and application events. Side sessions, automatic discovery, and a second model review are disabled. The default time zone is UTC. Set `PROACTIVE_CONFIG='{"enabled":false}'` to disable follow-ups.

## Scheduling

**User requests.** The agent can call `schedule_follow_up` for an explicit request in the current turn. A simple reminder uses the supplied text directly. The agent can list active items in the session with `list_follow_ups` and cancel one with `cancel_follow_up`. To move a user reminder, list it in the same turn and call `reschedule_follow_up` with its ID, revision, new time and the current request. This updates one ready reminder in the original session and preserves its interval. Old jobs and stale revisions cannot apply another change. Only a `rescheduled` result confirms a move. Separate cancel and create requests still commit independently. Fixed intervals range from 60 seconds to 365 days. If downtime spans several intervals, the worker runs the overdue item once and advances to the next future occurrence.

**Application events.** Use the [trigger queue](../src/proactive/triggers.ts) to submit an event. The event key identifies one occurrence within a namespace and session. Reuse it when retrying that occurrence.

```ts
const triggers = createTriggerQueue(redis, prefix)
await triggers.emitTriggerEvent({
  userId,
  triggerType: "Review the latest draft for changes that require a response",
  eventKey: `draft-updated-${revisionId}`,
  payload: { revisionId, changes },
})
```

Events default to the main session. If supplied, `sessionId` must belong to the user. An event may specify a `skill` or additional `quietHours`. For recurring checks, pass the first due date and interval in seconds to [`scheduleInspection`](../src/proactive/schedule.ts). Applications can also register an `Inspector` with [`startWorkerCron`](../src/workers/cron.ts) to check for events every minute.

## Delivery policy

The [worker](../src/proactive/worker.ts) scans for due items every five seconds. When a decision requires inference, it uses `LLM_GATE_MODEL` or the primary model and reads context from the source session. It can send a message, close the item silently, reschedule it, or delegate work. The `skills` and `workers` lists restrict available capabilities. By default, the session's permitted skills and the `run_skill` task type are available. Applications can provide `isOptedOut` and `canRun` hooks to enforce user preferences and execution budgets.

| Policy | Default cooldown | Successful background task |
| --- | --- | --- |
| `user` | None | Deliver the result summary directly |
| `app` | 6 hours | Reassess whether to notify |
| `discovered` | 6 hours | Reassess whether to notify |

Each policy has independent settings. Application events and discovered items share the user's delivery history for cooldowns and daily limits. `maxPerDay` counts deliveries by local calendar day and defaults to `0` (unlimited). Quiet hours are optional and may span midnight.

```dotenv
PROACTIVE_CONFIG='{"timeZone":"Asia/Shanghai","app":{"maxPerDay":3,"quietHours":{"start":"23:00","end":"08:00","timeZone":"Asia/Shanghai"}}}'
```

The [delivery process](../src/proactive/run.ts) checks restrictions before execution by default and again before sending. Setting `checkBeforeRun` to `false` preserves the final checks. Output guardrails always apply. Enabling `review` adds a model call to assess the proposed message.

Active chat or pending input defers a follow-up. If the session changes during inference, the worker discards the decision and retries later. PostgreSQL commits the final assistant message and delivery record together. Clients can recover missed messages through `GET /inbox`, deduplicate by message ID, and acknowledge displayed messages through `POST /inbox/ack`. Cancellation suppresses notifications from late task results. External actions already taken remain in effect.

## Automatic discovery

Set `discovery.policy` to describe which conversations warrant review. The following example schedules a daytime check for a decision the user has explicitly left open.

```dotenv
PROACTIVE_CONFIG='{"timeZone":"Asia/Shanghai","discovery":{"mode":"current","policy":"On the following day, review any decision the user explicitly says is still open.","tools":[]}}'
```

Omitting `discovery` disables collection. A policy string is also accepted. The default scope is `main`. To include side sessions, enable top-level `side` and include `"side"` in `discovery.scopes`.

The [discovery worker](../src/proactive/discoveryWorker.ts) can read evidence and propose scheduling, rescheduling, or closing a discovered item. It cannot load skills, dispatch tasks, or send messages. The following modes apply only to discovery.

| Mode | Evidence required |
| --- | --- |
| `current` | The user explicitly describes a need or plan in the current turn. The subject and specific issue must appear there. |
| `open` (default) | The policy may use prior context alongside the user's current circumstances. An earlier statement can supply the specific issue for a new commitment. |
| `existing` | A new development relates to a specific unfinished issue the user raised earlier in the same session. No prior reminder is required. |

[Validation](../src/proactive/discovery.ts) checks the quoted text, session, and proposed time. Revisions and closures require the new message to identify the same subject and issue. If the model miscopies a quotation, the worker can request one correction within the step budget. Unverified proposals are discarded.

In `existing` mode, the earlier statement can come from the same batch, recent turns, or a history lookup. LUCA checks the order of the source messages and rejects superseded evidence. At review time, it combines both sources, up to five later user messages matching the subject or issue, and the eight most recent conversation messages. It removes duplicates and orders the messages chronologically. Renaming an issue or using pronouns can prevent a match. Missing sources close the item silently, including older items without source IDs after switching modes. The worker reassesses completed tasks even when `directWorkerResult` is enabled.

### Discovery settings

The gateway records eligible message IDs when it saves a reply. Discovery and memory extraction run and retry independently. Model selection follows `LLM_DISCOVERY_MODEL`, `LLM_GATE_MODEL`, then `LLM_PRIMARY_MODEL`.

| Setting under `discovery` | Default | Behavior |
| --- | --- | --- |
| `batchSize`, `idleMs` | `5`, `300000` | Process a session after five eligible turns or five minutes of inactivity. |
| `recentTurns`, `preload` | `5`, `false` | Include earlier eligible turns and optionally the main session's memory snapshot. |
| `tools` | `recall_memory`, `search_history`, `search_follow_ups` | Read scoped memory, registered session history, or follow-up records. Use `[]` to disable lookups. |
| `historyLookback` | `0` | With `search_history` enabled, scan 1–250 older turns for up to three literal matches. These hints add input tokens without another model call and can miss paraphrases. |
| `requireRead` | `false` | Require an initial lookup. This needs at least one reader and two steps. The lookup can return no evidence. |
| `maxSteps`, `timeoutMs` | `3`, `30000` | Limit each batch to three model steps including the decision, with a 30-second timeout. |
| `window` | `08:00`–`20:00`, preferred `10:00` | Exclude the end time. Use the preferred time when the proposal omits a time or falls outside the window. |

The [scheduler](../src/proactive/discoveryTime.ts) interprets local dates and times in `timeZone`, including daylight saving transitions. Delivery checks the window again after delays.

To add a reader, pass it in `readers` to `startProactive` and include its name in `discovery.tools`. Implement `description` and `read(scope, query, signal)`. Enforce scope and read-only access inside the reader. LUCA treats returned text as untrusted evidence.

## Focused evaluations

Both commands use live models, synthetic users, local PostgreSQL and Redis, and fixed test policies. They incur provider charges and write JSON reports under `reports/`.

```sh
bun run eval:proactive
bun run eval:proactive --discovery
```

The first command compares delivery with and without the second review. It disables skills and background tasks, supplies empty memory, and checks the messages actually stored. The second uses an in-memory storage adapter to compare model calls, retained facts, and scheduled items with discovery disabled and enabled.

The [evaluation script](../scripts/eval-proactive.ts) reads `EVAL_PRICES_JSON` first, then `EVAL_PRICES`. Supply per-million prices by model ID in the order uncached input, cached input, output. The legacy `costRmb` field uses the configured rates without currency conversion. Keep legacy dispatch benchmarks on a separate Redis prefix from deployed workers.

## 500-turn replay

Use a migrated, isolated local database, Redis, Hindsight, model credentials, and the [Python evaluation environment](../scripts/agent-eval/README.md). The replay reads `DATABASE_URL`, `REDIS_URL`, and `HINDSIGHT_BASE_URL` and accepts only loopback hosts. **These runs incur provider charges.**

Each arm starts with an empty memory bank and the same 500 synthetic turns. Arm A disables discovery, B enables discovery without lookup tools, and C permits read-only lookups on demand. Run from the repository root. Keep `dir` available for inspection and cleanup.

```sh
dir="reports/proactive-abc-$(bun -e 'console.log(crypto.randomUUID())')"
(
  set -e
  for arm in A B C; do
    bun scripts/eval-season.ts "$dir" "$arm" --live --write
    bun scripts/proactive-season.ts "$dir" "$arm" --live --settle --wake --score
    bun scripts/season-qa.ts "$dir" "$arm" --live
  done
  bun scripts/proactive-diagnostic.ts "$dir" --live
  bun scripts/proactive-diagnostic.ts "$dir" --live --require-read
  bun scripts/proactive-diagnostic.ts "$dir" --live --hints
  bun scripts/proactive-report.ts "$dir"
)
```

Read `metrics.md` and each arm's `assessment.md`. The diagnostics pair identical new messages with different histories. Inspect `history-check.json` for optional reads, `history-required.json` for mandatory reads, and `history-hints.json` for literal matches.

The replay writes all 500 turns before reviewing due items, so a decision may include later conversation. Use it to evaluate scheduling and memory quality. The [agent evaluation](../scripts/agent-eval/README.md) tests notification quality separately with individual due items.

After verifying the results, remove each evaluated arm's test session and memory bank. Report files and snapshots remain on disk.

```sh
for arm in A B C; do
  bun scripts/eval-season.ts "$dir" "$arm" --live --clean || break
done
```
