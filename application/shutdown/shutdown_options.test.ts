import { Day, MAX_TIMER_DELAY, Millisecond, Second, formatDuration } from '@caffeinejs/std/duration'
import { describe, it, expect } from 'vitest'

import { ErrShutdownConfiguration } from './errors.js'
import {
  defaultShutdownOptions,
  isKubernetes,
  isTestEnvironment,
  mergeShutdownConfig,
  validateShutdownOptions,
} from './shutdown_options.js'
import { noopSignalDispatcher } from './signals.js'

describe('isKubernetes', () => {
  it('detects the kubelet-injected service host', () => {
    expect(isKubernetes({ KUBERNETES_SERVICE_HOST: '10.0.0.1' })).toBe(true)
    expect(isKubernetes({})).toBe(false)
    expect(isKubernetes({ KUBERNETES_SERVICE_HOST: '' })).toBe(false)
  })
})

describe('isTestEnvironment', () => {
  it('detects a test runner', () => {
    expect(isTestEnvironment({ NODE_ENV: 'test' })).toBe(true)
    expect(isTestEnvironment({ VITEST: 'true' })).toBe(true)
    expect(isTestEnvironment({ NODE_ENV: 'production' })).toBe(false)
  })
})

describe('defaultShutdownOptions', () => {
  it('waits for nothing outside an orchestrator', () => {
    const options = defaultShutdownOptions({})

    expect(options.drainDelay).toBe(0)
    expect(options.shutdownTimeout).toBe(28_000)
    expect(options.terminationGracePeriod).toBe(30_000)
    expect(options.signals).toEqual(['SIGTERM', 'SIGINT'])
  })

  it('waits for the routing table inside a pod, and hands the teardown what the wait left', () => {
    const options = defaultShutdownOptions({ KUBERNETES_SERVICE_HOST: '10.0.0.1' })

    expect(options.drainDelay).toBe(5_000)
    expect(options.shutdownTimeout).toBe(23_000)
  })

  it('keeps a static grace period regardless of the environment', () => {
    expect(defaultShutdownOptions({ TERMINATION_GRACE_PERIOD_SECONDS: '60' }).terminationGracePeriod).toBe(30_000)
  })

  it('installs no handlers under a test runner', () => {
    expect(defaultShutdownOptions({ NODE_ENV: 'test' }).signals).toBe(false)
  })
})

describe('mergeShutdownConfig', () => {
  it('falls back to the defaults for what the slice does not set', () => {
    expect(mergeShutdownConfig({})).toMatchObject({ shutdownTimeout: 28_000, terminationGracePeriod: 30_000 })
  })

  it('takes the durations as given and keeps the supplied dispatcher', () => {
    const merged = mergeShutdownConfig(
      { drainDelay: 2 * Second, shutdownTimeout: 1_500 * Millisecond, signals: ['SIGTERM'] },
      { dispatcher: noopSignalDispatcher },
    )

    expect(merged).toMatchObject({
      drainDelay: 2_000,
      shutdownTimeout: 1_500,
      signals: ['SIGTERM'],
      dispatcher: noopSignalDispatcher,
    })
  })

  it('treats an explicit false as a choice, not an omission', () => {
    expect(mergeShutdownConfig({ signals: false }).signals).toBe(false)
  })

  it('lets an explicit zero drain delay override the environment default', () => {
    // A pod default of 5_000 must still be disableable in code.
    const withPodDefault = mergeShutdownConfig({ drainDelay: 0 })
    expect(withPodDefault.drainDelay).toBe(0)
  })
})

