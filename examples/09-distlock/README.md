# Distributed lock

A small shop that runs as two replicas, `a` and `b`. Both answer the same requests and share one Redis and one stock
table, so they need locks to stay out of each other's way. `index.ts` starts them, sends requests to both and prints
each answer. It asks three questions:

1. **Both replicas are told to run the hourly report. Who runs it?**
   One does, and the other skips. `once` in [`reports.ts`](reports.ts) takes a key for a window of time, two seconds
   here. A replica that finds the key taken skips the job, even when the report is already finished.
2. **Six customers buy the last six mugs at the same time, through both replicas. Is a sale lost?**
   No: the stock goes from 6 to 0, one sale at a time. `withLock` in [`stock.ts`](stock.ts) holds the key while a sale
   reads the quantity and writes the new one. Without it, all six sales would read 6 and write 5.
3. **Replica `a` freezes in the middle of a sale, and loses its lock. Can it overwrite the sale of `b`?**
   No: the table refuses its write. A lock lasts for a limited time, its lease, so that a replica that crashes does not
   keep it forever. `a` freezes for longer than that, `b` takes the lock and sells, and then `a` wakes up and writes what
   it had worked out before. Every lock has a `fencingToken`, a number that grows each time the key is taken. `a` writes
   with a lower one than `b` did, so the table can tell that its write is late.

## The files

| File                               | What it holds                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| [`index.ts`](index.ts)             | Starts the two replicas and asks the three questions. Start reading here      |
| [`reports.ts`](reports.ts)         | The hourly report, run once per window                                        |
| [`stock.ts`](stock.ts)             | A sale under a lock, and the same sale on a replica that freezes              |
| [`stock.table.ts`](stock.table.ts) | Stands in for a database table that refuses a write with an old fencing token |
| [`redis.ts`](redis.ts)             | The Redis client, and the lock backend that uses it                           |
| [`app.ts`](app.ts)                 | The application each replica runs, with the lock service installed            |

A class that needs a lock declares `DistLock` as a dependency, and the application injects it.

## Run it

From the repository root, with Docker running:

```sh
make example:distlock
```

It starts Redis in Docker, builds the packages and runs `index.ts`, which takes about six seconds. To use a Redis you
already run, set `REDIS_URL` (default `redis://localhost:6379`) and, once the packages are built (`npm run build`), run:

```sh
REDIS_URL=redis://localhost:6379 npm start -w @caffeinejs/example-distlock
```

Stop the Redis the make target started with:

```sh
make redis-down
```

## Typical output

```text
1. Both replicas are told to run the hourly report. Who runs it?
  a  skipped, already taken in this window
  b  ran the report
  -- told again at once
  b  skipped, already taken in this window
  a  skipped, already taken in this window
  -- told again in the next window
  b  skipped, already taken in this window
  a  ran the report

2. Six customers buy the last six mugs at the same time, through both replicas. Is a sale lost?
  a  sold one, 5 left
  a  sold one, 4 left
  a  sold one, 3 left
  b  sold one, 2 left
  b  sold one, 1 left
  b  sold one, 0 left

3. Replica a freezes in the middle of a sale, and loses its lock. Can it overwrite the sale of b?
  b  sold one, 5 left
  a  write refused, a newer holder wrote first
```

Which replica runs the report, and the order of the sales between the replicas, change from run to run. In the third
part the lock service of `a` also logs a warning, `lock lease lost`, when its lease runs out.
