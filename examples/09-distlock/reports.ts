import { setTimeout } from 'node:timers/promises'

import { Injectable } from '@caffeinejs/di'
import { DistLock } from '@caffeinejs/distlock'
import { Controller, Post } from '@caffeinejs/http'
import { Millisecond, Second } from '@caffeinejs/std/duration'

/** A job every replica is told to run, and only one should. */
@Injectable([DistLock])
export class HourlyReport {
  constructor(private readonly locks: DistLock) {}

  async run(): Promise<string> {
    // The key stays taken for the whole `ttl`, also after the report is built: that is what makes a later replica skip.
    // An hourly job would use a window just under an hour. Two seconds keep the example short.
    const { executed } = await this.locks.once('reports:hourly', () => this.#build(), { ttl: 2 * Second })

    return executed ? 'ran the report' : 'skipped, already taken in this window'
  }

  async #build(): Promise<void> {
    await setTimeout(50 * Millisecond)
  }
}

@Controller('/reports', [HourlyReport])
export class ReportsController {
  constructor(private readonly report: HourlyReport) {}

  @Post('/hourly')
  run(): Promise<string> {
    return this.report.run()
  }
}
