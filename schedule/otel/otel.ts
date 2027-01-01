import { subscribe, unsubscribe } from 'node:diagnostics_channel'

import { type Duration, Hour, Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { diag, type MeterProvider, metrics } from '@opentelemetry/api'

import { type JobRunEvent, SCHEDULE_CHANNELS } from '../events.js'

// The boundaries of the HTTP semantic conventions, extended to the hours a job can take.
const DURATION_BUCKETS: readonly Duration[] = [
  5 * Millisecond,
  10 * Millisecond,
  25 * Millisecond,
  50 * Millisecond,
  75 * Millisecond,
  100 * Millisecond,
  250 * Millisecond,
  500 * Millisecond,
  750 * Millisecond,
  1 * Second,
  2.5 * Second,
  5 * Second,
  7.5 * Second,
  10 * Second,
  30 * Second,
  1 * Minute,
  5 * Minute,
  15 * Minute,
  30 * Minute,
  1 * Hour,
  3 * Hour,
]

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
    advice: { explicitBucketBoundaries: DURATION_BUCKETS.map(boundary => boundary / Second) },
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
