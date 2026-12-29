import { FeatureBuilder, kFeatureName, type FeatureConfigureKit } from '@caffeinejs/application'
import { kHealthRegistryOptions } from '@caffeinejs/application/health'
import { Scopes } from '@caffeinejs/di'
import { formatDuration, MAX_TIMER_DELAY, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { ErrHealthConfiguration } from './errors.js'
import { mergeHealthConfig, type HealthConfig, type HealthOptions } from './options.js'

/**
 * Sets the budgets of the application's `ApplicationHealth`. A fluent method wins over the same setting of
 * {@link HealthBuilder.config}.
 */
export class HealthBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'health'

  #config: Partial<HealthConfig> | undefined
  readonly #values: HealthConfig = {}

  /**
   * Reads the budgets from a node of the configuration tree, e.g. `config.app.health`. `healthProbes(...)` takes the
   * same node.
   */
  config(config: Partial<HealthConfig>): this {
    this.#config = config
    return this
  }

  /** How long one indicator may take before it is aborted and reported down. Defaults to 2 seconds. */
  indicatorTimeout(timeout: Duration): this {
    this.#values.indicatorTimeout = timeout
    return this
  }

  /** How long a whole probe may take, however many indicators there are. Defaults to 3 seconds. */
  probeDeadline(deadline: Duration): this {
    this.#values.probeDeadline = deadline
    return this
  }

  /**
   * How long an evaluation is reused, which bounds the load probes place on the dependencies they check. Defaults to 1
   * second.
   */
  cacheTTL(ttl: Duration): this {
    this.#values.cacheTtl = ttl
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    const options = mergeHealthConfig(this.#inputs())
    assertBudgets(options)

    // Bound whether or not the probes are mounted: the budgets govern every caller of `ApplicationHealth`, so an
    // application polled by something other than HTTP — Watt, say — still tunes them here.
    kit.container.bind(kHealthRegistryOptions, t =>
      t
        .toValue({
          indicatorTimeout: options.indicatorTimeout,
          probeDeadline: options.probeDeadline,
          cacheTTL: options.cacheTTL,
        })
        .lifetime(Scopes.SINGLETON)
        .internal(),
    )
  }

  /** The budgets alone: what a fluent method set, else what the configuration node carries. */
  #inputs(): HealthConfig {
    return {
      indicatorTimeout: this.#values.indicatorTimeout ?? this.#config?.indicatorTimeout,
      probeDeadline: this.#values.probeDeadline ?? this.#config?.probeDeadline,
      cacheTtl: this.#values.cacheTtl ?? this.#config?.cacheTtl,
    }
  }
}

// A budget of 0 aborts every indicator that awaits on the next turn: readiness would fail for the life of the
// process, with nothing said at start-up.
function assertBudgets(options: HealthOptions): void {
  const { indicatorTimeout, probeDeadline } = options

  if (!(indicatorTimeout > 0)) {
    throw new ErrHealthConfiguration(
      errMessage(
        `Cannot configure health: an indicator timeout of "${indicatorTimeout}ms" cancels every indicator that awaits`,
      )
        .solutions('Set a budget above 0, such as .indicatorTimeout(2 * Second)')
        .reference('@caffeinejs/http', ErrHealthConfiguration)
        .build(),
    )
  }

  if (indicatorTimeout > MAX_TIMER_DELAY) {
    throw new ErrHealthConfiguration(
      errMessage(
        `Cannot configure health: an indicator timeout of "${formatDuration(indicatorTimeout)}" is longer than a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
      )
        .solutions('Set a shorter budget, such as .indicatorTimeout(2 * Second)')
        .reference('@caffeinejs/http', ErrHealthConfiguration)
        .build(),
    )
  }

  if (!(probeDeadline > 0)) {
    throw new ErrHealthConfiguration(
      errMessage(
        `Cannot configure health: a probe deadline of "${probeDeadline}ms" cancels every indicator that awaits`,
      )
        .solutions('Set a budget above 0, such as .probeDeadline(3 * Second)')
        .reference('@caffeinejs/http', ErrHealthConfiguration)
        .build(),
    )
  }

  if (probeDeadline > MAX_TIMER_DELAY) {
    throw new ErrHealthConfiguration(
      errMessage(
        `Cannot configure health: a probe deadline of "${formatDuration(probeDeadline)}" is longer than a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
      )
        .solutions('Set a shorter budget, such as .probeDeadline(3 * Second)')
        .reference('@caffeinejs/http', ErrHealthConfiguration)
        .build(),
    )
  }
}
