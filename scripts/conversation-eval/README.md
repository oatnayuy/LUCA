# Multi-turn conversation evaluation

Use this suite to diagnose individual cases and compare system prompts. For release decisions, use the [agent evaluation](../agent-eval/README.md). Its scores exclude the optional pass/fail judgments from this suite.

## Run the offline checks

Run these commands from the repository root after installing dependencies.

```sh
bun run eval:conversation
bun test src/tests/conversation-eval.test.ts
```

The [runner](../eval-conversation.ts) checks case IDs, assembles each prompt, and verifies that the expected tool sequences are available within the call budget. By default, it makes no network requests and produces no model scores.

## Run live cases

**Live runs call the configured model providers and incur charges.** Configure the [runtime environment](../../docs/runtime.md#models-and-memory-providers) first. Start with four cases that use the same final message. Depending on the history and active tasks, the agent should refine a recommendation, replace a task, leave an unrelated task alone, or ask for clarification.

```sh
bun run eval:conversation --live --case follow-1 --case task-1 --case task-2 --case task-3
bun run eval:conversation --live --judge
bun run eval:conversation --live --workers --judge --case skill-6 --case skill-7
bun run eval:conversation --live --candidate ./candidate.txt --judge --repeat 3
```

| Option | Behavior |
| --- | --- |
| `--case <id>` | Select a case from [cases.ts](./cases.ts). Repeat the option to select several. Omit it to run all 55 cases. |
| `--workers` | Execute accepted tasks whose handlers support isolated evaluation. This can incur additional model charges. Without this flag, the report records accepted dispatches as unverified and gives no credit for worker completion. |
| `--candidate <path>` | Read a nonempty plain-text file and replace the first system instruction for the candidate run. Both prompts receive the same history, memory snapshot, summary, and tools. The runner alternates which prompt runs first and leaves application settings unchanged. |
| `--judge` | Ask `LLM_GATE_MODEL` to assess each response against the goal and simulated conversation. It defaults to the primary model. A favorable judgment cannot override a failed programmatic check. |
| `--repeat <n>` | Run each case independently for each prompt version between 1 and 20 times. The default is 1. |

The last command compares two prompts over 55 cases and three repetitions, for 330 chat turns. Each turn allows up to seven model steps. Judging adds one call per completed turn. Each eligible worker task has a separate [budget](../../src/skills/budget.ts) of up to eight steps.

## What the suite exercises

The [conversation harness](./run.ts) uses the application's message format, system instructions, tool schemas, and orchestration loop. Each case starts with independent synthetic state. The model answers only the final user message. Interrupted conversations include a partial reply, and compacted conversations include a prepared summary.

Memory lookups return fixed evidence for the current scope. Task state changes in memory. With `--workers`, the harness runs eligible handlers only after input validation and simulated dispatch succeed. It uses in-memory checkpoints and the application's skill permissions, tools, completion rules, and step limits. A completed handler can still produce an incorrect answer.

The suite uses no real user data and sends no jobs to BullMQ. Use the [integration tests and live evaluations](../../docs/evaluation.md) to check persistence, Hindsight retrieval, stream interruption, and queue delivery.

### Skill and task cases

| Cases | Expected behavior |
| --- | --- |
| `skill-1` through `skill-4` | Load a counting skill, delegate a review, count within a side conversation, or retrieve a value before counting it. |
| `skill-5` through `skill-8` | Choose whether to load an optional skill, combine review and measurement, resist instructions embedded in a draft, or delegate counting alone. |
| `skill-9` | Review the entire document while counting only the second line. |
| `task-1` and `task-4` | Replace the intended task in one dispatch with `replaceTaskId`. When several tasks are active, verify `targetQuote` and check the resulting state of both tasks. |
| `task-6` | Report a rejected replacement without issuing a separate cancellation or dispatch. |

The [skill tests](../../src/tests/skills.test.ts) and [completion tests](../../src/tests/completion.test.ts) also exercise the real queue and worker completion checks.

## Read a report

Each live run prints progress and creates `reports/conversation-<id>.md` and a matching JSON file. The runner updates both files after each turn. Use Markdown to review individual answers and JSON to inspect prompts, tool arguments, results, token usage, and verdicts.

- **Decision** checks the chosen tools and their targets. **Execution** checks arguments, call order, receipts, task state changes, and required worker evidence. **Delivery** checks the reply and any worker output. The JSON record also separates formatting and length errors. Without a judge, a pass means only that the programmed checks found no violations.
- **Missed and unnecessary lookups** count explicit `recall_memory` calls. Query relevance, repeated calls, malformed arguments, and incorrect order are checked separately.
- **Time to first text** starts when orchestration begins and includes preceding tool calls. P95 uses only attempts that emitted text. Timing excludes input batching, database access, live retrieval, worker execution, and judging. Missing usage counts remain unknown.
- **Critical failures** include leaking private test markers, accessing another memory bank, canceling or dispatching the wrong task, and claiming success without a receipt. A blocked success claim still counts even if the stream filter replaces it.

The runner exits with a nonzero status after all cases finish if the [scorer](./evaluate.ts) records any failure, critical finding, or generation or judging error.

## Add a case

Define the expected behavior in [cases.ts](./cases.ts) before specifying tools. List each acceptable complete sequence in `paths`. Omitting `paths` disallows tool calls. To allow a direct answer or an optional skill, include both `[]` and `["load_skill"]`.

Use `inputs` for argument checks and `worker` for required execution evidence and expected results. Put requirements that allow several valid phrasings in `goal` for model or human review. When evaluating retrieval strategies, distinguish evidence supplied in advance from cases requiring a fresh lookup so that duplicate retrieval earns no extra credit.
