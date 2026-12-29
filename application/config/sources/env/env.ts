import { buildTree } from '../../merge.js'
import { splitKey } from '../../tree.js'
import type { ConfigLayer, ConfigLoadContext, ConfigSource } from '../../types.js'

/** The environment as a plain record, or a function returning one, such as `() => Deno.env.toObject()`. */
export type EnvAccessor = Record<string, string | undefined> | (() => Record<string, string | undefined>)

export interface EnvConfigSourceOptions {
  /** Where the variables are read from. Defaults to `process.env`; in a test, pass a record. */
  env?: EnvAccessor
  /** Only variables starting with this are read, and the prefix is removed from the key. */
  prefix?: string
  /** Splits a variable name into path segments. Defaults to `__`. */
  separator?: string
  /** Defaults to `env`, or `env:<prefix>`. */
  name?: string
}

/**
 * Configuration from environment variables: `DATABASE__POOL_SIZE` becomes `database.poolSize`. Values stay text for the
 * schema to convert, and an acronym is not kept: `CACHE_TTL` becomes `cacheTtl`.
 */
export class EnvConfigSource implements ConfigSource {
  readonly name: string
  readonly #env: EnvAccessor | undefined
  readonly #prefix: string | undefined
  readonly #separator: string

  constructor(options: EnvConfigSourceOptions = {}) {
    this.name = options.name ?? (options.prefix ? `env:${options.prefix}` : 'env')
    this.#env = options.env
    this.#prefix = options.prefix
    this.#separator = options.separator ?? '__'
  }

  load(context: ConfigLoadContext): readonly ConfigLayer[] {
    const env = this.#env === undefined ? process.env : typeof this.#env === 'function' ? this.#env() : this.#env
    const entries: [string[], string][] = []
    const origins = new Map<string, string>()

    for (const [variable, value] of Object.entries(env)) {
      if (value === undefined || (this.#prefix !== undefined && !variable.startsWith(this.#prefix))) {
        continue
      }

      const parts = splitKey(
        foldKey(this.#prefix === undefined ? variable : variable.slice(this.#prefix.length), this.#separator),
      )
      if (parts.includes('')) {
        continue
      }
      entries.push([parts, value])
      origins.set(parts.join('.'), `env:${variable}`)
    }

    const data = buildTree(entries, this.name, path => {
      const key = path.join('.')
      context.logger.warn({ path: key, origin: origins.get(key) }, 'config variable ignored')
      origins.delete(key)
    })

    return [{ name: this.name, data, origins }]
  }
}

function foldKey(key: string, separator: string): string {
  return key
    .split(separator)
    .map(segment => camelCase(segment.toLowerCase()))
    .join('.')
}

function camelCase(segment: string): string {
  return segment
    .split('_')
    .map((word, i) => (i === 0 || word === '' ? word : word[0].toUpperCase() + word.slice(1)))
    .join('')
}
