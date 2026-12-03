# Contributor agent instructions

Rules for changing **this** monorepo. User-app and framework-usage agent files live in [`ai/`](ai/). Do not copy this file into application repos.

Before any edit, read the files the [Rule map](#rule-map) names for it: they and this file are "these files" below. Contributions are subject to [`AI_POLICY.md`](AI_POLICY.md).

Every rule holds unless explicitly overridden. Where a rule gives its reason, apply it to every case the reason covers, not only to the words.

## Size the change

Decide the size before the first edit, from the request and the code. The size sets how much process the change pays for.

A change is **small** when every line below holds, and **standard** otherwise:

- It edits one module (its files and their tests), or only `*.md` files.
- It adds or changes no public API: no export, option, default, signature, callback or type users write. A fix inside one that keeps its contract does not count.
- It creates, moves or renames no source file, except a test beside the module it tests.
- It touches no authentication, cookies, CSRF, crypto or request parsing.

| Step   | Small                                                                                                                                     | Standard                                                                                                                                                                                           |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan   | A few lines in chat: the files, the test, the rule lines that decide it                                                                   | Write a plan before the first edit: the request and what it leaves open, the files and their tests, the existing code reused, the rule lines that decide it, ordered steps, and how to verify them |
| Checks | [`docs/contributing/checks.md`](docs/contributing/checks.md), for the scope of the change                                                 | The same                                                                                                                                                                                           |
| Review | Read your own diff against the Rule map sections and the Working rules, and for anything left behind (debug output, a TODO, a stray file) | A reviewer with a fresh context, who did not write the change, reviews the whole diff: another person, tool or agent                                                                               |
| Report | What changed, what you ran and its result                                                                                                 | The same, and what each reviewer found in each round                                                                                                                                               |

- A small change that stops fitting a line above is standard from there: stop and plan before the next edit.
- When unsure, it is standard.
- A change to an agent doc gets that review whatever its size: a wrong line there misleads every later session.

## Working rules

- **Look, then ask.** Ask only what neither the code nor these files answer: what the request leaves open, or why code you must change is built the way it is, when the change depends on the answer. Ask before the first edit when you can see the question then, otherwise as soon as it shows. Never guess a requirement. An option you offer states a choice, never a requirement the user did not give; recommend one. State any other assumption you went ahead on.
- **Minimum change.** Build what was asked and nothing beside it: no extra option, no abstraction for a single use, no refactor, reformat or comment fix in code the task does not need. Match the style around your change, and clean up only what your own change left behind. When a simpler approach than the one asked for exists, say so before you build.
- **Reuse first.** Before adding code, read the exports, callers and shared utilities around it. Before adding a type, a helper or a context object, use the one that exists, because two names for one concept split every caller. A new one states why none fits.
- **Facts from the code.** Take an API shape, a constraint or a design decision from the code and these files, never from the docs the project delivers (`docs/` other than `docs/contributing/`, `<package>/docs/**`, a `README.md`, `ai/`): they may describe the code as it once was.
- **Legacy is not precedent.** Follow these files even where you disagree, and say so when you do. Code that contradicts them is legacy, even when it sits next to yours: do not copy it, because copying is how it spreads.
- **Conflicts.** Where two patterns contradict, follow these files; where they are silent, the more recent and better-tested one. Say which you followed and flag the other; never blend them. When a rule blocks what the task needs, stop and name the rule; do not work around it.
- **Two attempts.** After two failed attempts at the same failure, stop, say what you tried and ask. Never retry silently.
- **Report what is true.** "Done" means the checks ran and you saw them pass. Name every check, test or step you skipped and why: "tests pass" is wrong if any were skipped. A sub-agent's report is a claim until you have read its diff or the command output it returns.

## Delegate

- **A command before reasoning**, when code can answer or produce it: count, search, check, convert, generate. A command's output is exact and can be rerun, and reasoning that imitates it is neither.
- A sub-agent knows only its brief. Give it the goal, the exact files, the plan steps that are its own, the checks to run and what to return. One that edits files also gets the rule sections to read first: this file and the ones the Rule map names for its files. Tell it to take its facts from the code, not from the docs the project delivers.
- A sub-agent takes no design decision. Its brief says to stop and report where a step leaves one open; you decide, then send it back. One that fails twice at a step hands the step back to you.
- You stay the author. Read the diff a sub-agent returns before you build on it, and size, check and review the whole change as your own.

## Rule map

Before the first file of a kind below that you create or edit in a task, re-read its section, even if it is already in your context: a rule read at the start of a task fades by the time it applies.

| Before you create or edit…                                                        | Read                                                                                                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| a test, a test helper or a fixture                                                | [`docs/contributing/testing.md`](docs/contributing/testing.md)                                                   |
| a name with an acronym, or a project term                                         | [`docs/contributing/naming.md`](docs/contributing/naming.md)                                                     |
| a new file or directory, an `index.ts`, a rename, an import or export in any file | [`docs/contributing/coding.md`](docs/contributing/coding.md#imports-and-modules) § Imports and modules           |
| a decorator, or code that applies one                                             | [`docs/contributing/coding.md`](docs/contributing/coding.md#decorators) § Decorators                             |
| state outside a function or an instance, such as a module-level variable          | [`docs/contributing/coding.md`](docs/contributing/coding.md#global-state) § Global State                         |
| a feature, a plugin, a builder, an application method, a schema                   | [`docs/contributing/coding.md`](docs/contributing/coding.md#features-and-plugins) § Features and plugins         |
| a span of time or a size in an API                                                | [`docs/contributing/coding.md`](docs/contributing/coding.md#durations-and-byte-sizes) § Durations and byte sizes |
| code that calls a third-party library                                             | [`docs/contributing/coding.md`](docs/contributing/coding.md#third-party-libraries) § Third-party libraries       |
| an `Err*` class or an error message                                               | [`docs/contributing/errors.md`](docs/contributing/errors.md)                                                     |
| TSDoc, a README or a doc page                                                     | [`docs/contributing/documentation.md`](docs/contributing/documentation.md)                                       |
| a `tsconfig*.json` or a `package.json`                                            | [`docs/contributing/checks.md`](docs/contributing/checks.md#build-and-check-projects) § Build and check projects |
| `.github/**`, a Dockerfile or a compose file                                      | [`docs/contributing/security.md`](docs/contributing/security.md)                                                 |
| an agent doc                                                                      | this file, [§ Agent docs](#agent-docs)                                                                           |

Before you report a change done, run the checks [`docs/contributing/checks.md`](docs/contributing/checks.md) names.

## Agent docs

- `AGENTS.md` and `docs/contributing/` change only when the maintainer explicitly asks for that change. A request to fix or build code is not one. When your work makes a rule wrong or shows one missing, stop and propose the exact wording; do not write it.
- They hold rules: what an agent would get wrong without being told. Not design descriptions, history, or what a lint, a type or a test already enforces.
- Agent rules live only in these files. Never add an `AGENTS.md` or a `CLAUDE.md` below the repository root: a package's rules go stale unseen. `ai/templates/` ships to applications and is exempt.
- A rule names a pattern, never a list of files or symbols that grows with the code.

## Git

- Never commit or push unless asked.
- Branch: `<type>/<topic>`, a Conventional Commits type and a kebab-case topic (`fix/cookie-max-age`). Never an AI tool or model name (`claude`, `codex`, `copilot`, `cursor`, `gemini`, …).
- Conventional Commits: `<type>(<optional scope>): <description>`. Types: `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `chore`, `build`, `ci`, `bench`. Description under 72 characters, imperative mood, no trailing period. A `!` before the colon marks a breaking change (`feat(http)!: …`): a pull request's title becomes the commit and its line in the release notes.
- No AI attribution in commits, pull requests, comments or reviews: no `Co-Authored-By` naming an assistant, no session link, no "Generated with" line. The contributor is the author of record.
- `make check` green before requesting review of a pull request; `make lint-markdown` when every changed file is `*.md`.
- Never use `git stash`. If uncommitted changes exist and you need to switch state, stop and ask.
- Never revert, discard, or `git checkout --` a file outside the current task's scope, including files a tool (`oxlint --fix`, `oxfmt`) modified as a side effect. That uncommitted state is other in-progress work: stop and report it.
- A branch your environment assigns that breaks the branch rule above (`claude/…`, `codex/…`) is replaced with a `<type>/<topic>` one: the maintainer's standing permission.

## Output

Chat in short, plain English. Lead with the answer. No filler.
Keep code names, paths, and error text exact. Do not simplify those.
