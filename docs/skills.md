# Skills and background tasks

The [skill catalog](../src/skills/catalog.ts) defines what the model can do in each conversation. Each entry describes when to use the skill, when to skip it, and what it can deliver. The model receives the directory at the start of a turn. A call to `load_skill` activates the instructions and tools for the next step. Activation lasts for the current turn or job.

| Skill | Conversation | Execution | Purpose |
| --- | --- | --- | --- |
| `compare_options` | Main or side | Chat | Compare alternatives against the same criteria. |
| `text_metrics` | Main or side | Chat or worker | Count Unicode code points or lines with `count_text`. |
| `review_text` | Main | Worker | Review supplied text against an objective, optionally with a separate measurement. |

## Delegating a review

The default [worker registry](../src/workers/registry.ts) exposes one task type, `run_skill`. The chat model can call `dispatch_async_task` with the following arguments to review a draft and count the characters in its body. This is an internal tool call. Clients send the user's request through [the chat API](../README.md#http-api).

```json
{
  "taskType": "run_skill",
  "title": "Review the release schedule",
  "payload": {
    "skill": "review_text",
    "objective": "Identify any conflicts between the release and testing dates.",
    "text": "Release schedule\nRelease on Wednesday. Begin testing on Thursday.",
    "checks": [
      {
        "skill": "text_metrics",
        "range": "excerpt",
        "excerpt": "Release on Wednesday. Begin testing on Thursday.",
        "fields": ["characters"]
      }
    ]
  }
}
```

Keep the primary objective separate from the exact source text. The entry skill receives the full text. Each additional check must select `"range": "full"` or `"range": "excerpt"`. An excerpt must occur exactly once, including whitespace and punctuation. Ask for clarification if two passages match. New jobs use structured `checks`. The worker retains support for older queued jobs with string checks and `targets`.

The [skill runtime](../src/skills/runtime.ts) restricts the worker to the entry skill and explicitly assigned checks that the entry permits. Permissions do not propagate through dependencies. The worker has no tools for reading chat history, searching long-term memory, or dispatching more tasks. Once the gateway delegates a check, it suppresses matching local tool calls on the same material for the rest of the turn.

## Results and validation

For a measurement alone, supply a payload such as `{"skill":"text_metrics","objective":"Count lines","text":"Alpha\nBeta","fields":["lines"]}`. The worker binds the exact text to the tool and returns the requested fields directly. In a mixed task, it appends the verified measurements to the model's review. A model-generated JSON field cannot overwrite a measured value.

Use `deliverable` for explicit output constraints. For example, `{"format":"json","requiredFields":["findings"],"maxChars":400}` requests a JSON object with a `findings` field. Only JSON supports `requiredFields`. The maximum stored summary is 500 characters.

[Completion checks](../src/skills/completion.ts) can require specific tools, bind their inputs to payload fields, validate raw results, and check the final text or parsed JSON. Missing evidence or invalid output can trigger up to two correction attempts within the remaining budget. A task that still fails validation ends as `failed`. Assess the accuracy of qualitative findings separately.

## Execution limits

| [Budget](../src/skills/budget.ts) | Chat turn | Worker task |
| --- | ---: | ---: |
| Maximum steps | 7 | 8 |
| Maximum tool calls | 8 | 12 |
| Output tokens before the final step is requested | 4,096 | 6,144 |

The last model step is reserved for the answer. A run can activate up to three skills with an estimated total of 1,800 instruction tokens. Duplicate dispatch and cancellation requests with identical arguments execute at most once per run.

## Cancellation and replacement

Use `cancel_async_task` to stop a task. To replace a task, call `dispatch_async_task` once with `replaceTaskId` and the complete replacement. When multiple tasks are active, `targetQuote` must appear in the current request and uniquely identify the old task by title. Ask for clarification if the target is ambiguous.

The [control tools](../src/orchestrator/controlTools.ts) commit the previous task's cancellation, its notification, and the new task together. A successful dispatch returns `pending` and a new `taskId`. A replacement also returns `replacedTaskId`. The gateway streams the model’s wording unchanged even if it contradicts a tool result. Use task records to verify dispatch and cancellation. Clients can track completion through [task notifications](runtime.md#task-delivery).

## Adding a skill or handler

Define the allowed scopes and separate `chat` and `worker` bindings in the catalog. Declare `worker.entry` for direct dispatch, `entry.allow` for permitted checks, and `worker.receipt` for numeric fields that the program should deliver. Test-only handlers and research fixtures are registered separately.

For a custom task type, define a Zod payload schema and register a handler. Use [`createLlmWorkerHandler`](../src/workers/llmWorker.ts) for model-driven work. Run each step through `context.step` so the [worker](../src/workers/runner.ts) can check cancellation and ownership. Honor the supplied `AbortSignal` and make external actions idempotent using the task ID.
