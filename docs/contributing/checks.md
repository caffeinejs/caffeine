# Checks

Read this before you report a change done, and before you edit a `tsconfig*.json` or a `package.json`.

Run the checks when the change is complete, and again after every fix that follows, not after each file you touch. Run them in this order and fix failures before considering the task complete. First match wins.

- **Docs-only** — every file edited in the task is `*.md`, and nothing else:
  1. `npm run lint:markdown` (or `make lint-markdown`)
- **Single workspace package** — code in one directory from root `package.json` `workspaces` (e.g. only `http/**`):
  1. `npm run build -w <pkg>`
  2. `npx tsc --build <pkg>/tsconfig.json` — the package's check project, and the only step here that type-checks `*.test.ts`
  3. `npm test -w <pkg>`
  4. `make lint:<pkg-path>` — zero errors (warnings are pre-existing and acceptable). Not `npm run lint:fix -- <pkg-path>`: npm appends the path only to `oxfmt`, so oxlint would run on the whole repo.
- **Anything wider** — two or more workspace packages, or any non-md file outside every package directory (root `tsconfig*.json`, `.oxlintrc.json`, `.oxfmtrc.json`, root `package.json`, `vitest.config.ts`, `.github/**`):
  1. `make check`, and nothing else. It builds, fixes lint and formatting in place, type-checks and runs the tests, so running any of those first only runs it twice. It does not run the license check or the end-to-end tests.

One non-md file means the task is not docs-only: TSDoc inside `.ts`, YAML, JSON, and a README next to a TypeScript change all count as code. When in doubt on code scope, run `make check`.

- Run `make check`, `make test` and `make test:<pkg>` with `QUIET=1` (`make check QUIET=1`): the test runners then print only failing tests and their logs. The failure report is the same; a run without it prints every passing file into your context.
- `npm run build` does not produce the CLI binary. After a clone or a clean, run `npm run build:cli` (or `make build:cli`) before any example test or `caffeine generate`: until then `caffeine` is missing, is not executable, or fails with `ErrBinaryNotFound`.
- A new production dependency or required peer must carry a license in the allowlist in `tools/check-licenses.mjs`; the `license-check` workflow fails the pull request otherwise.
- A change to `http-node/**` or `http-bun/**` also runs the `@caffeinejs/http` steps, whose suites exercise the adapters; a package whose tests import a workspace package its build project does not reference builds that package first (`npm run build -w <dep>`).
- A code change at or below a directory that holds a `*.browser.test.ts` file, directly or in its `_tests/` (`git ls-files '*.browser.test.ts'`), or under `http-node/**`, which serves the `http` suites, also runs `make test-browser` once the steps above pass, `make check` included: none of them runs the `*.browser.test.ts` suites. It runs them in Chromium and WebKit; Firefox runs only in the manually dispatched `.github/workflows/fetchy-browser.yml`. Install the engines once, and again after a Playwright upgrade: `npx playwright install chromium webkit`.

## Build and check projects

- Every package has two `tsc` projects. `X/tsconfig.build.json` emits `dist/` from the package sources and references the sibling build projects it depends on. `X/tsconfig.json` type-checks the package including its tests, emits nothing, and references only `./tsconfig.build.json`. Root `tsconfig.json` holds the shared `compilerOptions` and nothing else.
- Every `X/tsconfig.build.json` carries the same `exclude`, and a new package copies it verbatim. Package-specific entries go after those, never instead of them:

```json
[
  "dist",
  "node_modules",
  "**/_tests/**",
  "**/_testdata/**",
  "**/*.test.ts",
  "**/*.test-d.ts",
  "**/*.spec.ts",
  "**/*.testkit.ts",
  "**/*.e2e.ts",
  "vitest.config.ts"
]
```

- A test helper under `_tests/` is not `*.test.ts`; without `**/_tests/**` it is compiled into the published `dist/`. The check project still sees it, because `X/tsconfig.json` keeps `include: ["**/*.ts"]`.
- The same patterns are excluded from coverage in root [`vitest.config.ts`](../../vitest.config.ts), [`codecov.yml`](../../codecov.yml) and the `bunfig.toml` of each package that collects coverage with `bun test`, and from analysis in [`sonar-project.properties`](../../sonar-project.properties). Change them together.
- A generated `*.gen.ts` file is compiled like any source, so no `tsconfig.build.json` excludes it, but coverage and analysis leave it out: its source is measured where it lives.
- `npm run build` is `tsc --build tsconfig.build.json`; `npm run test:typecheck` is `tsc --build tsconfig.check.json`. Both are incremental. Never edit `dist/` by hand.
- A green `npm run build` says nothing about tests: only a check project reads a test file. Vitest type-checks only where a config turns it on (`brewer/` and `testing/`, through their own `tsconfig.vitest.json`); `npm test` elsewhere runs tests it never type-checked.
- `cli/` is outside `tsconfig.check.json` and owns a `test:typecheck` script. `examples/**` are type-checked by nothing.
- A change under `benchmarks/` also runs the checks [`benchmarks/AGENTS.md`](../../benchmarks/AGENTS.md) names. A performance change anywhere follows its rule on full benchmark runs.
- Tests resolve `@caffeinejs/*` through package `exports` to `dist/*.d.ts`. There is no `source` condition and no `paths` map, so a type-check needs the dependency `dist/` to exist: build first.
- The root `.npmrc` sets `ignore-scripts=true`. Never rely on npm `pre*` / `post*` / `postinstall` hooks; they will not fire. Explicit `npm run <name>` still runs.
