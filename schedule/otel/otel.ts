import { subscribe, unsubscribe } from 'node:diagnostics_channel'

import { Second } from '@caffeinejs/std/duration'
import { diag, type MeterProvider, metrics } from '@opentelemetry/api'

import { type JobRunEvent, SCHEDULE_CHANNELS } from '../events.js'

export interface ScheduleInstrumentationOptions {
  /** Defaults to the global provider, `metrics.getMeterProvider()`. */
  meterProvider?: MeterProvider
}

/** Records metrics for the scheduled jobs of this process, and returns the function that stops it. */
export function instrumentSchedule(options: ScheduleInstrumentationOptions = {}): () => void {
  const meter = (options.meterProvider ?? metrics.getMeterProvider()).getMeter('@caffeinejs/schedule')
  const runs = meter.createCounter('schedule.runs', {
    unit: '{run}',
    description: 'Runs of scheduled jobs, by outcome',
  })
  const duration = meter.createHistogram('schedule.run.duration', {
    unit: 's',
    description: 'Time a scheduled job took',
  })

  const onRun = (message: unknown): void => {
    const run = message as JobRunEvent
    const attributes = { 'schedule.job': run.name, 'schedule.outcome': run.outcome }

    // Left to `node:diagnostics_channel`, a throw would come back as an uncaught exception.
    try {
      runs.add(1, attributes)
      if (run.duration !== undefined) {
        duration.record(run.duration / Second, attributes)
      }
    } catch (error) {
      diag.error('Cannot record the metrics of a scheduled job', error)
    }
  }
  subscribe(SCHEDULE_CHANNELS.run, onRun)

  return () => {
    unsubscribe(SCHEDULE_CHANNELS.run, onRun)
  }
}