describe('validateShutdownOptions', () => {
  const budget = (drainDelay: number, shutdownTimeout: number, terminationGracePeriod: number) => ({
    ...defaultShutdownOptions({}),
    drainDelay,
    shutdownTimeout,
    terminationGracePeriod,
  })

  it('accepts a budget that fits the grace period', () => {
    const validated = validateShutdownOptions(budget(5_000, 20_000, 30_000), {})

    expect(validated.warnings).toEqual([])
    expect(validated.options.shutdownTimeout).toBe(20_000)
  })

  it('clamps a shutdown timeout that would outlive the grace period', () => {
    const validated = validateShutdownOptions(budget(5_000, 60_000, 30_000), {})

    expect(validated.options.shutdownTimeout).toBe(23_000)
    expect(validated.warnings[0]).toContain('exceeds the termination grace period')
  })

  it('throws when the drain delay alone cannot fit the grace period', () => {
    expect(() => validateShutdownOptions(budget(30_000, 1_000, 20_000), {})).toThrow(ErrShutdownConfiguration)
  })

  it.each([
    ['drain delay', 'drainDelay', '.drainDelay(...)'],
    ['shutdown timeout', 'shutdownTimeout', '.shutdownTimeout(...)'],
    ['termination grace period', 'terminationGracePeriod', '.terminationGracePeriod(...)'],
  ] as const)('throws when the %s is longer than a timer can wait', (label, option, method) => {
    const options = { ...budget(5_000, 20_000, 30_000), [option]: MAX_TIMER_DELAY + 1 }

    expect(() => validateShutdownOptions(options, {})).toThrow(ErrShutdownConfiguration)
    expect(() => validateShutdownOptions(options, {})).toThrow(
      `Cannot configure graceful shutdown: a ${label} of "${formatDuration(MAX_TIMER_DELAY + 1)}" is longer than a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
    )
    expect(() => validateShutdownOptions(options, {})).toThrow(method)
  })

  // The timeout is derived from the grace period, so lowering it would not help: the error names the one to lower.
  it('names the termination grace period when only it is set past what a timer can wait', () => {
    const merged = mergeShutdownConfig({ drainDelay: 0, terminationGracePeriod: 30 * Day })

    expect(merged.shutdownTimeout).toBeGreaterThan(MAX_TIMER_DELAY)
    expect(() => validateShutdownOptions(merged, {})).toThrow(
      `Cannot configure graceful shutdown: a termination grace period of "${formatDuration(30 * Day)}" is longer than a timer can wait`,
    )
    expect(() => validateShutdownOptions(merged, {})).toThrow('.terminationGracePeriod(...)')
  })

  it('accepts a termination grace period at what a timer can wait', () => {
    const merged = mergeShutdownConfig({ drainDelay: 5 * Second, terminationGracePeriod: MAX_TIMER_DELAY })

    expect(validateShutdownOptions(merged, {}).warnings).toEqual([])
  })

  it('does not refuse a shutdown timeout at what a timer can wait, and clamps it to the grace period', () => {
    const validated = validateShutdownOptions(budget(5_000, MAX_TIMER_DELAY, 30_000), {})

    expect(validated.options.shutdownTimeout).toBe(23_000)
    expect(validated.warnings[0]).toContain('exceeds the termination grace period')
  })

  it('reports a drain delay at what a timer can wait as not fitting the grace period', () => {
    expect(() => validateShutdownOptions(budget(MAX_TIMER_DELAY, 1_000, 30_000), {})).toThrow(
      'does not fit in a termination grace period',
    )
  })

  it('warns about a zero drain delay inside a pod', () => {
    const validated = validateShutdownOptions(budget(0, 20_000, 30_000), { KUBERNETES_SERVICE_HOST: '10.0.0.1' })

    expect(validated.warnings[0]).toContain('drain delay is 0')
  })

  it('stays quiet about a zero drain delay outside a pod', () => {
    expect(validateShutdownOptions(budget(0, 20_000, 30_000), {}).warnings).toEqual([])
  })

  // A 0 written in code is a decision about an application nothing routes to. Warning about it anyway told every
  // internal Watt application and headless worker it was dropping requests it never receives.
  it('takes a zero drain delay set in code as meant, and warns about one from the configuration', () => {
    const inPod = { KUBERNETES_SERVICE_HOST: '10.0.0.1' }

    expect(validateShutdownOptions(budget(0, 20_000, 30_000), inPod, { drainDelayInCode: true }).warnings).toEqual([])
    expect(
      validateShutdownOptions(budget(0, 20_000, 30_000), inPod, { drainDelayInCode: false }).warnings[0],
    ).toContain('from the configuration')
  })
})

describe('the shipped defaults', () => {
  // The regression this guards: the shutdown timeout was a constant that did not fit the pod-default drain
  // delay, so an application that configured nothing was warned at boot that its own budget was too large.
  it.each([
    ['outside an orchestrator', {}],
    ['inside a pod', { KUBERNETES_SERVICE_HOST: '10.0.0.1' }],
  ])('fit the grace period with no configuration, %s', (_where, env) => {
    const defaults = defaultShutdownOptions(env)
    const validated = validateShutdownOptions(defaults, env)

    expect(validated.warnings).toEqual([])
    expect(validated.options.shutdownTimeout).toBe(defaults.shutdownTimeout)
  })

  // The drain delay is the one shutdown setting the documentation names, and what both examples set.
  // Configuring it must not produce a warning about a teardown budget nobody touched.
  it('fit the grace period when only the drain delay is configured', () => {
    const merged = mergeShutdownConfig({ drainDelay: 5 * Second })

    expect(merged.shutdownTimeout).toBe(23_000)
    expect(validateShutdownOptions(merged, {}).warnings).toEqual([])
  })

  // Mirroring a shorter terminationGracePeriodSeconds has to move the derived budget, not overrun it. The drain
  // delay is spelled out because `mergeShutdownConfig` reads the real environment for its defaults.
  it('follow a narrowed grace period', () => {
    const merged = mergeShutdownConfig({ drainDelay: 0, terminationGracePeriod: 10 * Second })

    expect(merged.shutdownTimeout).toBe(8_000)
    expect(validateShutdownOptions(merged, {}).warnings).toEqual([])
  })

  // The derived timeout is floored at 0, so a budget check alone would read a drain delay that has eaten the
  // whole grace period as fitting inside it.
  it('still fail fast when the drain delay alone cannot fit', () => {
    const merged = mergeShutdownConfig({ drainDelay: 30 * Second, terminationGracePeriod: 20 * Second })

    expect(merged.shutdownTimeout).toBe(0)
    expect(() => validateShutdownOptions(merged, {})).toThrow(ErrShutdownConfiguration)
  })
})
