import { buildTree } from '../../merge.js'
import { splitKey } from '../../tree.js'
import type { ConfigLayer, ConfigSource } from '../../types.js'

export interface ArgvConfigSourceOptions {
  /**
   * The arguments to read, the process's own by default. Under a test runner those are the runner's, so pass an array
   * there.
   */
  argv?: readonly string[]
  /** Short-switch expansions, e.g. `{ '-p': 'server.port' }`. */
  switchMappings?: Record<string, string>
  /** Defaults to `argv`. */
  name?: string
}

/**
 * Configuration from command-line arguments, such as `--server.port=8080`. Values stay text for the schema to convert,
 * and reading stops at `--`.
 */
export class ArgvConfigSource implements ConfigSource {
  readonly name: string
  readonly #argv: readonly string[] | undefined
  readonly #switchMappings: Record<string, string>

  constructor(options: ArgvConfigSourceOptions = {}) {
    this.name = options.name ?? 'argv'
    this.#argv = options.argv
    this.#switchMappings = options.switchMappings ?? {}
  }

  /** @throws ErrConfig `ERR_CONFIG_KEY_CONFLICT` when one argument sets a path another uses as a parent. */
  load(): readonly ConfigLayer[] {
    const entries: [string[], string][] = []
    const origins = new Map<string, string>()

    for (const [path, value, origin] of parseArgv(this.#argv ?? hostArgv(), this.#switchMappings)) {
      const parts = splitKey(path)
      if (parts.includes('')) {
        continue
      }
      // A switch given no value is a flag that is on.
      entries.push([parts, value ?? 'true'])
      origins.set(parts.join('.'), origin)
    }

    return [{ name: this.name, data: buildTree(entries, this.name), origins }]
  }
}

/** The host's own command line, empty on a runtime without a `process`. */
export function hostArgv(): readonly string[] {
  return (globalThis as { process?: { argv?: readonly string[] } }).process?.argv ?? []
}

type Parsed = [path: string, value: string | undefined, origin: string]

/**
 * Reads the switches of a command line, up to `--`, each as a dotted path, its value or `undefined` for none, and the
 * argument it came from.
 */
export function parseArgv(argv: readonly string[], switchMappings: Record<string, string>): Parsed[] {
  const out: Parsed[] = []
  const add = (key: string, value: string | undefined, token: string): void => {
    out.push([key.split(':').join('.'), value, `argv:${token}`])
  }

  // Configuration only ever lives in the flags, so the interpreter and script paths ahead of them are skipped.
  let i = 0
  while (i < argv.length && !argv[i].startsWith('-')) {
    i++
  }

  for (; i < argv.length; i++) {
    const token = argv[i]

    if (token === '--') {
      break
    }

    const mapped = Object.hasOwn(switchMappings, token) ? switchMappings[token] : undefined
    if (mapped !== undefined) {
      const next = argv[i + 1]
      if (isValue(next, switchMappings)) {
        add(mapped, next, token)
        i++
      } else {
        add(mapped, undefined, token)
      }
      continue
    }

    if (!token.startsWith('--')) {
      // An unmapped short switch is not configuration.
      continue
    }

    const body = token.slice(2)
    const eq = body.indexOf('=')

    if (eq >= 0) {
      add(body.slice(0, eq), body.slice(eq + 1), token)
      continue
    }

    if (body.startsWith('no-')) {
      add(body.slice(3), 'false', token)
      continue
    }

    const next = argv[i + 1]
    if (isValue(next, switchMappings)) {
      add(body, next, token)
      i++
      continue
    }

    add(body, undefined, token)
  }

  return out
}

const NEGATIVE_NUMBER = /^-\.?\d/

/** Whether `token` is the value of the switch before it: not a switch itself, though a negative number is a value. */
function isValue(token: string | undefined, switchMappings: Record<string, string>): token is string {
  if (token === undefined) {
    return false
  }
  return !token.startsWith('-') || (NEGATIVE_NUMBER.test(token) && !Object.hasOwn(switchMappings, token))
}
