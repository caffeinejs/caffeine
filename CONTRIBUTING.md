# Contributing

- Agent behavior: [`AGENTS.md`](AGENTS.md)
- Coding conventions, in [`docs/contributing/`](docs/contributing/):
  - [`checks.md`](docs/contributing/checks.md): which checks to run, and the build projects
  - [`naming.md`](docs/contributing/naming.md): project terms and acronym casing
  - [`coding.md`](docs/contributing/coding.md): imports and modules, durations and sizes, decorators, features and plugins
  - [`errors.md`](docs/contributing/errors.md): error messages
  - [`testing.md`](docs/contributing/testing.md): tests and time in tests
  - [`documentation.md`](docs/contributing/documentation.md): TSDoc, READMEs and doc pages
  - [`security.md`](docs/contributing/security.md): pins, workflows and secrets

## Prerequisites

- Node.js 24.22 or later on 24, or 26.10 or later (CI runs 24 and 26)
- npm >= 10
- [Bun](https://bun.sh), at the version root `package.json` names in `engines.bun`: it builds and tests the CLI
  (`cli/`), and `make check` runs those tests

## Setup

```sh
git clone https://github.com/caffeinejs/caffeine.git
cd caffeine
npm install
```

## Running checks

```sh
make test           # run tests
make lint           # oxlint + oxfmt, with fixes
make lint-markdown  # markdownlint (docs-only changes)
make build          # compile
make check          # full quality gate
```

Docs-only changes (`*.md` and nothing else) need `make lint-markdown`, not `make check`. The per-scope check chain is in
[`docs/contributing/checks.md`](docs/contributing/checks.md); `make check` is the full gate CI runs. `make build` is a forced
rebuild (`npm run build:force`), while `npm run build` is incremental.

End-to-end tests are not part of `make check`. `make test-e2e` needs Docker: it starts the services under
`test/services/`, runs `test/e2e/`, and stops them. A spec whose service is down skips. CI runs the `E2E` job
with `CAFFEINE_E2E_STRICT=1`, which fails such a spec instead.

Clones of this repository share these containers unless each has a name. To run the services in two clones at once, copy
[`.env.example`](.env.example) to `.env` in one of them, and set `CAFFEINE_E2E_PROJECT` to a name of its own and
`CAFFEINE_E2E_PORT_PREFIX` to a digit: with 1, Redis is on 16379. The file lists every port, to move one alone. Start and
stop the services with their `make` targets, which read `.env`.

The examples that run in Docker (`03-petstore`, `04-spa-dashboard` and `06-ad-exchange`) work the same way, with
`CAFFEINE_EXAMPLES_PROJECT` and `CAFFEINE_EXAMPLES_PORT_PREFIX`. Their `make example:*` targets read `.env`. A
`docker compose` command run by hand, to start or to stop one, reads it only with `--env-file .env`: without it, the
command acts on the containers of the clones that have no name.

Tests that take more than half a minute each are skipped unless `CAFFEINE_E2E_LONG=1` is set, as in
`CAFFEINE_E2E_LONG=1 make test-e2e`. The `E2E` workflow runs them on Mondays and Thursdays, and a run you start by
hand includes them unless you untick `long`.

## Commit conventions

Commits must follow [Conventional Commits](https://www.conventionalcommits.org/).

```text
<type>(<optional scope>): <description>
```

Types: `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `chore`, `build`, `ci`, `bench`. A `!` before the colon
marks a breaking change: `feat(http)!: rename the body limit option`.

Examples:

```text
feat(scopes): add transient scope support
fix(container): resolve circular dependency detection bug
docs: update getting started guide
```

Keep the description short (under 72 characters), imperative mood, no trailing period.

## Pull requests

- Keep PRs focused — one concern per PR
- Title the PR as a commit (the PR title check enforces it): it becomes the squashed commit, and its line in the
  release notes. A `!` lists it under "Breaking changes"
- Add or update tests for any changed behaviour
- All checks must pass before requesting review (`make check`, or `make lint-markdown` when every changed file is `*.md`)
- Pin actions to a commit SHA and images to a digest (`make pincheck`); see [`docs/contributing/security.md`](docs/contributing/security.md)
- Link to a related issue when one exists
