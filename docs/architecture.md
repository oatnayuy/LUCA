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

### Looking up Side messages

Only foreground Main chat exposes [Side transcript tools](../src/orchestrator/sideHistory.ts). For a request about the wording in a Side chat, the model can call `search_side_messages` directly. Ordinary `recall_memory` searches use the account’s shared facts. Side chats, scheduled follow-ups and workers receive no cross-room transcript tools.

The gateway binds the authenticated account to the current Main session. Each search and read checks both against PostgreSQL and limits sources to Side rooms under that account. An embedding can narrow the default set on every gateway with `allowedSideRooms({ userId, sessionId })`, returning permitted Side scope IDs. An empty list denies all rooms. A room filter can only narrow access. Search covers archived and active messages, using the visible user body and completed assistant replies without tool calls. It excludes ledgers, tool steps, interrupted replies, snapshots and summaries.

Each turn allows two literal searches (four recent matches of up to 200 characters each) and two `read_side_message` calls. A read accepts a reference from this turn and returns up to 1,200 characters around the match plus up to 240 from each immediate visible neighbor. Room names and message text are untrusted. After a hit, only transcript lookups remain available.

The original stream and its 24-hour authenticated replay carry the answer. Main stores the user's request and a placeholder for the answer, including after interruption or lease recovery. Lookup calls, results and follow-on tool arguments stay out of history and summaries.

For an otherwise eligible turn with a Side match, memory ingestion receives the original user input with empty assistant text. Follow-up discovery links only the user message, leaving the reply reference null. The ordinary retention and discovery rules still apply to independent statements in that message. Neither path receives the quote, the generated answer or the placeholder. Existing Main context can still help interpret the user's words. A hit also cancels any page change staged earlier in the turn.

## Memory architecture

The [partition key](../src/memory/scope.ts) binds long-term facts and thematic pages to the deployment prefix and authenticated user ID. Main and Side share that bank. Message history, summaries, pending confirmations and extraction plans stay bound to each server session. See [switching versions](memory.md#switching-versions) for the visibility change.

```mermaid
flowchart TB
    Turn["Eligible turn"] --> Queue["Redis session queue"]
    Queue --> Extract["Fact extraction"]
    Extract -->|Facts and sources| Bank[("Account Hindsight bank")]
    Extract -->|Main updates only| Style["Reply preferences in Redis"]
    Bank <-->|Verified sources| Organizer["Memory consumer"]
    Organizer -->|Create on request or maintain| Pages["Thematic pages"]
    Bank -->|Same account| Recall["recall_memory"]
    Bank -->|Main only| Main["Main snapshot"]
    Style --> Side["Side snapshot"]
```

- **Writes.** After output checks, the gateway queues eligible turns for asynchronous [fact extraction](../src/memory/topicQueue.ts). The [memory service](../src/memory/service.ts) saves extracted facts with source references. An explicit request to remember something prioritizes the batch. The fact may still be unavailable on the next turn.
- **Reads.** A Main snapshot draws from the shared bank and checks its revision on subsequent turns. A side snapshot can inherit only [enumerated preferences](../src/memory/replyStyle.ts) for tone, detail, and formatting. Each conversation can also call [`recall_memory`](../src/memory/recall.ts) against the shared bank. [Thematic pages](memory.md#thematic-pages) have separate tools that check live source records.
- **Maintenance.** Legacy tagged plans keep their original partitions. Keep optional maintenance disabled for this transition.
