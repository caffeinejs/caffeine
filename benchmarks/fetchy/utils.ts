import { bench } from 'mitata'

/**
 * Sends `rounds` batches of `concurrency` calls without measuring them.
 */
export async function warmUp(concurrency: number, rounds: number, fn: () => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.all(Array.from({ length: concurrency }, fn))
  }
}

/**
 * Benchmarks rounds of `concurrency` concurrent calls, one round per sample.
 *
 * The bench times its own rounds, as mitata's `manual` mode asks, because mitata never batches a manual bench. Left to
 * itself, mitata averages 4096 rounds into each sample whenever one unmeasured call happens to finish within 65µs: on
 * Bun that decides row by row, so rows would differ in spread for no reason of their own and take 40 times as long.
 */
export function concurrentBench(name: string, concurrency: number, fn: () => Promise<unknown>): void {
  bench(name, function* () {
    yield {
      // Returns the round's duration in nanoseconds, mitata's unit.
      async manual() {
        const start = performance.now()
        await Promise.all(Array.from({ length: concurrency }, fn))
        return (performance.now() - start) * 1e6
      },
    }
  })
}
