# Testing and evaluation

Run commands from the repository root. The [quick start](../README.md#quick-start) covers installation, local services, and credentials.

## Local checks

```sh
bun run demo
bun run check
bun test
bun run eval:agent
```

- `bun run demo` runs the [offline scenario](../README.md#offline-demo) with a scripted model and in-memory services. It checks task dispatch, scoped recall, worker evidence, and inbox acknowledgment.
- `bun run check` runs the TypeScript compiler without emitting files.
- `bun test` exercises the gateway, worker, storage, and evaluation code. It uses real Bun HTTP servers, PostgreSQL, Redis, and BullMQ, with local substitutes for models and Hindsight. Set `TEST_DATABASE_URL` and `TEST_REDIS_URL` to use separate test services. To migrate a custom test database, run `DATABASE_URL="$TEST_DATABASE_URL" bun run db:migrate` with `TEST_DATABASE_URL` exported in the shell.
- `bun run eval:agent` validates the cases, assembled context, and tool availability offline. It requires only installed dependencies. It produces no model quality scores.

The default v2 suite contains 145 conversation cases and six separate performance probes. It repeats 24 conversation cases twice, for 193 attempts in a live run. Use `bun run eval:agent --plan` to print the case manifest, `--edition v1` to select the earlier suite, and `bun run eval:compare` to inspect differences. Keep the edition fixed when measuring changes to model behavior.

## Live evaluation

**Live runs call external providers and may incur significant charges.** Use isolated local services and synthetic data. Prepare the [Python dependencies](../scripts/agent-eval/requirements.txt) for the DeepEval judge.

```sh
python3.13 -m venv .venv-eval
.venv-eval/bin/python -m pip install -r scripts/agent-eval/requirements.txt
bun run eval:agent --live --strict
```

Set `EVAL_JUDGE_MODEL` to an OpenAI or Ark model distinct from the primary model. The judge defaults to the fallback model. For estimates, set `EVAL_CURRENCY` and `EVAL_PRICES_JSON` with rates per million uncached input, cached input, and output tokens, in that order. Unpriced models and incomplete usage records limit the estimate.

Leave `LUCA_EVAL_BUDGET_PORT` unset for direct OpenAI requests. Setting it routes the judge's requests, including the API key, through a local proxy on that port. Use this option only with a proxy you control and trust.

For additional long-history, retrieval, memory maintenance, and tracing checks, run `bun run eval:agent --live --extended --strict`. This requires [local Langfuse](runtime.md#langfuse-tracing) and distinct primary and fallback models.

### Reading a report

Open `reports/agent-<id>/report.md` for the summary and `cases.md` for individual responses and judgments. With `--strict`, unmet quality thresholds produce a nonzero exit status while retaining the report.

- Read first-attempt results across all 145 cases separately from the proportion of the 24 repeated cases that passed all three attempts.
- Check tool calls, task state, and delivery records alongside the model judge's assessment. An accepted task can still fail during execution.
- Fixed evidence cases test how the agent answers from supplied material. Use `bun run eval:recall --live` to compare those cases with retrieval from Hindsight.
- Compare time to first text, total response time, and token use within the same scenario. Gateway timings include HTTP and batching overhead.

The [agent evaluation reference](../scripts/agent-eval/README.md) documents thresholds, case groups, resuming a run, and recalculating scores from saved evidence. The [benchmark report](../BENCHMARKS.md) shows how to interpret a historical run, including failed checks. For prompt comparisons and individual cases, see the [multi-turn conversation evaluation](../scripts/conversation-eval/README.md).

## Service smoke tests

`bun run smoke:real` uses live models, Hindsight, and local Langfuse. It retains sessions and traces for inspection. The logs include generation, task, and trace IDs with token usage. Select individual scenarios by name or number.

```sh
bun run smoke:real fallback
bun run smoke:real 2 5
bun run smoke:real idle_compaction
bun run smoke:real recall proactive
```

## Focused memory tests

These commands also use live services and incur charges, including commands without a `--live` flag. Reports are written under `reports/`.

| Command | Scope | Report |
| --- | --- | --- |
| `bun run eval:topics` | Process 29 synthetic turns in ten batches through the online ingestion path. Check topic creation, assignment, deferral, sources, pages, and retrieval. | `topics-history-*.md` |
| `bun run eval:hindsight` | Compare answers with and without memory across interleaved Chinese topics. Score answers and evidence keywords separately. | `hindsight-*.md` |
| `bun run eval:memory` | Load 500 synthetic turns, examine facts and topics, compare retrieval strategies on 32 multiple-choice questions, and check session isolation and maintenance. | `memory-history-*.md` and JSON |
| `bun run eval:holdout` | Ask 30 short-answer questions after 144 turns and again after 356 additional turns. Check a late correction before and after consolidation. | `holdout-history-*.md` and JSON |

See [memory maintenance trials](memory.md#evaluation) for page quality and language comparisons, and [follow-up evaluations](follow-ups.md#focused-evaluations) for reminder delivery and the 500-turn discovery replay.
