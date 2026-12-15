# Consume the library as a real Deno (npm-compat) user would.
# Requires dist/ in the build context: CI downloads the ci job artifact; local runs need npm run build first.
FROM denoland/deno:2.9.9@sha256:e67caa938875cd44bfa65eb1eca61b5a3f8468da63180d0bdbec293523af3458
WORKDIR /app
RUN mkdir -p vendor
COPY package.json vendor/
COPY _tests/deno/deno.json _tests/deno/package.json _tests/deno/compat_test.ts ./
RUN deno install
COPY dist vendor/dist
# --no-check: this is a runtime compatibility smoke test. Type-checking the
# shipped .d.ts pulls in npm:@types/node, which is irrelevant to runtime behavior.
CMD ["deno", "test", "-A", "--no-check", "--ignore=./vendor"]
