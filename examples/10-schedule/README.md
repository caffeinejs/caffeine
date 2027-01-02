# Scheduled jobs in two replicas

A small shop that runs as two replicas, `a` and `b`, with the same three scheduled jobs. The replicas share a lock on
Redis, so each run of a job happens in one of them. `index.ts` starts both and prints what each does with every run:

1. **`report` is due every 2 seconds. Who builds it?**
   One replica does, and the other skips the run. Nothing in the job says so: `lock(DistLock)` in [`app.ts`](app.ts)
   locks every job.
2. **`cache.warm` is due every 4 seconds. Why do both run it?**
   Each replica has a cache of its own, so the job opts out with `lock: false` in [`jobs.ts`](jobs.ts).
3. **`import` is due every 3 seconds and takes 4. Do two ever run at once?**
   No. The replica that runs it keeps the lock until it ends, and the other skips its runs until then.

## The files

| File                   | What it holds                                                     |
| ---------------------- | ----------------------------------------------------------------- |
| [`index.ts`](index.ts) | Starts the two replicas and prints each run. Start reading here   |
| [`jobs.ts`](jobs.ts)   | The three jobs                                                    |
| [`app.ts`](app.ts)     | The application each replica runs, with its schedule and its lock |
| [`redis.ts`](redis.ts) | The Redis client, and the lock backend that uses it               |

## Run it

From the repository root, with Docker running:

```sh
make example:schedule
```

It starts Redis in Docker, builds the packages and runs `index.ts`, which takes about 12 seconds. To use a Redis you
already run, set `REDIS_URL` (default `redis://localhost:6379`) and, once the packages are built (`npm run build`), run:

```sh
REDIS_URL=redis://localhost:6379 npm start -w @caffeinejs/example-schedule
```

Stop the Redis the make target started with:

```sh
make redis-down
```

## Typical output

```text
Two replicas run the same three jobs for 12 seconds, from 19:02:59
  19:03:00  a  cache.warm  executed
  19:03:00  b  cache.warm  executed
  19:03:00  b  report      executed
  19:03:00  a  report      skipped
  19:03:00  b  import      skipped
  19:03:02  a  report      skipped
  19:03:02  b  report      executed
  19:03:03  b  import      skipped
  19:03:04  a  cache.warm  executed
  19:03:04  b  cache.warm  executed
  19:03:04  a  report      skipped
  19:03:04  b  report      executed
  19:03:04  a  import      executed
```

A run is printed as it ends, so the `import` that `a` started at 19:03:00 shows up at 19:03:04. Its own run at 19:03:03
is not printed: a replica does not try to run a job it is still running. Which replica gets a run changes each time.
