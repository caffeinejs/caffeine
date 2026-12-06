import { setTimeout } from 'node:timers/promises'

import { Day, Second, seconds } from '@caffeinejs/std/duration'
import autocannon from 'autocannon'

import { adRequest } from './ads.js'
import { staggered } from './streams.js'
import { measure, percent } from './verdict.js'

/**
 * Sends the running exchange auctions until Ctrl+C: a steady load, and a burst on top of it at a regular interval. It
 * checks no budget: it is there to watch the dashboard move. Ctrl+C prints the totals, and a second one exits at once.
 *
 * LOAD_URL (http://127.0.0.1:9500), LOAD_RATE (300 auctions a second) and LOAD_CONNECTIONS (64) set the steady load.
 * LOAD_BURST (2000 auctions), LOAD_BURST_CONNECTIONS (256) and LOAD_BURST_EVERY (15 seconds) set the bursts.
 */

const origin = process.env.LOAD_URL ?? 'http://127.0.0.1:9500'
const rate = Number(process.env.LOAD_RATE ?? 300)
const connections = Number(process.env.LOAD_CONNECTIONS ?? 64)
const burst = Number(process.env.LOAD_BURST ?? 2000)
// autocannon refuses more connections than requests.
const burstConnections = Math.min(Number(process.env.LOAD_BURST_CONNECTIONS ?? 256), burst)
const burstEvery = Number(process.env.LOAD_BURST_EVERY ?? 15)

async function main(): Promise<void> {
  const stopped = new AbortController()
  const running = new Set<autocannon.Instance>()
  const totals = { answered: 0, sold: 0, errors: 0 }
  let n = 0

  /** One autocannon run, which Ctrl+C stops, counted in the totals once it ends. */
  async function run(options: Omit<autocannon.Options, 'url'>): Promise<{ result: autocannon.Result; sold: number }> {
    let instance: autocannon.Instance | undefined
    const result = await new Promise<autocannon.Result>((resolve, reject) => {
      instance = autocannon(
        {
          ...options,
          url: `${origin}/ad`,
          // As in load.ts: an ad server gives up on an exchange after a second at most.
          timeout: seconds(1 * Second),
          requests: [
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              setupRequest: request => ({ ...request, body: JSON.stringify(adRequest(n++)) }),
            },
          ],
        },
        (error, result) => (error ? reject(error) : resolve(result)),
      )
      running.add(instance)
    }).finally(() => instance && running.delete(instance))
    const { sold } = measure(result, new Map())
    totals.answered += result.requests.total
    totals.sold += sold
    totals.errors += result.errors
    return { result, sold }
  }

  async function steady(): Promise<void> {
    await Promise.all(
      staggered(rate, connections).map(async stream => {
        await setTimeout(stream.delay)
        while (!stopped.signal.aborted) {
          // A day at a time: autocannon needs an end, and a timer holds no more than 24 days.
          await run({ connections: stream.connections, overallRate: stream.rate, duration: seconds(1 * Day) })
        }
      }),
    )
  }

  async function bursts(): Promise<void> {
    let next = performance.now()
    for (let count = 1; ; count++) {
      // A burst that outlasts the interval skips the ones it ran over, rather than send them one after the other.
      const every = burstEvery * Second
      next += every * Math.max(1, Math.ceil((performance.now() - next) / every))
      try {
        await setTimeout(next - performance.now(), undefined, { signal: stopped.signal })
      } catch {
        // Ctrl+C: the wait rejects only when the signal aborts.
        return
      }

      const { result, sold } = await run({ connections: burstConnections, amount: burst })
      if (stopped.signal.aborted) {
        return
      }
      // Of the auctions sent, not of those answered: a connection the exchange drops is neither an answer nor an error.
      console.log(
        `Burst ${count}: ${result.requests.total} of ${burst} answered, p50 ${result.latency.p50}ms, ` +
          `p99 ${result.latency.p99}ms, ${percent(sold / burst)} sold, ${result.errors} errors`,
      )
    }
  }

  process.once('SIGINT', () => {
    console.log('\nStopping')
    stopped.abort()
    for (const instance of running) {
      instance.stop()
    }
  })

  console.log(
    `${rate} auctions a second on up to ${connections} connections, and a burst of ${burst} on ${burstConnections} more ` +
      `every ${burstEvery}s, at ${origin}, until Ctrl+C`,
  )
  await Promise.all([steady(), bursts()])
  console.log(`Total: ${totals.answered} answered, ${totals.sold} sold, ${totals.errors} errors`)
}

await main()
