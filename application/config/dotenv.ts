import { join } from 'node:path'

import { errMessage } from '@caffeinejs/std/err'

import { ErrConfig, messageOf } from './errors.js'
import { expandDotenv } from './interpolation.js'
import { PROFILES_VARIABLE } from './profiles.js'

/**
 * Loads dotenv files into `process.env`, skipping one that is not there. The files come the most specific first: the
 * first to set a variable must win, and a variable already set must win over every file.
 */
export type DotenvLoader = (filenames: string[]) => void | Promise<void>

export interface DotenvOptions {
  loader: DotenvLoader
  /** The directory the files are in. */
  path: string
  /** Defaults to `.env`. A profile's file is the base name, a dot and the profile: `.env.dev`. */
  baseName?: string
  /**
   * Whether `${env:NAME}` in the files is expanded as they load. Defaults to `true`: turn it off for a loader that
   * expands values itself.
   */
  interpolate?: boolean
}

/**
 * Loads the dotenv files and returns the active profiles, which the base file may name.
 *
 * @throws ErrConfig `ERR_CONFIG_DOTENV` when the loader throws, with what it threw as the cause.
 * @throws ErrConfig `ERR_CONFIG_INTERPOLATION` when what the files set cannot be expanded.
 */
export async function loadDotenv(options: DotenvOptions, profilesOf: () => string[]): Promise<string[]> {
  const env = process.env
  const before = new Map(Object.entries(env))
  const base = join(options.path, options.baseName ?? '.env')

  await load(options, [base])
  // The rest of the base may read a variable that only the file of a profile sets.
  expand(options, before, env, [PROFILES_VARIABLE])
  const profiles = profilesOf()

  if (profiles.length > 0) {
    // A profile's file outranks the base, and the first file to set a variable wins: what the base set is taken
    // back, and the base is read again after the files of the profiles.
    for (const name of changed(before, env).keys()) {
      const previous = before.get(name)
      if (previous === undefined) {
        delete env[name]
      } else {
        env[name] = previous
      }
    }

    await load(options, [...profiles.toReversed().map(profile => `${base}.${profile}`), base])
  }

  expand(options, before, env)
  return profiles
}

/**
 * Writes back what the files set with its placeholders expanded, unless told to take the files as written: `names`
 * and what they read, or every entry.
 */
function expand(
  options: DotenvOptions,
  before: ReadonlyMap<string, string | undefined>,
  env: Record<string, string | undefined>,
  names?: readonly string[],
): void {
  if (options.interpolate === false) {
    return
  }

  const entries = changed(before, env)
  for (const [name, value] of expandDotenv(entries, env, options.path, names ?? entries.keys())) {
    env[name] = value
  }
}

async function load(options: DotenvOptions, filenames: string[]): Promise<void> {
  try {
    await options.loader(filenames)
  } catch (error) {
    throw error instanceof ErrConfig
      ? error
      : new ErrConfig(
          errMessage(`Cannot load the dotenv files in "${options.path}": ${messageOf(error)}`)
            .solutions('Check that every dotenv file there can be read')
            .reference('@caffeinejs/application', ErrConfig)
            .build(),
          'ERR_CONFIG_DOTENV',
          error,
        )
  }
}

/** Every variable the environment holds now with a value it did not hold before. */
function changed(
  before: ReadonlyMap<string, string | undefined>,
  env: Readonly<Record<string, string | undefined>>,
): Map<string, string> {
  const out = new Map<string, string>()

  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && before.get(name) !== value) {
      out.set(name, value)
    }
  }

  return out
}
