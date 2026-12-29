import { FeatureBuilder, type FeatureConfigureKit, type FeatureConfigurer, kFeatureName } from '@caffeinejs/application'
import { DataSource, type DataSourceOptions } from 'typeorm'

import { ErrMissingDataSourceOptions } from './errors.js'
import { DEFAULT_INSTANCE, IDataSource } from './keys.js'

/** Configures the DataSource `TypeORM()` installs. */
export class TypeORMBuilder<C = unknown> extends FeatureBuilder<C> {
  get [kFeatureName](): string {
    return this.#name === DEFAULT_INSTANCE ? 'typeorm' : `typeorm:${this.#name}`
  }

  readonly #name: string
  #options: DataSourceOptions | undefined
  #config: Partial<DataSourceOptions> | undefined

  constructor(name: string = DEFAULT_INSTANCE, configure?: FeatureConfigurer<never, C>) {
    super(configure)

    this.#name = name
  }

  /**
   * Takes connection settings from the configuration, such as `config.app.db`. What {@link dataSource} sets wins over
   * them.
   */
  config(config: Partial<DataSourceOptions>): this {
    this.#config = config

    return this
  }

  /** TypeORM's own options for the DataSource, entities included. */
  dataSource(options: DataSourceOptions): this {
    this.#options = options

    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    const options = { ...this.#config, ...definedOnly(this.#options) } as DataSourceOptions

    if (options.type === undefined) {
      throw new ErrMissingDataSourceOptions(this[kFeatureName])
    }

    // A named instance binds under its key alone: binding it under `DataSource` too would make that key
    // ambiguous the moment a second instance is installed.
    const key = IDataSource(this.#name)

    // Async, so `init()` awaits `initialize()` before any binding that injects a repository resolves. Disposal
    // runs in reverse creation order, so the DataSource closes after everything that used it.
    kit.container.bind(key, t =>
      t.toAsyncFactory(() => new DataSource(options).initialize()).preDestroy(ds => ds.destroy()),
    )
  }
}

/** The keys of `value` that hold something: an `undefined` written in code does not hide what configuration set. */
function definedOnly<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>
}
