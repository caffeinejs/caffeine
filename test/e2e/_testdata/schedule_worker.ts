import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

import { createApplication } from '@caffeinejs/application'
import { Injectable, type OnDestroy } from '@caffeinejs/di'
import { Every, Schedule, ScheduledJobs, type ScheduledRun } from '@caffeinejs/schedule'
import { Second } from '@caffeinejs/std/duration'

/**
 * A worker with one job, which is running when SIGTERM arrives. By default it ends shortly after the signal, unless it
 * is aborted first; with `--endless`, only when it is aborted. The storage it writes to must outlive it. Runs as a
 * process of its own for schedule.e2e.ts, on the real clock.
 */

const print = (line: string) => process.stdout.write(`${line}\n`)

@Injectable()
class Storage implements OnDestroy {
  onDestroy(): void {
    print('storage closed')
  }
}

@ScheduledJobs([Storage])
class ImportJobs {
  constructor(readonly storage: Storage) {}

  @Every('import', Second)
  async run({ signal }: ScheduledRun): Promise<void> {
    print('started')

    if (process.argv.includes('--endless')) {
      await once(signal, 'abort')
      print('aborted')
      return
    }

    await once(process, 'SIGTERM')
    await delay(200, undefined, { signal })
    print('ended')
  }
}
void ImportJobs

await createApplication({ logger: false })
  .install(Schedule())
  .shutdown(s => s.drainDelay(0).shutdownTimeout(3 * Second))
  .run()
