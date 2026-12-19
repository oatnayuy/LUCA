# Single-host Docker deployment

The [deployment script](../deploy.sh) builds LUCA from your checkout and starts PostgreSQL, Redis, Hindsight, the HTTP gateway, and the background worker. It applies database migrations before starting either application process. Only the gateway publishes a host port, bound to `127.0.0.1`.

Use this setup for a private, single-host installation. To develop with Bun on the host or connect to a separately managed memory service, use the [manual setup](../README.md#quick-start).

## First deployment

Use Bash, OpenSSL, and Docker with Linux containers and a recent Compose plugin. Use Compose v2.24.4 or later for the port overrides. The first build needs access to Docker Hub, GitHub Container Registry, and the npm registry. Bun runs inside the image.

From a checkout of `main`, run the following command.

```sh
./deploy.sh
```

The script prompts for two distinct keys with terminal echo disabled. You can also supply `OPENAI_API_KEY` and `SILICONFLOW_API_KEY` through the process environment on the first run. The script stores both keys in `.env.deploy` alongside a generated signing secret and a generated database password. It creates the file with owner-only access. Later deployments reuse the saved values. The development `.env` file and its `SILICONFLOW_API_KEY_FILE` setting are separate.

**Treat `.env.deploy` as a secret.** The file contains plaintext credentials. Keep it out of version control, logs, and support requests. Store a protected copy with your backups. The [build context](../.dockerignore) excludes local environment files. Compose mounts the signing secret only in the gateway, the SiliconFlow key only in Hindsight, and only the database password in the migration container.

The default models require OpenAI access to `gpt-5.4-mini` and `gpt-5.4`. Hindsight also uses OpenAI for memory processing and SiliconFlow for embeddings and reranking. Review [provider data flows](runtime.md#models-and-memory-providers) before submitting private content. **Live model and memory operations can incur charges.**

## Verify startup

```sh
./deploy.sh status
LUCA_TOKEN=$(./deploy.sh token)
curl -fsS http://127.0.0.1:3000/inbox \
  -H "Authorization: Bearer $LUCA_TOKEN"
```

A new installation returns `{"events":[],"messages":[]}`. This check reads the inbox without invoking a model. The token belongs to the local test user `local-demo` and expires after ten minutes. Treat it as a credential. In an application, issue user-specific tokens on a trusted server. See the [HTTP walkthrough](walkthrough.md) for a live request.

The migration container should show `Exited (0)`. The five long-running services should show `healthy`. The gateway probe reads the authenticated inbox. The worker probe checks for a BullMQ consumer. Hindsight reports the health of its local API. These checks do not validate provider credentials or model access.

## Configuration

| Setting | Where to set it | Effect |
| --- | --- | --- |
| `LUCA_DEPLOY_PORT` | Shell environment | Override the host port, which defaults to `3000`. The gateway still binds only to host loopback. |
| `LUCA_DEPLOY_PROJECT` | Shell environment | Override the Compose project name, which defaults to `luca-deploy`. This selects the network and named volumes. |
| `LUCA_DEPLOY_OPENAI_KEY` and `LUCA_DEPLOY_SILICONFLOW_KEY` | `.env.deploy` | Rotate provider keys. Replace the unquoted values and rerun `./deploy.sh`. |
| `LLM_PRIMARY_MODEL` and `LLM_FALLBACK_MODEL` | `.env.deploy` | Select other `openai:` models for chat. The bundled stack mounts an OpenAI key for inference. |
| `HINDSIGHT_LLM_MODEL` | `.env.deploy` | Choose an OpenAI model ID for memory processing without the provider prefix. |
| `PROACTIVE_CONFIG` and `DREAMING_CONFIG` | `.env.deploy` | Enable optional [follow-ups](follow-ups.md) or [memory maintenance](memory.md#dreaming) with a single-quoted JSON value. |

For example, to publish on another loopback port, export the setting before deployment.

```sh
export LUCA_DEPLOY_PORT=3100
./deploy.sh
```

Keep the same project name and port for subsequent commands. Use a separate checkout, credentials, name, and port for another deployment. Reusing a project name can attach an existing database. The default deployment has separate volumes from the development stack and does not import its data.

## Upgrade and stop

1. Back up PostgreSQL, Redis, the Hindsight volume, and `.env.deploy` together. Check the [changelog](../CHANGELOG.md) and [migration notes](runtime.md#upgrading-an-existing-deployment) before changing versions.
2. Check out the desired revision. Run `./deploy.sh` again. The script builds the new image before stopping the existing gateway and worker, recreates the services, and applies pending migrations. Plan for a service interruption.
3. Run `./deploy.sh status` and repeat the inbox check. If a migration changed the schema, review database compatibility before reverting the application.

Use `./deploy.sh down` to remove the containers and network. Named volumes and `.env.deploy` remain in place. Run `./deploy.sh` to restart. Avoid `down -v` on a deployment whose data you need.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Build or startup fails | Run `./deploy.sh status` and `./deploy.sh logs`. Inspect logs locally and redact sensitive fields before sharing excerpts. |
| Hindsight is starting | First launch initializes its own PostgreSQL storage. The script waits up to five minutes for the stack to become ready. Check Docker resources and the Hindsight logs. |
| PostgreSQL rejects the password | Restore the saved `.env.deploy` for these volumes. Changing `LUCA_DEPLOY_DB_PASSWORD` alone cannot rotate a password in an initialized database. |
| A token returns HTTP 401 | Issue a fresh token with `./deploy.sh token`. Changing `LUCA_DEPLOY_AUTH_SECRET` invalidates existing tokens. |
| Port allocation fails | Choose another `LUCA_DEPLOY_PORT` or stop the service occupying the port. |

The [Compose file](../compose.deploy.yml) keeps storage services private to the deployment network. For remote clients, place a TLS endpoint with appropriate access controls in front of the gateway and review the [security policy](../SECURITY.md).
