# Build context is the REPO ROOT (see docker-compose.yml) because the example depends on the
# unpublished @caffeinejs/* workspace packages, which must be built from source.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS base

# openssl + ca-certificates are required by Prisma's query engine on Debian slim.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install and build the whole monorepo (di, std, application, http, cli, ...).
COPY . .
RUN npm ci
RUN npm run build
# The manifest `staticFiles(...)` serves public/ from. The entrypoint runs `tsx src/main.ts` directly, never `start`.
RUN npm run build:static -w @caffeinejs/example-petstore

# The caffeine CLI's `generate` command is Bun-only — it uses Bun.Glob, Bun.file and Bun.write, and its published
# bin runs a `bun build --compile` native binary that the root `tsc --build` never produces. So codegen runs in a Bun
# stage and only its one output file crosses back; Bun stays out of the runtime image.
#
# The whole /app is carried over rather than re-copied from context because .caffeinerc.ts imports
# '@caffeinejs/cli', which resolves through the workspace symlinks that `npm ci` created above.
FROM oven/bun:1@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS codegen
WORKDIR /app
COPY --from=base /app /app
WORKDIR /app/examples/03-petstore
RUN bun /app/cli/dist/bin.js generate modules

FROM base AS runtime

# Generated module graph (*.gen.mod.ts) crosses the stage boundary.
COPY --from=codegen /app/examples/03-petstore/src ./examples/03-petstore/src

# Prisma's client generator is plain Node, so it stays here.
WORKDIR /app/examples/03-petstore
RUN npx prisma generate

EXPOSE 3000
CMD ["sh", "./docker-entrypoint.sh"]
