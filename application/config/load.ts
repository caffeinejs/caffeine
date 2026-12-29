import { type Duration, Second } from '@caffeinejs/std/duration'

import type { Logger } from '../logger/logger.js'
import { noopLogger } from '../logger/noop.js'
import { loadDotenv } from './dotenv.js'
import { activeProfiles, hostProfiles } from './profiles.js'
import { ConfigStore, kFirstLoad } from './store.js'
import type { ConfigDefinition } from './types.js'

/** How long one load of one source may take, unless the definition says otherwise. */
export const DEFAULT_LOAD_TIMEOUT: Duration = 30 * Second

export interface LoadConfigOptions {
  /** The profiles named in code. Those the host names follow them. */
  profiles?: readonly string[]
  /**
   * Where the store logs, or a function called on every event, which follows a logger replaced later. Omitted, nothing
   * is logged.
   */
  logger?: Logger | (() => Logger)
  /** Whether to arm the poll timers and the watchers now. Defaults to `true`. */
  start?: boolean
}

/**
 * Loads and validates a configuration, and returns the store that holds it.
 *
 * @throws ErrConfig `ERR_CONFIG_DOTENV` when the dotenv loader fails, `ERR_CONFIG_INTERPOLATION` when what the dotenv
 *   files set cannot be expanded, or `ERR_CONFIG_PROFILE` when a profile is `.` or `..`, or holds `/` or `\`.
 * @throws ErrConfig `ERR_CONFIG_DUPLICATE_SOURCE`, `ERR_CONFIG_SOURCE`, `ERR_CONFIG_SOURCE_TIMEOUT`, or a source's own
 *   `ErrConfig`, when a source cannot be registered or loaded.
 * @throws ErrConfigValidation when a placeholder cannot be interpolated, or the merged configuration does not satisfy
 *   the schema.
 */
export async function loadConfig<T>(
  definition: ConfigDefinition<T>,
  options: LoadConfigOptions = {},
): Promise<ConfigStore<T>> {
  const given = options.logger
  const logger = typeof given === 'function' ? given : () => given ?? noopLogger

  // Read once the base dotenv file has loaded, so a `CAFFEINE_PROFILES` it sets names profiles too.
  const named = options.profiles ?? []
  const profilesOf = (): string[] => activeProfiles([...named, ...hostProfiles()])
  const profiles = definition.dotenv === undefined ? profilesOf() : await loadDotenv(definition.dotenv, profilesOf)

  const store = new ConfigStore<T>(definition, { profiles, logger })
  try {
    await store[kFirstLoad]()
  } catch (error) {
    // Nobody receives a store that failed to load, so nobody else could close the sources that did load.
    await store.close()
    throw error
  }

  if (options.start !== false) {
    store.start()
  }

  return store
}
