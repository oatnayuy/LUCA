#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

fail() { printf '%s\n' "$*" >&2; exit 1; }
action=${1:-up}
case "$action" in
  up|down|status|logs|token) ;;
  *) fail "Usage: ./deploy.sh [up|down|status|logs|token]" ;;
esac
[[ $# -le 1 ]] || fail "Unexpected argument. Run ./deploy.sh without arguments to deploy."
docker compose version >/dev/null || fail "Install Docker with Compose v2.24.4 or newer."

project=${LUCA_DEPLOY_PROJECT:-luca-deploy}
port=${LUCA_DEPLOY_PORT:-3000}
[[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 ]] || fail "Invalid LUCA_DEPLOY_PORT."
export LUCA_DEPLOY_PORT="$port"
compose() {
  docker compose --project-name "$project" --env-file .env.deploy -f compose.deploy.yml "$@"
}

# Keep generated values out of the development .env and Docker build context.
check_keys() {
  [[ "$1" =~ ^[a-zA-Z0-9._-]+$ && "$2" =~ ^[a-zA-Z0-9._-]+$ && "$1" != "$2" ]] ||
    fail "Supply two distinct provider keys using letters, digits, dots, underscores or hyphens."
}

initialize() {
  local openai=${OPENAI_API_KEY:-} siliconflow=${SILICONFLOW_API_KEY:-} auth password
  if [[ -t 0 ]]; then
    if [[ -z "$openai" ]]; then
      read -rs -p "OpenAI API key: " openai
      printf '\n' >&2
    fi
    if [[ -z "$siliconflow" ]]; then
      read -rs -p "SiliconFlow API key: " siliconflow
      printf '\n' >&2
    fi
  fi
  [[ -n "$openai" && -n "$siliconflow" ]] ||
    fail "First run requires OPENAI_API_KEY and SILICONFLOW_API_KEY or an interactive terminal."
  check_keys "$openai" "$siliconflow"
  auth=$(openssl rand -hex 32)
  password=$(openssl rand -hex 32)
  (
    umask 077
    set -C
    printf 'LUCA_DEPLOY_OPENAI_KEY=%s\nLUCA_DEPLOY_SILICONFLOW_KEY=%s\nLUCA_DEPLOY_AUTH_SECRET=%s\nLUCA_DEPLOY_DB_PASSWORD=%s\n' \
      "$openai" "$siliconflow" "$auth" "$password" > .env.deploy
  )
  printf '%s\n' 'Created .env.deploy. Keep this private file with your volume backups.'
}

if [[ ! -f .env.deploy ]]; then
  [[ "$action" == up ]] || fail "Missing .env.deploy. Run ./deploy.sh first."
  initialize
fi

# Never source a configuration file as shell code. Read the four known values
# literally so shell variables cannot silently replace a saved credential.
secret() {
  local name value
  while IFS='=' read -r name value || [[ -n "$name" ]]; do
    if [[ "$name" == "$1" ]]; then printf '%s' "$value"; return; fi
  done < .env.deploy
  fail "Missing $1 in .env.deploy."
}
LUCA_DEPLOY_OPENAI_KEY=$(secret LUCA_DEPLOY_OPENAI_KEY)
LUCA_DEPLOY_SILICONFLOW_KEY=$(secret LUCA_DEPLOY_SILICONFLOW_KEY)
LUCA_DEPLOY_AUTH_SECRET=$(secret LUCA_DEPLOY_AUTH_SECRET)
LUCA_DEPLOY_DB_PASSWORD=$(secret LUCA_DEPLOY_DB_PASSWORD)
export LUCA_DEPLOY_OPENAI_KEY LUCA_DEPLOY_SILICONFLOW_KEY LUCA_DEPLOY_AUTH_SECRET LUCA_DEPLOY_DB_PASSWORD

case "$action" in
  up)
    check_keys "$LUCA_DEPLOY_OPENAI_KEY" "$LUCA_DEPLOY_SILICONFLOW_KEY"
    [[ "$LUCA_DEPLOY_AUTH_SECRET" =~ ^[a-f0-9]{64}$ && "$LUCA_DEPLOY_DB_PASSWORD" =~ ^[a-f0-9]{64}$ ]] ||
      fail "Restore the generated signing secret and database password in .env.deploy."
    compose config --quiet
    compose build migrate
    # Let the old processes finish work while their queue and database are still available.
    compose stop gateway worker
    # Recreate services so changes to mounted Compose secrets take effect.
    compose up --no-build --force-recreate --detach --wait --wait-timeout 300 ||
      fail "Deployment failed. Inspect ./deploy.sh status and ./deploy.sh logs."
    printf 'LUCA is ready at http://127.0.0.1:%s\n' "$port"
    ;;
  status) compose ps --all ;;
  logs) compose logs --tail 100 ;;
  down) compose down ;;
  token)
    compose exec -T gateway /app/infra/entrypoint.sh -e '
      import { sign } from "hono/jwt"
      const claims = { sub: "local-demo", aud: "luca", exp: Math.floor(Date.now() / 1000) + 600 }
      console.log(await sign(claims, process.env.AUTH_SECRET, "HS256"))
    '
    ;;
esac
