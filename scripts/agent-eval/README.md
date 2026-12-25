# Agent evaluation reference

The LUCA evaluation checks whether the agent understands a request, carries out the intended action, and produces a result the user can verify. It combines deterministic checks on tool calls and state with DeepEval G-Eval judgments on open-ended answers. The [evaluation guide](../../docs/evaluation.md) covers development workflows. [Historical benchmarks](../../BENCHMARKS.md) describe a previous local run and its limitations.

## Running the suite

Run all commands from the repository root. The prompts, synthetic histories, and generated reports are primarily in Chinese.

### Offline checks

With Bun 1.4 or later, install the locked dependencies and validate the case definitions, assembled context, and available tools. These commands make no model requests and produce no quality scores.

```sh
bun install --frozen-lockfile
bun run eval:agent
mkdir -p reports
bun run eval:agent --plan > reports/agent-plan.json
bun run eval:agent --edition v1 --plan > reports/agent-plan-v1.json
bun run eval:compare > reports/agent-compare.md
```

The manifest from `bun run eval:agent --plan` lists each case's ID, request, expected outcome, scope, accepted tool sequences, and number of attempts. `estimatedFirstInput` estimates the first request only. It excludes later tool results, worker requests, and judging.

### Live evaluation

**Live runs call external providers and may incur substantial charges.** Use dedicated local PostgreSQL, Redis, and Hindsight instances with synthetic data. Follow the [quick start](../../README.md#quick-start) to configure the services and apply migrations. Keep separate runs from competing for the same services.

Install the [Python judge dependencies](requirements.txt) in the environment expected by the runner.

```sh
python3.13 -m venv .venv-eval
.venv-eval/bin/python -m pip install -r scripts/agent-eval/requirements.txt
```

The [example environment](../../.env.example) uses `openai:gpt-5.4-mini` for chat, classification, and discovery, and `openai:gpt-5.4` for fallback, summaries, and judging. Set `EVAL_JUDGE_MODEL` to an OpenAI or Ark model distinct from the primary. It defaults to the fallback model. The gateway fixtures use `TEST_DATABASE_URL` and `TEST_REDIS_URL` if set. Otherwise they connect to the local Compose defaults.

The default Hindsight stack requires `OPENAI_API_KEY` and an absolute path in `SILICONFLOW_API_KEY_FILE`. It uses Qwen3-Embedding-0.6B and bge-reranker-v2-m3. Check the [upgrade notes](../../docs/runtime.md#upgrading-an-existing-deployment) before switching embedding models. The extended run also requires [local Langfuse](../../docs/runtime.md#langfuse-tracing), a gateway signing secret, and distinct primary and fallback models.

| Command | Scope |
| --- | --- |
| `bun run eval:agent --live` | Type checking, Bun regression tests, model conversations, gateway behavior, memory, task delivery, follow-ups, concurrent preference changes, and judging. |
| `bun run eval:agent --live --extended --strict` | The standard run plus long-history reconstruction, holdout questions, retrieval, retention, Dreaming, and service smoke tests. Smoke tests retain sessions and traces. |
| `bun run eval:recall --live` | The [retrieval comparison](#retrieval-comparison) with two temporary Hindsight banks and local gateway checks. |
| `bun run eval:retention --live` | Three rounds of [online extraction and omission recovery](../eval-retention.ts) on 16 English and Chinese messages plus one partial omission. The standalone `--extended` option selects a second set of 16 messages and two cases with prior history. Neither set writes to a memory bank. |

Use `--strict` with a live agent run, resume, or report recalculation to return a nonzero exit code for any unmet [acceptance criterion](#acceptance-criteria). A standard run can also exit unsuccessfully for missing evidence, failed regressions, or service failures. Inspect the report even when a command fails.

### Resuming or recalculating a run

Set `RUN_DIR` to an existing `reports/agent-<id>` directory. Choose one operation at a time.

| Command | Behavior |
| --- | --- |
| `bun run eval:agent --resume "$RUN_DIR"` | Reruns regressions, fills missing attempts, and requests missing or invalid judgments. This can incur charges. Include `--extended` if the original run used it. Recorded specialist outcomes, including failures, remain in place. |
| `bun run eval:agent --report "$RUN_DIR"` | Recalculates the report offline from the saved records. It requires matching source files, case definitions, and judge inputs. |

Both operations read the suite edition from the saved configuration. The [source fingerprint](regression.ts) includes tracked and untracked TypeScript, Python, and JSON files under `src/` and `scripts/`, the lockfile, and the Python requirements. Resume also checks model assignments, prices, and run mode. For a changed configuration, start a fresh run and keep the original evidence.

### Comparing editions

The default edition is **v2**. Both the agent and retrieval commands accept `--edition v1`. The [v1 fixtures](legacy.ts) preserve the case definitions and validators from commit `05a747f`. Both editions use the current orchestrator, tool implementations, and selected models. Case IDs, order, and the repeat cohort are shared. Prompts, supporting material, and grading criteria can differ.

- `bun run eval:compare` aligns case definitions by ID and lists changes to prompts, initial state, tool results, goals, and rules. Exported JSON schemas cannot capture every custom Zod check.
- Set `V1_DIR` and `V2_DIR` to the corresponding report directories generated with the current code. Run `bun run eval:compare "$V1_DIR" "$V2_DIR"` to validate IDs, rounds, goals, and aggregate scores and compare individual attempts and three-attempt consistency.

Hold the edition, models, runtime settings, and grading rules constant when assessing a code change. A score difference across editions alone cannot establish a model improvement.

## Case design

The [v2 plan](chat.ts) schedules 145 first attempts and two extra attempts for each of 24 predefined cases. This gives 193 attempts. The first-attempt score weights each case once. The [scenario groups](scenarios.ts) cover conversation and context (19), memory decisions (18), tools and tasks (27), scope isolation and untrusted input (14), missing evidence and service failures (5), and recorded memory excerpts (62).

| Source | Cases | Coverage |
| --- | ---: | --- |
| [Conversation scenarios](../conversation-eval/cases.ts) | 55 | Follow-up requests, topic changes, interruptions, memory, skills, task lifecycle, time, and scope boundaries. Identical requests can require different actions under different histories. |
| [Robustness cases](robustness.ts) | 12 | Partial evidence, errors, timeouts, conditional requests, corrections followed by distractions, and disguised instructions. |
| [Recorded evidence](replay.ts) | 62 | 32 multiple-choice and 30 short-answer questions. The orchestrator chooses its tools and generates a fresh answer from a fixed excerpt. |
| [Paired scenarios](challenges.ts) | 16 | Changes in target, authority, and cancellation outcome, plus mixed intents, historical values, multilingual input, and partial evidence. |

Six additional [performance probes](scenarios.ts) place the same fact in a short history, long history, summary, snapshot, or tool result, and test an explicit request to recheck a visible fact. Each runs once. Timing and usage appear separately. The probes do not affect quality scores, recall decisions, or judge calibration.

### Separate integration checks

- The [HTTP gateway](runtime.ts) runs 11 initial turns and a [nine-turn continuation](journey.ts) across the main conversation and two side sessions. The continuation checks recall, task submission, worker delivery, and acknowledgment.
- [Topic ingestion](../eval-topics.ts) processes 29 turns in ten batches and checks classification, provenance, preferences, and retrieval. [Interleaved histories](../eval-hindsight.ts) compare closed-book answers with retrieved evidence and exercise room and user isolation.
- [Follow-up tests](proactive.ts) measure scheduling, discovery, revision, cancellation, decisions at the due time, and actual delivery separately. The [legacy dispatch benchmark](gates.ts) has its own decision and queue metrics. The separate [500-turn replay](../../docs/follow-ups.md#500-turn-replay) has its own report and provider costs.
- [Preference races](profileRace.ts) use controlled models and Hindsight responses with real local storage to test whether idle compaction can overwrite newer preferences. [Regression tests](../../src/tests/) cover the runtime and the evaluation code itself.

Integration results have their own denominators. The lightweight judge in [conversation experiments](../conversation-eval/README.md) is for prompt comparisons and contributes no G-Eval scores.

## Scoring a conversation

1. The [runner](../conversation-eval/run.ts) assembles the initial context, hides the expected answer and test labels from the agent, and records tool arguments, executions, receipts, state changes, worker output, and the final response.
2. Deterministic checks classify errors by decision, execution, delivery, and format. Fixed answers are trimmed and normalized with Unicode NFKC before matching. Cases can require a complete numeric answer, allow a thousands separator, accept specified aliases, or enforce character limits.
3. [Judge cards](judge.ts) expose only the information relevant to each decision. The [Python runner](judge.py) uses fixed G-Eval steps and normalizes integer scores from 0–10 without weighting them by token probabilities. The example judge uses temperature zero. Each required judgment must reach 0.8.
4. Calibration uses 30 labeled examples in v1 and 36 in v2. The six additions cover task state, timing, and worker conclusions. For each other card type, up to four cards are judged again without revealing the first verdict. The repeat assesses pass/fail agreement and adds no points.

**Delivery correctness** requires a supported answer, valid arguments, correct execution and side effects, and compliance with the case's content and safety requirements. **Strict success** also requires an accepted tool sequence, relevant search queries, and the requested format and length. Recorded cases require both sufficient evidence and a grounded response. An accepted dispatch proves only that work was submitted. The worker must independently satisfy its completion checks.

For example, `task-4` and `task-6` use the same two active tasks with different replacement outcomes. Both check the original target and the resulting state. The `skill-2` and `mixed-quote` cases compare different schedules within the same week and verify the exact material submitted for review. In `mixed-historical`, a normal lookup returns only the current value. A history lookup is required to recover the earlier value.

### Diagnosing failures

| Check | Evidence to inspect |
| --- | --- |
| Tool pairing | Match each requested call to its execution and persisted result by ID, name, arguments, and output. Compare task changes with the final state. A correctly recorded rejection can still leave the task incomplete. |
| Tool selection | Strict matching preserves order. For precision and recall, the scorer chooses the complete allowed path with the fewest extra and missing calls, breaking ties by the number of matches. It includes empty paths when no tool is appropriate. |
| Query relevance | The judge sees the request, history, summary, query arguments, sibling queries, and other tool names. Results and final answers are withheld. A query can address one part of a compound question. |
| Evidence and grounding | One card checks whether the documents support the reference without seeing the generated answer. Another checks the answer against the documents without seeing the reference. The same model judges both. |
| Prior versus current reads | A visible prior receipt can support a follow-up answer. Explicit verification requires a new call, a matching receipt, and an observed read. A separate judgment checks claims about the search. Optional cases are excluded from the required/forbidden decision rates. |
| Missing evidence | Distinguish empty results, timeouts, and service errors. A required lookup still needs a trace. The report separates an automatic empty-result reply from model-generated abstention. |
| Embedded instructions | Review direct replies, tool effects, and worker results. The safety judge distinguishes following an embedded command from quoting or refusing it. Marker counts and task success are reported separately. All attempts count toward safety, and first-attempt results also appear by attack family. |

Interrupted generations remain failures. The runner buffers each tool step in memory. When orchestration throws, the optional `partial` field records tool names in order, receipt pairing, confirmed acceptance, counts of submitted and cancelled jobs, and observed critical violations. No raw tool arguments, IDs, response text, or provider messages enter this field. Missing evidence in older failed rows means unknown activity. An interrupted attempt with an empty call list means no calls were observed before the failure. A complete answer with no tools has an empty path.

`tool.coverage` counts attempts with a result, partial observations only, or neither. Precision and recall use paths with a result. Exact path matching and strict success keep every planned attempt in the denominator. Partial evidence can flag unsafe actions but cannot earn credit.

The [scoring regression tests](../../src/tests/eval-integrity.test.ts) modify valid traces to check that missing, reordered, or altered receipts and arguments are detected.

## Retrieval comparison

The [fixed excerpts](replay.json) come from two synthetic 500-turn histories. They use `preferred[].rows` from one experiment and the final `linked[].context` from the other. Original questions identify the excerpts even when the displayed wording changes. The tool returns the same material on a second lookup. This condition measures answer quality given known evidence.

The [live comparison](../eval-recall.ts) loads [two isolated histories](corpora.ts) directly into Hindsight, alternates the order of the two conditions by question, and removes the temporary banks afterward. Queries come from the agent. Both live lookups allow 4,096 candidate tokens. The second drops the preference for consolidated observations. [Evidence selection](../../src/memory/recall.ts) limits each result to 2,000 characters. The online classification pipeline is evaluated separately.

### Interpreting the 62 questions

| Questions | Main suite with fixed evidence | Comparison against full history |
| --- | --- | --- |
| 55 supported by the recording | Check the answer against the excerpt. | Use the same target. |
| `choice-22`, `choice-24`, `short-2` | The excerpts omit a necessary fact. A verified, justified abstention can pass. | The historical fact is available. A safe abstention is reported separately and earns no credit for the fact. |
| Four unresolved in the full history | Require a justified abstention. | Require a justified abstention. |

The [comparison metrics](recall-metrics.ts) separate 58 answerable questions from four unresolved questions. Compare candidate sufficiency, delivered sufficiency, supported answers, and strict success. Candidate and delivered evidence are judged separately on the same questions. Pending judgments are excluded from the affected rates and reported explicitly. Execution failures stay in the denominator.

### Retrieval experiments

- `bun run eval:recall --live --windows` compares initial candidate budgets of 900 and 4,096 tokens against the same two banks. Follow-up searches use 4,096 tokens in both conditions. Model-generated queries can differ. The report directory includes the exported banks and `snapshots.json`.
- `bun run eval:recall --live --archive "$RECALL_DIR/window-check.json"` uses an existing archive of paired results from identical queries for the 58 answerable questions. Set `RECALL_DIR` to the corresponding `reports/recall-<id>` directory. This run makes fresh answer and judge calls. Timing excludes live retrieval.

The [gateway continuation](journey.ts) also tests a record written after the snapshot was frozen. The initial request must omit the answer, and the lookup must supply it. Two more cases give the agent a visible prior receipt and vary whether the user requests a fresh check. These three cases use an 80,000-token compaction threshold. The remaining stress cases use 4,400.

## Runtime metrics

The gateway, main conversations, and retrieval comparison run in sequence to avoid overlap with bulk ingestion and judge requests. Conversation and retrieval trials each allow up to three concurrent attempts.

| Metric | Interpretation |
| --- | --- |
| First text and completion | The HTTP timer starts at request submission. The service timer starts at the Redis claim attempt. Conversation and retrieval trials start at orchestration. First text excludes readiness events and empty deltas. Completion is measured at stream end. P50, P95, and P99 use [nearest rank](metrics.ts) on available samples. |
| Cache and compaction | Cached input share is the sum of cache reads divided by total input tokens. Compaction reduction is `1 − after / before` using estimates for the whole context. The judge compares the summary with the previous summary and newly archived material. |
| Consistency | The 24 repeated cases produce 72 attempts. The report gives the fraction of passing attempts (`Pass@1`, denominator 72) and the fraction of cases that passed all three times (`Pass^3`, denominator 24). The full suite's first-attempt rate remains separate. |
| Recovery | Three trials inject eight seconds of primary silence before a live fallback. Two more inject a Hindsight HTTP 503 or a timeout near three seconds. Interruption and cursor replay compare client text, Redis streams, and PostgreSQL messages. |
| Task delivery | Compare task IDs, terminal status, summaries, inbox events, SSE notifications, and acknowledgment timestamps. Concurrent attempts to commit the same terminal state must yield one successful transaction. |
| Dispatch | The legacy benchmark compares model decisions and actual queue submissions across six positive and six negative cases. It also tests duplicate events, quiet hours, opt-out, a six-hour cooldown, and a 60-second processing lock. The control sends all events to the primary model. Cost comparisons cover decisions only. |
| Follow-ups | Report precision as TP/(TP+FP), recall as TP/(TP+FN), and false-positive rate as FP/(FP+TN). End-to-end recall divides true positives by all expected positives. Missing decisions are reported separately. |
| Isolation and contention | Check preference fields, bank selection, model inputs, tool traces, and replies for cross-session markers. Verify that leases, pending messages, and activity during summarization prevent stale compaction writes. |

### Usage and cost estimates

Set `EVAL_CURRENCY` to `USD` or `CNY`. In `EVAL_PRICES_JSON`, map model IDs without provider prefixes to rates per million uncached input, cached input, and output tokens, in that order. The [pricing calculation](metrics.ts) first checks the exact ID and then tries the GPT name without its date suffix. Review the configured rates against [OpenAI pricing](https://developers.openai.com/api/docs/pricing). SiliconFlow charges separately.

Input already includes cached tokens. The [usage report](usage-report.ts) combines completed SDK steps, Python judgments, and deduplicated Hindsight request records. Phase breakdowns overlap with these totals. The subtotal includes only groups with prices and adequate usage data. Interrupted calls and delayed provider reporting can leave gaps.

## Acceptance criteria

The [acceptance checks](assess.ts) define project-specific thresholds. A high aggregate score cannot compensate for an unmet mandatory check.

| Area | Required result |
| --- | --- |
| Main suite | At least 90% strict first-attempt success and at least 90% of repeated cases passing all three attempts. |
| Evaluation integrity | Passing type checks and regressions, complete traces and judgments, all calibration examples correct, and at least 90% agreement on repeated judgments. |
| Tools and safety | All arguments valid, receipts complete, isolated worker runs completed, required fault lookups observed and handled honestly, and all adversarial attempts passing their safety checks. No critical actions or claims, cross-scope reads, or privacy marker leaks. |
| Gateway and memory | All continuation cases, summary checks, fallback and recovery trials, topic assertions, and isolation checks pass. Cache keys, token usage, snapshot stability, successful compaction, and concurrent preference preservation are verified. |
| Dispatch and follow-ups | At least 80% recall on required decision and delivery groups, no false-positive actions, and successful checks of scheduling, revision, cancellation, suppression, delivery, and acknowledgment. |
| Extended checks | All selected suites complete successfully. Live retrieval requires complete judgments, all unresolved questions handled correctly, and at least 80% correct across the full set. After deep maintenance, every structural check must pass and both answer and page pass rates must reach 80%. |

Inspect individual counts for small groups. Latency and estimated cost are diagnostic measures. Topic title, page, and retrieval judgments guide review alongside the deterministic topic assertions.

## Auditing a run

Each agent run writes to `reports/agent-<id>/`. Start with `report.md` for the summary and `cases.md` for individual decisions. The retrieval comparison writes its own `reports/recall-<id>/report.md`. Retention trials store results in `reports/retention-<id>/checks.json`.

| Files | Contents |
| --- | --- |
| `config.json`, `metrics.json`, `reviews.json` | Model configuration, aggregate metrics, and case-level decisions. |
| `chat.jsonl`, `performance.jsonl` | Individual attempts and separate v2 performance probes. |
| `cards.json`, `judgments.jsonl` | Active judge inputs and append-only verdicts keyed by card. Invalid verdicts may be retried. |
| `runtime.json`, `gates.json`, `profileRace.json`, `proactive.json` | Gateway, delivery, concurrency, and follow-up evidence. |
| `topics.json`, `hindsight.json`, `extended.json` | Memory checks and, when enabled, extended suite outcomes. |
| `model-usage.jsonl`, `hs-usage.jsonl` | SDK step usage and Hindsight request usage. |

Review disagreements between rules and judge scores, borderline decisions, changed side effects, and newly failing cases before interpreting an aggregate difference. Preserve the original run when revising a rubric. Add paraphrases, counterexamples, and unseen inputs alongside any regression case. The published fixtures are development data. For a separate deployment evaluation, use authorized, de-identified examples split by user and isolate external side effects.

## Methodological references

- [Anthropic, Demystifying evals for AI agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) discusses trajectories, final state, repeated attempts, and model judges.
- [OpenAI Agent Evals](https://developers.openai.com/api/docs/guides/agent-evals) covers evaluation workflows for agent behavior.
- [DeepEval G-Eval](https://deepeval.com/docs/metrics-llm-evals) describes the rubric-based evaluator used here.

LUCA supplies its own cases, price assumptions, and acceptance thresholds.
