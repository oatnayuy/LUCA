#!/bin/sh
set -eu

# Compose mounts only the secrets needed by this process.
password=$(cat /run/secrets/postgres_password)
export DATABASE_URL="postgres://luca:$password@postgres:5432/luca"
if [ -f /run/secrets/openai_key ]; then
  OPENAI_API_KEY=$(cat /run/secrets/openai_key)
  export OPENAI_API_KEY
fi
if [ -f /run/secrets/auth_secret ]; then
  AUTH_SECRET=$(cat /run/secrets/auth_secret)
  export AUTH_SECRET
fi

exec bun --no-env-file "$@"
