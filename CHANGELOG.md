# Changelog

## Unreleased

- Deploy the gateway, worker, PostgreSQL, Redis, and Hindsight with [one command](docs/deployment.md). The deployment uses separate credentials and volumes, runs migrations, and checks service readiness.
- Exercise the Docker deployment in CI with synthetic keys and verify that the worker delivers a task result to the authenticated inbox.
- Configure weekly [Dependabot updates](.github/dependabot.yml) for Bun, Python, GitHub Actions, Docker, and Compose.

## [0.1.0](https://github.com/oatnayuy/LUCA/releases/tag/v0.1.0) - 2026-12-19

First tagged release of LUCA, a TypeScript backend for conversational AI agents.

### Runtime

- Stream chat responses over HTTP with Server-Sent Events. Resume a retained generation from the last processed event ID for up to 24 hours.
- Keep separate Hindsight memory banks for main and side conversations. Share selected reply preferences and optionally run scheduled memory maintenance.
- Delegate reviews and text measurements to a BullMQ worker. Check required tool results, reconcile missed submissions, and save the final task state and inbox notification together in PostgreSQL.
- Schedule reminders, accept application events, and configure follow-up policies.

### Development and evaluation

- Run `bun run demo` with scripted model responses and in-memory services. The [HTTP walkthrough](docs/walkthrough.md) shows the corresponding gateway and inbox behavior with real storage.
- Follow the [architecture diagrams](docs/architecture.md) and [local setup instructions](README.md#quick-start) to run the gateway and worker.
- Validate versioned evaluation suites offline and run optional live comparisons. CI covers TypeScript, the offline demo, evaluation preflight, integration tests, and the Python judge with mocked providers.

### Known limitations

- A worker may reclaim an expired task. External actions need their own deduplication strategy. See [task delivery](docs/runtime.md#task-delivery).
- The [historical v2 evaluation](BENCHMARKS.md) missed both 90% conversation quality targets. No live quality score is available for this release.

Existing installations should review the [upgrade notes](docs/runtime.md#upgrading-an-existing-deployment) before switching database settings, queue prefixes, or memory indexes.
