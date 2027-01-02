import { newNoopLogger } from '@caffeinejs/application/logger'
import { Millisecond } from '@caffeinejs/std/duration'
import { type Attributes, createNoopMeter, diag, metrics } from '@opentelemetry/api'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { type JobRunEvent, publishRun, ScheduleEvents } from '../events.js'
import { CaffeineScheduler } from '../scheduler.js'
import { instrumentSchedule } from './otel.js'

/** A real SDK pipeline, collected on demand. */
function instrument({ global = false } = {}) {
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 3_600_000,
  })
  const meterProvider = new MeterProvider({ readers: [reader] })
  if (global) {
    metrics.setGlobalMeterProvider(meterProvider)
    onTestFinished(() => metrics.disable())
  }
  const stop = global ? instrumentSchedule() : instrumentSchedule({ meterProvider })
  onTestFinished(async () => {
    stop()
    await meterProvider.shutdown()
  })

  const scopes = async () => (await reader.collect()).resourceMetrics.scopeMetrics
  const metric = async (name: string) =>
    (await scopes()).flatMap(scope => scope.metrics).find(({ descriptor }) => descriptor.name === name)

  return {
    stop,
    scopes,
    metric,
    points: async (name: string) =>
      ((await metric(name))?.dataPoints ?? []) as Array<{ attributes: Attributes; value: unknown }>,
  }
}

const events = new ScheduleEvents(newNoopLogger())
const publish = (run: JobRunEvent) => publishRun(events, run)

describe('instrumentSchedule', () => {
  it('counts the runs of each job by outcome', async () => {
    const { points } = instrument()

    publish({ name: 'a', outcome: 'executed', duration: 5 })
    publish({ name: 'a', outcome: 'executed', duration: 5 })
    publish({ name: 'a', outcome: 'skipped' })
    publish({ name: 'b', outcome: 'failed', error: new Error('boom') })

    const runs = await points('schedule.runs')
    expect(runs.map(({ attributes, value }) => ({ attributes, value }))).toEqual([
      { attributes: { 'schedule.job': 'a', 'schedule.outcome': 'executed' }, value: 2 },
      { attributes: { 'schedule.job': 'a', 'schedule.outcome': 'skipped' }, value: 1 },
      { attributes: { 'schedule.job': 'b', 'schedule.outcome': 'failed' }, value: 1 },
    ])
  })

  it('records in seconds how long a job took, and nothing for one that did not start', async () => {
    const { points } = instrument()

    publish({ name: 'a', outcome: 'executed', duration: 1500 })
    publish({ name: 'a', outcome: 'skipped' })
    publish({ name: 'b', outcome: 'failed', duration: 250, error: new Error('boom') })
    publish({ name: 'c', outcome: 'failed', error: new Error('store down') })

    const durations = await points('schedule.run.duration')
    expect(durations).toHaveLength(2)
    expect(durations[0]!.attributes).toEqual({ 'schedule.job': 'a', 'schedule.outcome': 'executed' })
    expect(durations[0]!.value).toMatchObject({ count: 1, sum: 1.5 })
    expect(durations[1]!.attributes).toEqual({ 'schedule.job': 'b', 'schedule.outcome': 'failed' })
    expect(durations[1]!.value).toMatchObject({ count: 1, sum: 0.25 })
  })

  it('tells apart jobs that take from milliseconds to hours', async () => {
    const { points } = instrument()

    publish({ name: 'a', outcome: 'executed', duration: 5 * Millisecond })

    const [duration] = await points('schedule.run.duration')
    expect(duration!.value).toMatchObject({
      buckets: {
        boundaries: [
          0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 300, 900, 1800, 3600,
          10_800,
        ],
      },
    })
  })

  it('describes each metric, under the name of the package', async () => {
    const { scopes, metric } = instrument()

    publish({ name: 'a', outcome: 'executed', duration: 5 })

    expect((await scopes()).map(({ scope }) => scope.name)).toEqual(['@caffeinejs/schedule'])
    expect((await metric('schedule.runs'))!.descriptor).toMatchObject({
      unit: '{run}',
      description: 'Runs of scheduled jobs, by outcome',
    })
    expect((await metric('schedule.run.duration'))!.descriptor).toMatchObject({
      unit: 's',
      description: 'Time a scheduled job took',
    })
  })

  it('hears the jobs of a scheduler', async () => {
    const { points } = instrument()
    const scheduler = new CaffeineScheduler(newNoopLogger(), new Map(), 'UTC')
    onTestFinished(() => scheduler.stop(0))
    scheduler.add('a', '0 3 1 1 *', () => {})
    scheduler.start()

    await scheduler.trigger('a')

    expect((await points('schedule.runs')).map(({ value }) => value)).toEqual([1])
    expect(await points('schedule.run.duration')).toHaveLength(1)
  })

  it('uses the global provider when it is given none', async () => {
    const { points } = instrument({ global: true })

    publish({ name: 'a', outcome: 'executed', duration: 5 })

    expect((await points('schedule.runs')).map(({ value }) => value)).toEqual([1])
  })

  it('reports a metric it cannot record to the diagnostics of OpenTelemetry, and fails no run', async () => {
    const broken = new Error('exporter')
    const meter = createNoopMeter()
    vi.spyOn(meter, 'createCounter').mockReturnValue({
      add: () => {
        throw broken
      },
    })
    const error = vi.fn()
    diag.setLogger({ error, warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() })
    const stop = instrumentSchedule({ meterProvider: { getMeter: () => meter } })
    onTestFinished(() => {
      stop()
      diag.disable()
    })
    const scheduler = new CaffeineScheduler(newNoopLogger(), new Map(), 'UTC')
    onTestFinished(() => scheduler.stop(0))
    scheduler.add('a', '0 3 1 1 *', () => {})
    scheduler.start()

    await expect(scheduler.trigger('a')).resolves.toEqual({ executed: true })

    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0]).toContain(broken)
  })

  it('records nothing once it is stopped', async () => {
    const { stop, points } = instrument()

    stop()
    publish({ name: 'a', outcome: 'executed', duration: 5 })

    expect(await points('schedule.runs')).toEqual([])
  })
})
