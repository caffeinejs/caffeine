import { setImmediate as nextTurn } from 'node:timers/promises'

import type { CronJob, Scheduler } from '@caffeinejs/schedule'
import { type Duration, Second } from '@caffeinejs/std/duration'
import { vi } from 'vitest'

// On real time. A job that waits for the driven clock would otherwise hang the test without a word.
const PATIENCE: Duration = 10 * Second

/**
 * Time for applications whose jobs do real work. It jumps from one planned run to the next, and stands still while a
 * job of a scheduler it follows is running: whether a run finds the one before it finished never depends on the machine.
 *
 * Create it after `bootstrap()` and before `run()`. `vi.useRealTimers()` ends it.
 */
export class DrivenClock {
  readonly #schedulers: Scheduler[] = []

  constructor(start: string) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(start) })
  }

  /** Stops at the runs of this scheduler too. */
  follow(scheduler: Scheduler): void {
    this.#schedulers.push(scheduler)
  }

  /** Moves time forward by `span`. The jobs in `holding` may still be running when it goes on. */
  async advance(span: Duration, { holding = [] }: { holding?: readonly CronJob[] } = {}): Promise<void> {
    const end = Date.now() + span
    await this.#idle(holding)

    // Not `advanceTimersByTimeAsync`: it takes a real turn of the event loop for each timer, and croner sets one every
    // 30 seconds.
    for (let next = this.#nextRun(); next <= end; next = this.#nextRun()) {
      vi.advanceTimersByTime(next - Date.now())
      await this.#idle(holding)
    }
    vi.advanceTimersByTime(end - Date.now())
    await this.#idle(holding)
  }

  #nextRun(): number {
    return Math.min(...this.#jobs().map(job => job.nextRun()?.getTime() ?? Infinity))
  }

  async #idle(holding: readonly CronJob[]): Promise<void> {
    const deadline = performance.now() + PATIENCE
    const busy = () => this.#jobs().filter(job => job.isBusy() && !holding.includes(job))

    while (busy().length > 0) {
      if (performance.now() > deadline) {
        const names = busy().map(job => job.name)
        throw new Error(`Cannot move the clock on: jobs still running: ${names.join(', ')}`)
      }
      await nextTurn()
    }
  }

  #jobs(): CronJob[] {
    return this.#schedulers.flatMap(scheduler => [...scheduler.jobs.values()])
  }
}
