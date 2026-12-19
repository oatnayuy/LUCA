# LUCA

LUCA is a TypeScript backend for conversational AI agents. It streams responses over HTTP, maintains long-term memory for each conversation, and runs background tasks that can outlast a client connection.

For example, a user can request a document review, continue chatting, and close the application before the review finishes. LUCA saves the result and its inbox notification in a single PostgreSQL transaction. When the user returns, the client can retrieve the review without resubmitting the document.

## Architecture

LUCA runs as two Bun processes. The [HTTP gateway](src/index.ts) uses Hono and the AI SDK to stream responses and coordinate tool calls. The [worker](src/worker.ts) consumes BullMQ jobs, processes scheduled follow-ups, and performs maintenance.

| Capability | Behavior |
| --- | --- |
| Resumable streaming | The gateway streams Server-Sent Events (SSE). Redis retains each response for 24 hours so a client can reconnect from its last event ID. |
| Conversation memory | Each user has one main conversation and can open multiple side conversations. Each conversation has its own Hindsight memory bank. Only selected reply preferences carry over from the main conversation to side conversations. |
| Tool execution | The model loads skills on demand. The runtime limits model steps and tool calls, validates task inputs, and checks required tool results before accepting a worker response. |
| Background tasks | PostgreSQL holds task state and inbox events. The worker checks for missed queue submissions and can reclaim tasks after a lease expires. |
| Follow-ups | Users can schedule reminders in the main conversation. Applications can also submit events or enable policy-based follow-ups. |

## Quick start

Install **Bun 1.4 or later** and **Docker with Docker Compose**. Run all commands from the repository root. For an existing deployment, review the [upgrade notes](docs/runtime.md#upgrading-an-existing-deployment) before starting services.

### 1. Prepare the database and queue

```sh
bun install --frozen-lockfile
test -f .env || cp .env.example .env
docker compose up -d --wait
bun run db:migrate
```

The default stack exposes PostgreSQL on `127.0.0.1:15491` and Redis on `127.0.0.1:16391`. At this point you can run the [local checks](#testing-and-evaluation) without model credentials.

### 2. Configure inference and memory

Set the following values in `.env`. The [example configuration](.env.example) uses OpenAI for generation and memory processing, and SiliconFlow for embeddings and reranking. These services receive request data and may incur charges.

| Variable | Value |
| --- | --- |
| `AUTH_SECRET` | A signing secret of at least 32 characters. Generate one with `openssl rand -hex 32`. |
| `OPENAI_API_KEY` | An OpenAI key with access to the configured models. |
| `SILICONFLOW_API_KEY_FILE` | The absolute path to a file containing only the SiliconFlow key. Docker mounts this file as a secret. |

```sh
docker compose -f compose.hindsight.yml up -d
curl -fsS http://127.0.0.1:18888/health
```

Hindsight initializes its database on first launch. Repeat the health check until it reports `healthy`. See [runtime configuration](docs/runtime.md) for other model providers and optional Langfuse tracing.

### 3. Start the gateway and worker

Run `bun run start` in one terminal and `bun run worker` in another. Both processes must use the same database, Redis instance, and `REDIS_PREFIX`. Wait for `gateway_ready` and `worker_ready`.

### 4. Send a request

The gateway requires an HS256 bearer token with a user ID (`sub`), the audience `luca`, and an expiration time (`exp`). In a third terminal, issue a ten-minute token for a local test user and open a stream.

```sh
LUCA_TOKEN=$(bun -e '
  import { sign } from "hono/jwt"
  const claims = { sub: "local-demo", aud: "luca", exp: Math.floor(Date.now() / 1000) + 600 }
  console.log(await sign(claims, process.env.AUTH_SECRET, "HS256"))
')

curl -N http://127.0.0.1:3000/chat/stream \
  -H "Authorization: Bearer $LUCA_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"scope":{"scopeType":"main"},"text":"Count the characters in the word LUCA."}'
```

The first `ready` event contains a `sessionId` and a `generationId`. Read the answer from `delta` events until the stream ends with `done`, `interrupted`, or `failed`. In an application, issue tokens on a trusted server and keep `AUTH_SECRET` out of client code.

## HTTP API

All routes require `Authorization: Bearer <token>`. To open a side conversation, use `{"scopeType":"side","scopeId":"room-a"}` as the `scope` value.

| Method and route | Purpose |
| --- | --- |
| `POST /chat/stream` | Submit `{scope, text}` and stream the response. |
| `GET /chat/stream?generationId=…` | Resume the same generation. Pass the last processed SSE ID in `Last-Event-ID` or `lastEventId`. |
| `GET /events` | Stream `task` and `proactive` notifications across the authenticated user's conversations. |
| `GET /inbox` | Retrieve up to 100 unacknowledged task `events` and 100 proactive `messages`. |
| `POST /inbox/ack` | Acknowledge displayed results by sending `taskIds`, `messageIds`, or both. |
| `GET /tasks` | List the user's 100 most recent tasks, including status and result summaries. |

## Testing and evaluation

```sh
bun run check
bun test
bun run eval:agent
```

The test suite uses a migrated PostgreSQL database and Redis with local substitutes for models and Hindsight. The evaluation command validates the case definitions offline. [Continuous integration](.github/workflows/ci.yml) runs these checks and tests the Python judge with mocked providers. Live evaluation runs separately and requires model credentials and a Python environment.

## Documentation

| Guide | Topics |
| --- | --- |
| [Runtime and deployment](docs/runtime.md) | Provider settings, upgrades, stream recovery, and task delivery |
| [Skills and workers](docs/skills.md) | Built-in skills, task payloads, and completion checks |
| [Long-term memory](docs/memory.md) | Topic extraction, retrieval, and scheduled maintenance |
| [Follow-ups](docs/follow-ups.md) | Reminders, application events, and discovery policies |
| [Evaluation](docs/evaluation.md) | Test environments, live runs, and report interpretation |

## Contributing

Include a regression test for changes to runtime behavior and run the [local checks](#testing-and-evaluation) before opening a pull request. Use synthetic conversations for examples and tests. Keep credentials, personal data, and raw evaluation reports out of commits and issue descriptions.

## License

LUCA is distributed under the [MIT License](LICENSE).
