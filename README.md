# LUCA

[![CI](https://github.com/oatnayuy/LUCA/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/oatnayuy/LUCA/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/oatnayuy/LUCA)](https://github.com/oatnayuy/LUCA/releases/latest)
[![Bun 1.4 or later](https://img.shields.io/badge/Bun-1.4%2B-171717)](https://bun.sh/)
[![MIT License](https://img.shields.io/badge/license-MIT-287653)](LICENSE)

LUCA is a TypeScript backend for conversational AI agents. It provides resumable response streams, account-wide long-term memory with separate conversation histories, and background tasks that can outlast a client connection.

A user can request a document review, continue chatting, and close the application before the review finishes. LUCA saves the result and its inbox notification in a single PostgreSQL transaction. When the user returns, the client can retrieve the review without resubmitting the document.

[Offline demo](#offline-demo) · [Docker deployment](#docker-deployment) · [Manual setup](#quick-start) · [HTTP API](#http-api) · [Benchmarks](BENCHMARKS.md)

## Offline demo

Install [Bun](https://bun.sh/) 1.4 or later. After dependency installation, the demo runs without network access, API keys, Docker, or a database.

```sh
git clone https://github.com/oatnayuy/LUCA.git
cd LUCA
bun install --frozen-lockfile
bun run demo
```

The demo queues a schedule review and asks who approves releases. Main and Side can recall the same answer. A different account has no evidence. While the client is disconnected, the worker verifies the line count. On return, the client reads and acknowledges the review.

[Earlier terminal recording](docs/assets/demo.gif) shows the former per-room memory behavior. Run the demo above for the current account boundary.

The [demo](scripts/demo.ts) runs LUCA's orchestration loop, skill validation, memory key selection, and worker completion checks. It scripts the model and client and keeps the queue, memory banks, and inbox in memory. The recording includes pauses for readability. See the [HTTP walkthrough](docs/walkthrough.md) for responses captured with the gateway, PostgreSQL, Redis, and BullMQ.

## Docker deployment

From the repository root on `main`, run the following command with Bash, OpenSSL, and Docker Compose installed.

```sh
./deploy.sh
```

On first use, enter distinct OpenAI and SiliconFlow API keys at the hidden prompts. The script creates a private `.env.deploy` file, builds the application, starts PostgreSQL, Redis, and Hindsight, applies migrations, and waits for the gateway and worker to become healthy. Only the gateway is published at `http://127.0.0.1:3000`. Live requests can incur provider charges.

Run `./deploy.sh status` to inspect the services or `./deploy.sh down` to stop them while retaining data. The [deployment guide](docs/deployment.md) covers the first authenticated request, configuration, backups, and upgrades. This feature is available on `main` after v0.1.0.

## Architecture

The [HTTP gateway](src/index.ts) uses Hono and the AI SDK to stream responses and coordinate tool calls. A separate [worker](src/worker.ts) runs skills, scheduled follow-ups, and optional memory maintenance. Both processes run on Bun.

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

See the [conversation lifecycle](docs/architecture.md#conversation-lifecycle) for interruption and replay, and the [memory architecture](docs/architecture.md#memory-architecture) for retrieval, isolation, and Dreaming.

| Capability | Behavior |
| --- | --- |
| Resumable streaming | The gateway streams Server-Sent Events (SSE). Redis retains each response for 24 hours so a client can reconnect from its last event ID. |
| Conversation memory | Each user has one main conversation and can open multiple side conversations. One Hindsight bank per deployment and account holds shared facts and explicitly organized pages. Histories and summaries stay separate. Only Main can look up original Side wording on demand. [Review the upgrade boundary before switching](docs/memory.md#switching-versions). |
| Tool execution | The model loads skills on demand. The runtime limits model steps and tool calls, validates task inputs, and checks required tool results before accepting a worker response. |
| Background tasks | PostgreSQL holds task state and inbox events. The worker checks for missed queue submissions and can reclaim tasks after a lease expires. |
| Follow-ups | Users can schedule reminders in the main conversation. Applications can also submit events or enable policy-based follow-ups. |

## Quick start

For manual development, install **Bun 1.4 or later** and **Docker with Docker Compose**. Skip this section if you used the [Docker deployment](#docker-deployment). Run all commands from the repository root. For an existing deployment, review the [upgrade notes](docs/runtime.md#upgrading-an-existing-deployment) before starting services.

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
  -d '{"scope":{"scopeType":"main"},"text":"Review this schedule in the background. Identify the scheduling conflict, count the lines, and return a JSON object with finding and lines.\n09:00  Publish the release\n10:00  Approve the release"}'
```

The first `ready` event contains a `sessionId` and a `generationId`. Read the answer from `delta` events until the stream ends with `done`, `interrupted`, or `failed`. In an application, issue tokens on a trusted server and keep `AUTH_SECRET` out of client code.

A `done` event ends the chat response. The review can still be pending. Follow the [walkthrough](docs/walkthrough.md#2-resume-a-response) to resume a stream and retrieve the completed review.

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

The [benchmark report](BENCHMARKS.md) covers a historical v2 run, including retrieval quality, latency, and failed checks. It recorded 126/145 first-attempt passes and 17/24 cases that passed all three attempts. Both fell below the 90% target. The run predates v0.1.0.

## Documentation

| Guide | Topics |
| --- | --- |
| [Architecture](docs/architecture.md) | System components, streaming lifecycle, and memory diagrams |
| [HTTP walkthrough](docs/walkthrough.md) | Review submission, SSE replay, and inbox acknowledgment |
| [Docker deployment](docs/deployment.md) | Single-host installation, credentials, upgrades, and troubleshooting |
| [Runtime configuration](docs/runtime.md) | Provider settings, upgrades, stream recovery, and task delivery |
| [Skills and workers](docs/skills.md) | Built-in skills, task payloads, and completion checks |
| [Long-term memory](docs/memory.md) | Fact extraction, thematic pages, retrieval and upgrade boundaries |
| [Follow-ups](docs/follow-ups.md) | Reminders, application events, and discovery policies |
| [Evaluation](docs/evaluation.md) | Test environments, live runs, and report interpretation |

## Contributing

Read the [contribution guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md) before opening an issue or pull request. Use the [security policy](SECURITY.md) to report a vulnerability privately. See the [changelog](CHANGELOG.md) for release history.

## License

LUCA is distributed under the [MIT License](LICENSE).
