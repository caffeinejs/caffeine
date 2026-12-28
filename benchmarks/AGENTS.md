# Benchmarks

Rules for changing `benchmarks/`. The root `AGENTS.md` applies too.

## Checks

After a change under `benchmarks/`, run these besides the checks `docs/contributing/checks.md` names, and report
each command with its result:

1. `npm run build -w @caffeinejs/benchmarks`
2. `npm run test:typecheck -w @caffeinejs/benchmarks`. `benchmarks/` is outside `tsconfig.check.json`: its own
   script type-checks it.
3. `npm run test:fixtures -w @caffeinejs/benchmarks`, and `npm run test:request:bun -w @caffeinejs/benchmarks` when
   the change touches a fixture the Bun benchmark runs. They check that every fixture answers correctly.
   When the change touches `request/`, run `npm run bench:request:native:compile -w @caffeinejs/benchmarks` first:
   the tests of the Go and Rust servers are skipped when those are not built.
4. Each load benchmark the change touches, once in smoke mode:

   ```sh
   BENCH_SMOKE=1 make bench:request
   ```

   A load benchmark is one whose `bench.ts` calls `runLoadBenchmark`. A change to a file they share, such as
   `load-harness.ts`, touches every one of them.

Never run two benchmarks at once: their servers listen on the same ports.

## Rules

- A fixture added to a load benchmark does the same work as its neighbours: the same validation, response schema
  and hooks.
- The NestJS fixtures compile with `experimentalDecorators` and `emitDecoratorMetadata` for comparison only. Never
  copy those flags out of `benchmarks/`.
- A smoke run only shows that every server starts and answers. Never report its numbers as results.
- Run a full benchmark only when asked. For a performance change, name the benchmark that measures it and offer to
  run it before and after.
