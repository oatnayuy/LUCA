# Contributing to LUCA

Bug reports, documentation fixes, regression tests, and implementation changes are welcome. Please follow the [code of conduct](CODE_OF_CONDUCT.md). Report suspected vulnerabilities through the [private security channel](SECURITY.md#reporting-a-vulnerability).

## Before you start

Search [existing issues](https://github.com/oatnayuy/LUCA/issues) for related work. For changes to the HTTP API, storage schema, memory boundaries, or task delivery, describe your use case and compatibility requirements in a [feature request](https://github.com/oatnayuy/LUCA/issues/new?template=feature_request.yml) so others can comment on the approach.

A useful [bug report](https://github.com/oatnayuy/LUCA/issues/new?template=bug_report.yml) includes the revision, environment, a minimal reproduction, and the expected and observed results. Replace real conversations with synthetic examples.

## Set up a checkout

Fork the repository, clone your fork, and create a branch from `main`. The following checks require Bun 1.4 or later. After installation they run without Docker, model credentials, or a local `.env` file.

```sh
bun install --frozen-lockfile
bun run demo
bun run check
bun run eval:agent
```

The [architecture guide](docs/architecture.md) maps the gateway, worker, and memory components to their source files. Use [the evaluation guide](docs/evaluation.md) when changing cases or scoring rules.

## Test your change

For the full Bun suite, use a dedicated local PostgreSQL database and Redis instance. On a fresh checkout with the default Compose settings, run the following commands from the repository root.

```sh
docker compose up -d --wait
DATABASE_URL=postgres://luca:luca@127.0.0.1:15491/luca bun run db:migrate
bun test
docker compose down
```

If you already use these ports or have a custom environment, follow the [test database instructions](docs/evaluation.md#local-checks). The tests create and remove their own records. Keep production data separate.

For Python judge changes, use Python 3.13 and the mocked provider tests.

```sh
python3.13 -m venv .venv-eval
.venv-eval/bin/python -m pip install -r scripts/agent-eval/requirements.txt
.venv-eval/bin/python scripts/agent-eval/test_judge.py
```

Live evaluations are optional and can incur provider charges. If you report a measurement, include the suite edition, model configuration, sample size, and failed or skipped attempts. See [the benchmark report](BENCHMARKS.md) for an example.

## Open a pull request

- Keep the change focused. Add a regression test for behavior changes and update the relevant English documentation.
- For schema changes, include the migration and describe how to upgrade an existing deployment. For new tools, document the permitted scopes and how the worker verifies completion.
- Run `git diff --check` and inspect the staged diff. Exclude credentials, personal data, local environment files, traces, and raw reports.
- Explain the problem, link related issues, and list the checks you ran. Note any compatibility changes or checks that still need verification.
