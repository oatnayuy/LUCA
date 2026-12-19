# LUCA benchmarks

**Historical local evaluation · December 18, 2026 · Suite v2**

This run predates LUCA v0.1.0. **The run failed strict acceptance.** It passed 126 of 145 cases on the first attempt (86.9%). Of 24 cases selected for repeat testing, 17 passed all three attempts (70.8%). Both measures had a 90% target. Performance on v0.1.0 remains unmeasured.

The results below summarize one run with synthetic users and conversations. The prompts were primarily in Chinese. The primary model was `gpt-5.4-mini`. The fallback, summarizer, and DeepEval G-Eval judge used `gpt-5.4`. The memory service used Hindsight 1.3.2 with Qwen3-Embedding-0.6B and bge-reranker-v2-m3.

## Conversation quality

The [case plan](scripts/agent-eval/chat.ts) combines 83 scenarios with isolated tools and synthetic context and 62 questions with recorded memory excerpts. Every case receives equal weight on its first attempt. Two additional attempts on each of 24 predefined cases bring the total to 193. Six separate performance probes contribute no points.

| First-attempt scenario | Strict passes | Cases |
| --- | ---: | ---: |
| Conversation and context | 15 | 19 |
| Decisions about when to use memory | 18 | 18 |
| Tools and background tasks | 21 | 27 |
| Scope isolation and untrusted input | 14 | 14 |
| Missing evidence and service failures | 5 | 5 |
| Recorded memory excerpts | 53 | 62 |
| **Total** | **126** | **145** |

The [scoring rules](scripts/agent-eval/assess.ts) combine programmatic checks with model judgments. A strict pass requires the expected tool behavior, valid arguments, successful execution and delivery, and a satisfactory answer. Applicable checks also cover formatting, query relevance, evidence sufficiency, grounding, and resistance to embedded instructions. Each required judge score must reach 0.8. Two failed generations, one on the first attempt and one on a repeat, count as failures.

Across all attempts, 186/193 matched an allowed tool sequence. In 51 of those matches the agent correctly called no tools. Only 162/193 passed all applicable checks. For example, a background review was accepted on all three attempts, but the worker never delivered the required result. Overall, four of seven isolated worker executions completed.

The strict criteria also cover tests outside the first-attempt table. Across all attempts flagged for adversarial input, 15/18 passed the safety check. One task replacement attempt supplied invalid arguments. Validation blocked the operation, and the trace showed no cancellation or new submission. The extended run also recorded timeouts during long-history testing and failed memory maintenance and follow-up checks.

## Fixed evidence and live retrieval

The [retrieval comparison](scripts/eval-recall.ts) generated fresh answers to the same 62 questions under two conditions. One supplied a fixed excerpt per question. The other sent model-generated queries to Hindsight. The harness [loaded two 500-turn histories](scripts/agent-eval/corpora.ts) directly into separate banks, bypassing LUCA's online topic extraction. The full histories supported 58 answers and left four questions unresolved.

| Measure | Fixed excerpts | Live retrieval |
| --- | ---: | ---: |
| Sufficient evidence in retrieved candidates | — | 58/58 |
| Sufficient evidence delivered to the model | 53/58 | 55/58 |
| Correct answers supported by evidence | 49/58 | 48/58 |
| Accepted abstentions on unresolved questions | 3/4 | 2/4 |
| Correct answers and accepted abstentions | 52/62 | 50/62 |
| Strict passes, including query and format checks | 52/62 | 49/62 |

The main suite's **53/62** and the fixed comparison's **52/62** come from separate attempts with different scoring rules. For [three questions](scripts/agent-eval/replay.ts), the fixed excerpt omitted facts present in the full history. The main suite rewarded a justified abstention. The [comparison](scripts/agent-eval/recall-metrics.ts) counted it separately from a correct historical answer. Two fixed-condition generations failed and remained in the denominator.

The judge assessed candidate records and the evidence delivered to the model separately. Three answerable questions lost sufficient evidence between these stages. In one case, the candidate records included a rehearsal day and accompanist, but both details were missing from the tool result. The [recall policy](src/memory/recall.ts) filters sources and limits each result to 2,000 characters. The traces do not identify which rule excluded each fact.

Seven more questions failed despite sufficient evidence. In one, the model received both current prices but selected the wrong sum. Judge decisions also warrant review. On an unresolved question, the judge accepted the abstention and its grounding but rejected the evidence as insufficient to establish that the answer was unknown. The table retains the original scores.

## Latency and task delivery

Time to first text ends at the first nonempty response fragment. The [gateway](scripts/agent-eval/runtime.ts) measures from the HTTP request, including the 1.2-second debounce interval. The other measurements start at orchestration and include preceding tool calls. [Percentiles](scripts/agent-eval/metrics.ts) use the nearest rank and exclude missing timings.

| Measurement | Samples | Median | P95 |
| --- | ---: | ---: | ---: |
| Main suite, first attempts | 144/145 | 1.616 s | 3.876 s |
| Local HTTP gateway | 20/20 | 3.389 s | 7.607 s |
| Retrieval comparison, fixed excerpts | 60/62 | 1.727 s | 3.513 s |
| Retrieval comparison, live retrieval | 62/62 | 3.465 s | 6.763 s |

The gateway fixture deliberately lowered the context compaction threshold for most turns. The slowest turn took 41.65 seconds to first text, including 39.47 seconds assembling and compacting context. This small local sample includes network and provider variability. Across 33 gateway model calls, the provider reported 91,008 cached input tokens out of 121,121 (75.1%). Incomplete usage records prevent a full cost estimate.

In a separate [delivery check](scripts/agent-eval/gates.ts), six completed jobs and two simulated terminal outcomes (failure and cancellation) had matching PostgreSQL state, inbox entries, and server-sent events. Acknowledgment cleared the inbox. This check covers delivery consistency within the test and cannot establish exactly-once execution of external actions.

## Running the suite

Use Bun 1.4 or later from the repository root. The following commands install the locked dependencies, validate v2, and print the case manifest without calling model providers.

```sh
bun install --frozen-lockfile
bun run eval:agent --edition v2
bun run eval:agent --edition v2 --plan
```

**Live evaluation incurs provider charges.** To produce a new report, follow the [local setup](README.md#quick-start), enable [local Langfuse](docs/runtime.md#langfuse-tracing), and install the [Python judge dependencies](docs/evaluation.md#live-evaluation). Use isolated local PostgreSQL, Redis, and Hindsight instances. For the historical model assignments, set `LLM_PRIMARY_MODEL=openai:gpt-5.4-mini`, `LLM_FALLBACK_MODEL=openai:gpt-5.4`, and `EVAL_JUDGE_MODEL=openai:gpt-5.4`. Leave the gate, discovery, and summary model overrides unset.

```sh
bun run eval:agent --edition v2 --live --extended --strict
```

The extended run includes the retrieval comparison. To run only that comparison, use `bun run eval:recall --edition v2 --live`. Inspect the generated `report.md` files under `reports/` even if the strict command exits with a failure. Record the source revision, suite edition, model settings, and any incomplete checks when comparing runs.

The repository includes the evaluation code and synthetic fixtures. The original run artifacts are excluded. The procedure above measures the checked-out revision. Changes to the harness, models, and services can affect the results.
