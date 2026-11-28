import { isDeepStrictEqual } from 'node:util'

import { formatDuration } from '@caffeinejs/std/duration'
import { bench } from 'mitata'

import type { BenchClient } from './clients/bench_client.js'
import { benchBody, callTimeout } from './config.js'

/**
 * Runs `call` with a signal that aborts after `callTimeout`, and clears the timer once the call settles.
 */
export async function callWithTimeout<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  // Not `AbortSignal.timeout()`: its timer cannot be cleared, so one per call would stay pending for the whole timeout,
  // about a million at once at this benchmark's rate, and their memory and GC would weigh on every row.
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(
        `Cannot complete the call: it did not finish within ${formatDuration(callTimeout)}`,
        'TimeoutError',
      ),
    )
  }, Math.ceil(callTimeout))

  try {
    return await call(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The benchmark call through `client`, with its signal: what `preflight` checks and the benchmark measures.
 */
export function timedRequest(client: BenchClient): () => Promise<unknown> {
  return () => callWithTimeout(signal => client.request(signal))
}

/**
 * Sends one call through `client` and throws unless it returned the body the server answers an accepted call with.
 * The server prints why it refused a call on its stderr.
 */
export async function preflight(client: BenchClient): Promise<void> {
  let result: unknown

  try {
    result = await timedRequest(client)()
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`Cannot benchmark "${client.name}": its call failed: ${message}`, { cause })
  }

  if (!isDeepStrictEqual(result, benchBody)) {
    throw new Error(
      `Cannot benchmark "${client.name}": it returned ${JSON.stringify(result)}, not ${JSON.stringify(benchBody)}`,
    )
  }
}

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
