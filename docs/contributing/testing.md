# Tests

Read this before you write a test, a test helper or a fixture.

- **Test behavior, not implementation.** A test calls what the module exports, the way its caller does, and asserts what that caller observes: a return value, a thrown `Err*` and its `code`, a response, a bound value, an event. It never reads a private field or symbol, spies on a function the caller cannot reach, or pins the order of internal calls. A refactor that keeps behavior keeps every test green.
- **Every assertion can fail.** Assert the exact value: `toBe(null)`, not `toBeDefined()` on something that can be `null`; the exact count, not `> 0`. A test that still passes with the behavior it names broken is wrong. Name a test after the behavior and why it matters, not after the function it calls.
- **A test of one module sits beside it, named after it**, even when it boots a container, an application or a server to observe that module, so everything that pins one module's behavior is found beside it, under its name: `cache.ts`, `cache.test.ts`. A variant keeps the stem: `cache.prop.test.ts`, `cache.test-d.ts`.
- **A wider test goes in `_tests/`.** A test of one module that also runs other modules of its package goes in that module's `_tests/`, such as `templating/http/_tests/`, which renders `View()` through the engines and the file loader. A test that belongs to no single module goes in `_tests/` of the nearest directory that holds everything it exercises. Its helpers sit beside it in `_tests/` and its fixtures in `_testdata/`. A test across packages, or of the repository itself, goes in the root `test/`. The directory is `_tests/`, the name every exclude in [Build and check projects](checks.md#build-and-check-projects) carries: a helper outside it, unless it is a `*.testkit.ts`, ships in `dist/`.
- **A `@caffeinejs/http` suite takes its server adapter from `http/platform/node.testkit.ts`**, never from `@caffeinejs/http-node`: a per-adapter Vitest config swaps that entry by alias and lists in `include` the suites that pass under its adapter.
- **Fix a bug test-first.** Before changing code for a bug, or for an issue a review or a tool reports, write the test that reproduces it and run it. It must fail, and for the reason reported, not a typo or a missing import. A test you cannot make fail means the issue is not what you thought: stop, say so, and change nothing. Then fix it, see the same test pass, and keep the test in the change.
- An existing test keeps its place. Move one only when asked.

## Time in tests

A test that sleeps for something to happen fails once the machine is busy: a full run executes many files at once, and a timer can fire hundreds of milliseconds late. Wait on what the test asserts, never on a stretch of time standing in for it.

- That something happened (a request reached its handler, a hook ran) is a latch: the code resolves `started` and awaits `held`, which the test releases at the end (`http/core/listener/_tests/lifecycle.test.ts`).
- That time passed is a driven clock: `vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })`, with `'Date'` added when the code compares `Date.now()` with a deadline, then `await vi.advanceTimersByTimeAsync(ms)`. A test that also runs a server, a socket or a third-party SDK fakes that list and nothing else.
- Fake after `bootstrap()` or `run()`, and fake `setTimeout` only after the file's first global `fetch`: undici builds its own clock on first use, and one built fake never ticks again in that file.
- `vi.useRealTimers()` drops every pending fake timer for good: advance past each one a close waits on before restoring. `afterEach` restores before it closes anything, and runs `await vi.runOnlyPendingTimersAsync()` first when its close could join one a failed test left waiting.
- Where a timer must stay real, such as an SDK's export callback, freeze the clock instead: `toFake: ['Date']` alone, with the test's own deadlines on `performance.now()`. A frozen clock proves nothing about time passing: a claim that something lapses, or is kept from lapsing, drives the clock.
- Never `vi.waitFor` or `expect.poll` with anything faked: every attempt moves the fake clock.
- A wait no clock stands in for, such as a worker thread starting, gets a budget in seconds (`describe(name, { timeout: 30_000 }, ...)`) and fails as soon as the other side exits.
