FROM oven/bun:1.4.4 AS build
WORKDIR /app

COPY package.json bun.lock tsconfig.json vite.config.ts ./
COPY apps/ apps/
COPY packages/ packages/
RUN bun install --frozen-lockfile --network-concurrency=8
RUN bun --bun run build

FROM oven/bun:1.4.4 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/ apps/
COPY packages/ packages/
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4-slim
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir .tetrio-selfhost && chown bun:bun .tetrio-selfhost

ENV TETRIO_SELFHOST_HOST=0.0.0.0
EXPOSE 3000
USER bun
ENTRYPOINT ["bun", "dist/index.mjs"]
