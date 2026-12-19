# LUCA architecture

## System architecture

LUCA runs two Bun processes. The [gateway](../src/index.ts) serves HTTP requests and streams responses. The [worker](../src/worker.ts) runs background tasks, scheduled follow-ups, and optional memory maintenance. Both can continue working after a client disconnects.

```mermaid
flowchart TB
    Client["Client application"] <-->|HTTP and SSE| Gateway["Hono gateway"]
    Gateway <-->|Chat history| Database[("PostgreSQL")]
    Gateway <-->|Leases and replay| Cache[("Redis")]
    Gateway <-->|Generation| Models["Model providers"]
    Gateway <-->|Write and recall| Memory["Hindsight"]
    Database <-->|Tasks and inbox| Worker["Background worker"]
    Cache <-->|BullMQ jobs| Worker
    Models <-->|Inference| Worker
    Memory <-->|Recall and maintenance| Worker
```

Consider a user who requests a background document review and then closes the application.

1. The [gateway records the task](../src/orchestrator/controlTools.ts) in PostgreSQL before submitting its ID to BullMQ. If submission fails, the [worker reconciles outstanding tasks](../src/workers/queue.ts).
2. The [worker claims the task](../src/workers/runner.ts) and runs the assigned [skills](skills.md) against the supplied document. A lease protects the database result. If a handler calls an external service, use the task ID as an idempotency key because a later worker may reclaim the task.
3. The worker [commits the result and inbox event together](../src/db/tasks.ts). Redis Pub/Sub prompts the gateway to check for new notifications. A returning client can retrieve the review with `GET /inbox` and [acknowledge it after display](runtime.md#task-delivery).

## Conversation lifecycle

A session identifies a conversation. A generation identifies one batch of input within it. The [gateway](../src/gateway/http.ts) returns both IDs in the first Server-Sent Event (SSE). Messages arriving during the same debounce window share a generation.

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant R as Redis
    participant M as Models
    C->>G: POST /chat/stream
    G->>R: Buffer input by session
    G-->>C: ready with both IDs
    G->>R: Claim batch after 1.2 s of quiet
    G->>M: Start primary model step
    opt Primary fails or times out before output
        G->>M: Switch to fallback once
    end
    loop Each text fragment
        M-->>G: Text
        G->>R: Append checked delta
        G-->>C: delta with event ID
    end
    alt A newer batch becomes due
        G->>M: Abort active generation
        G->>R: Record interrupted
    else Generation finishes
        G->>R: Record done or failed
    end
    alt Client stays connected
        G-->>C: Terminal event
    else Client reconnects
        C->>G: GET with generation ID and cursor
        G->>R: Read events after cursor
        R-->>G: Retained events
        G-->>C: Replay through the terminal event
    end
```

**Fallback.** The [model router](../src/llm/provider.ts) allows eight seconds for the first usable output of a step. Once the primary produces text, reasoning, or a tool call, switching models could duplicate work. An earlier failure can switch the rest of the turn to the fallback. The [chat loop](../src/orchestrator/loop.ts) persists completed tool steps before continuing and [limits each turn](../src/skills/budget.ts) to seven steps and eight tool calls.

**Preemption.** When another batch becomes due in the same session, the [lease holder](../src/gateway/debouncer.ts) interrupts the current generation. If the gateway exits, another instance can [recover the buffered text](../src/gateway/generate.ts) after the lease expires without rerunning the tools. A task already submitted to the worker has its own lifecycle.

**Reconnection.** A client can [resume a stream](runtime.md#stream-recovery) during generation or after it ends. Redis [retains the stream](../src/gateway/streamBuffer.ts) for 24 hours. Use the same authenticated user and send the last processed event ID in `Last-Event-ID`. A terminal `interrupted` event ends replay at the recorded partial answer.

## Memory architecture

The [partition key](../src/memory/scope.ts) selects one Hindsight bank for every write and explicit lookup. The key includes the deployment prefix, user ID, and scope type. Side conversations also include the server's session ID. A user therefore has one main bank and a separate bank for each side conversation.

```mermaid
flowchart TB
    Turn["Eligible turn"] --> Queue["Redis topic queue"]
    Queue --> Extract["Topic extraction"]
    Extract -->|Facts and sources| Bank[("Scoped Hindsight bank")]
    Extract -->|Main updates only| Style["Reply preferences in Redis"]
    Dream["Dreaming worker"] <-->|Optional maintenance| Bank
    Bank -->|Same scope| Recall["recall_memory"]
    Bank -->|Main only| Main["Main snapshot"]
    Style --> Side["Side snapshot"]
```

- **Writes.** After output checks, the gateway queues eligible turns for asynchronous [topic processing](../src/memory/topicQueue.ts). The [memory service](../src/memory/service.ts) saves extracted facts with source references. An explicit request to remember something prioritizes the batch. The fact may still be unavailable on the next turn.
- **Reads.** A main snapshot draws from the user's main bank. A side snapshot can inherit only [enumerated preferences](../src/memory/replyStyle.ts) for tone, detail, and formatting. Each conversation can also call [`recall_memory`](../src/memory/recall.ts) against its own bank. The session retains its snapshot until [context compaction](../src/context/compactor.ts) refreshes it.
- **Maintenance.** [Dreaming](memory.md#dreaming) is disabled by default. When enabled, the [worker](../src/workers/dreaming.ts) reviews idle sessions one bank per job. The [maintenance cycle](../src/memory/dreaming/cycle.ts) checks for concurrent chat and pending writes. PostgreSQL and Hindsight commit separately, so a partial run may require [manual recovery](memory.md#manual-runs-and-undo).
