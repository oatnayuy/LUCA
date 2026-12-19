FROM oven/bun:1.4.5 AS base
WORKDIR /app

FROM base AS dependencies
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts --network-concurrency 6

FROM base
ENV NODE_ENV=production
COPY --from=dependencies /app/node_modules ./node_modules
COPY --chown=bun:bun package.json ./
COPY --chown=bun:bun src/ ./src/
COPY --chown=bun:bun drizzle/ ./drizzle/
COPY --chown=bun:bun scripts/container-health.ts ./scripts/
COPY --chmod=755 infra/entrypoint.sh ./infra/entrypoint.sh
USER bun
ENTRYPOINT ["/app/infra/entrypoint.sh"]
CMD ["src/index.ts"]
