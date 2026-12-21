import { readFileSync } from 'node:fs'
import { type ConnectionOptions, createSecureContext } from 'node:tls'

import type { SASLOptions } from '@platformatic/kafka'

import { ErrKafkaInvalidTLS } from './errors.js'

/** The SASL mechanisms the integration authenticates with. */
export type KafkaSASLMechanism = 'PLAIN' | 'SCRAM-SHA-256' | 'SCRAM-SHA-512'

/**
 * SASL credentials, as configuration data or set with `k.sasl(...)`. `PLAIN` sends the password as it is: without
 * `tls`, anyone on the network path can read it.
 */
export interface KafkaSASLConfig {
  mechanism: KafkaSASLMechanism
  username: string
  password: string
}

/** PEM files read once at start-up, in place of the matching text. A value and its file are never both set. */
export interface KafkaTLSFiles {
  caFile?: string
  certFile?: string
  keyFile?: string
}

/**
 * TLS settings a configuration block can carry: PEM text or files, and the key's passphrase.
 * A certificate is always verified: `rejectUnauthorized` and the other Node options are taken from code only, through
 * `k.tls(...)`.
 */
export interface KafkaTLSConfig extends KafkaTLSFiles {
  ca?: string
  cert?: string
  key?: string
  passphrase?: string
}

/**
 * What `k.tls(...)` takes: Node's own TLS options, plus the PEM files of {@link KafkaTLSFiles}. The server name is set
 * with `k.tlsServerName(...)`.
 */
export type KafkaTLSOptions = Omit<ConnectionOptions, 'servername'> & KafkaTLSFiles

/** The connection security every client gets: the library's `sasl`, `tls` and `tlsServerName` options. */
export interface KafkaConnectionOptions {
  sasl?: SASLOptions & { mechanism: KafkaSASLMechanism }
  tls?: ConnectionOptions
  tlsServerName?: string | boolean
}

/**
 * Holds the library's `sasl`, `tls` and `tlsServerName` options in a private field, so printing the resolved
 * configuration, with `JSON.stringify` or `util.inspect`, shows no password, key or passphrase. The options themselves
 * hold none as text either: the library keeps them on every client it builds, where `console.dir` prints them.
 */
export class KafkaConnection {
  readonly #options: KafkaConnectionOptions

  constructor(options: KafkaConnectionOptions) {
    this.#options = options
  }

  /** The SASL mechanism, when the instance authenticates with one. */
  get mechanism(): KafkaSASLMechanism | undefined {
    return this.#options.sasl?.mechanism
  }

  /** The options to hand a client, secrets included. */
  options(): KafkaConnectionOptions {
    return this.#options
  }
}

const DATA_KEYS = ['ca', 'caFile', 'cert', 'certFile', 'key', 'keyFile', 'passphrase'] as const

const FILES = [
  ['ca', 'caFile'],
  ['cert', 'certFile'],
  ['key', 'keyFile'],
] as const

/**
 * The `tls` of a configuration block, keeping only the fields {@link KafkaTLSConfig} names. A block read from the
 * environment or a file can carry any key; a Node option such as `rejectUnauthorized` must never reach the socket that
 * way.
 */
export function tlsFromConfig(tls: boolean | KafkaTLSConfig | undefined): boolean | KafkaTLSConfig | undefined {
  if (tls === undefined || typeof tls === 'boolean') {
    return tls
  }
  const kept: KafkaTLSConfig = {}
  for (const key of DATA_KEYS) {
    if (tls[key] !== undefined) {
      kept[key] = tls[key]
    }
  }
  return kept
}

/**
 * Builds the library's `sasl`, `tls` and `tlsServerName` options, reading each PEM file once. The password goes to the
 * library as a function it calls, and a key, its passphrase or a `pfx` are loaded into a secure context here, so no
 * secret stays in the options as text.
 *
 * @throws ErrKafkaInvalidTLS when a value and its file are both set, a file cannot be read, or the key cannot be
 *   loaded.
 */
export function resolveConnection(options: {
  sasl?: KafkaSASLConfig
  tls?: boolean | KafkaTLSOptions
  tlsServerName?: string | boolean
}): KafkaConnection {
  const connection: KafkaConnectionOptions = {}

  if (options.sasl !== undefined) {
    const { mechanism, username, password } = options.sasl
    connection.sasl = { mechanism, username, password: () => password }
  }

  const { tls } = options
  if (tls === true) {
    connection.tls = {}
  } else if (tls !== undefined && tls !== false) {
    const { caFile, certFile, keyFile, ...node } = tls
    const files = { caFile, certFile, keyFile }
    const resolved: ConnectionOptions = { ...node }
    for (const [value, file] of FILES) {
      const path = files[file]
      if (path === undefined) {
        continue
      }
      if (node[value] !== undefined) {
        throw new ErrKafkaInvalidTLS(
          `"${value}" and "${file}" are both set`,
          undefined,
          `Set either ${value} or ${file}, not both`,
        )
      }
      resolved[value] = readPEM(file, path)
    }
    connection.tls = withoutSecrets(resolved)
  }

  if (options.tlsServerName !== undefined) {
    connection.tlsServerName = options.tlsServerName
  }

  return new KafkaConnection(connection)
}

// Node builds the socket's secure context from the options when they carry none. One given or built here holds the key,
// the certificates and the passphrase, and Node reads none of them beside it: the options drop them, since a PEM bundle
// named as both certFile and keyFile puts the key in `cert` too.
function withoutSecrets(options: ConnectionOptions): ConnectionOptions {
  const { ca: _ca, cert: _cert, key, passphrase, pfx, secureContext, ...rest } = options
  if (secureContext !== undefined) {
    return { ...rest, secureContext }
  }
  if (key === undefined && passphrase === undefined && pfx === undefined) {
    return options
  }
  try {
    return { ...rest, secureContext: createSecureContext(options) }
  } catch (cause) {
    throw new ErrKafkaInvalidTLS(
      'cannot load the key',
      { cause },
      'Set key and passphrase, or pfx and passphrase, to a key and the passphrase it was encrypted with',
    )
  }
}

function readPEM(file: string, path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (cause) {
    throw new ErrKafkaInvalidTLS(`cannot read ${file} "${path}"`, { cause }, `Set ${file} to a readable PEM file`)
  }
}
