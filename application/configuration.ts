import { token, type NamedToken, type Provider } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'

import {
  DEFAULT_LOAD_TIMEOUT,
  type ConfigDefinition,
  type ConfigSchema,
  type ConfigSource,
  type ConfigStore,
  type DotenvOptions,
  type InferConfig,
} from './config/index.js'
import { ArgvConfigSource, type ArgvConfigSourceOptions } from './config/sources/argv/index.js'

/** What {@link ConfigurationBuilder.build} returns: the definition the application loads, and its tokens. */
export interface Configuration<T> {
  /** Handed to the application: `createApplication({ config: conf.config })`. */
  readonly config: ConfigDefinition<T>
  /** Resolves to the configuration the application started with. A reload never reaches it. */
  readonly configToken: NamedToken<T>
  /** Resolves to a provider whose `get()` answers the configuration as it is now. */
  readonly liveConfigToken: NamedToken<Provider<T>>
  /** Resolves to the store the configuration was loaded into, typed after the schema. */
  readonly storeToken: NamedToken<ConfigStore<T>>
}

/**
 * Builds an application's configuration, started with {@link newConfiguration}. A source added later wins a conflicting
 * value.
 */
export class ConfigurationBuilder<T = unknown> {
  readonly #schema: ConfigSchema<T>
  readonly #sources: ConfigSource[] = []
  #loadTimeout = DEFAULT_LOAD_TIMEOUT
  #dotenv: DotenvOptions | undefined

  constructor(schema: ConfigSchema<T>) {
    this.#schema = schema
  }

  /** Adds a source. It wins a conflicting value over every source added before it. */
  source(source: ConfigSource): this {
    this.#sources.push(source)
    return this
  }

  /** Adds several sources, in order: a later one in the list wins over an earlier one. */
  sources(...sources: ConfigSource[]): this {
    this.#sources.push(...sources)
    return this
  }

  /** Reads configuration from the command line. Like any source, it wins only over the sources added before it. */
  argv(options: ArgvConfigSourceOptions = {}): this {
    return this.source(new ArgvConfigSource(options))
  }

  /** How long one load of one source may take. Defaults to 30 seconds. */
  loadTimeout(timeout: Duration): this {
    this.#loadTimeout = timeout
    return this
  }

  /** Loads the base dotenv file and those of the active profiles into `process.env`, before any source loads. */
  dotEnv(options: DotenvOptions): this {
    this.#dotenv = options
    return this
  }

  /** Finishes the configuration. Its tokens are new on each call, so build it once and share the result. */
  build(): Configuration<T> {
    // `token<T>()` refuses a `T` it cannot see is named; the schema names it, so the symbol is branded directly.
    const configToken = Symbol('caffeine.config') as NamedToken<T>
    const liveConfigToken = token<Provider<T>>(Symbol('caffeine.config.live'))
    const storeToken = token<ConfigStore<T>>(Symbol('caffeine.config.store'))

    return Object.freeze({
      config: Object.freeze({
        schema: this.#schema,
        configToken,
        liveConfigToken,
        storeToken,
        sources: Object.freeze([...this.#sources]),
        loadTimeout: this.#loadTimeout,
        dotenv: this.#dotenv === undefined ? undefined : Object.freeze({ ...this.#dotenv }),
      }),
      configToken,
      liveConfigToken,
      storeToken,
    })
  }
}

/**
 * Starts a configuration, validated against `schema`.
 *
 * @example
 * ```ts
 * const conf = newConfiguration(appConfigSchema).source(new EnvConfigSource({ prefix: 'APP_' })).build()
 *
 * createApplication({ config: conf.config })
 * ```
 */
export function newConfiguration<S extends ConfigSchema>(schema: S): ConfigurationBuilder<InferConfig<S>> {
  return new ConfigurationBuilder<InferConfig<S>>(schema as ConfigSchema<InferConfig<S>>)
}
