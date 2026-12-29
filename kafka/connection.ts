import { readFileSync } from 'node:fs'
import { type ConnectionOptions, createSecureContext } from 'node:tls'

import type { Duration } from '@caffeinejs/std/duration'
import {
  AuthenticationError,
  type CallbackWithPromise,
  type CredentialProvider,
  type SASLCustomAuthenticator,
  type SASLMechanismValue,
  type SASLOptions,
} from '@platformatic/kafka'

import { ErrKafkaInvalidTLS } from './errors.js'

export type KafkaSASLMechanism = SASLMechanismValue

type PasswordMechanism = 'PLAIN' | 'SCRAM-SHA-256' | 'SCRAM-SHA-512'

interface KafkaSASLReauthentication {
  /**
   * The share of a session's lifetime after which its connection authenticates again, above 0 and at most 1. Default
   * 0.8.
   */
  reauthFraction?: number
  /** How long before its session ends a connection authenticates again, when that is before `reauthFraction` of it. */
  reauthLeadTime?: Duration
  /** Leaves an idle connection alone, and authenticates it again with its next request. Default `false`. */
  lazyReauthentication?: boolean
}

/**
 * SASL credentials, or a token, as configuration data. `PLAIN` and `OAUTHBEARER` send the secret as it is: without
 * `tls`, anyone on the network path can read it.
 */
export type KafkaSASLConfig = KafkaSASLReauthentication &
  (
    | { mechanism: PasswordMechanism; username: string; password: string }
    | { mechanism: 'OAUTHBEARER'; token: string; oauthBearerExtensions?: Record<string, string> }
  )

/**
 * What `k.sasl(...)` takes: {@link KafkaSASLConfig}, with credentials that can be functions, or an `authenticate` that
 * runs the whole exchange, as `GSSAPI` needs.
 */
export type KafkaSASLOptions = KafkaSASLReauthentication & {
  /** Checks the broker's last answer. With `OAUTHBEARER`, it replaces the check that finds a refused token. */
  authBytesValidator?: SASLOptions['authBytesValidator']
} & (
    | { mechanism: PasswordMechanism; username: string | CredentialProvider; password: string | CredentialProvider }
    | {
        mechanism: 'OAUTHBEARER'
        token: string | CredentialProvider
        oauthBearerExtensions?: SASLOptions['oauthBearerExtensions']
      }
    | {
        mechanism: KafkaSASLMechanism
        authenticate: SASLCustomAuthenticator
        username?: string | CredentialProvider
        password?: string | CredentialProvider
        token?: string | CredentialProvider
      }
  )

/** PEM files read once at start-up, in place of the matching text. A value and its file are never both set. */
export interface KafkaTLSFiles {
  caFile?: string
  certFile?: string
  keyFile?: string
}

/**
 * TLS settings a configuration block can carry. Node's other options, such as `rejectUnauthorized`, are taken from code
 * only, through `k.tls(...)`.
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
  sasl?: SASLOptions
  tls?: ConnectionOptions
  tlsServerName?: string | boolean
}

/**
 * Holds the library's connection options, so that printing the resolved configuration shows no password, token, key or
 * passphrase.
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
 * Keeps only the fields {@link KafkaTLSConfig} names, so that no configuration block can turn certificate checks off.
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
 * Builds the library's connection options, reading each PEM file once, with no password, token, key or passphrase left
 * in them as text.
 *
 * @throws ErrKafkaInvalidTLS when a value and its file are both set, a file cannot be read, or the key cannot be
 *   loaded.
 */
export function resolveConnection(options: {
  sasl?: KafkaSASLOptions
  tls?: boolean | KafkaTLSOptions
  tlsServerName?: string | boolean
}): KafkaConnection {
  const connection: KafkaConnectionOptions = {}

  if (options.sasl !== undefined) {
    connection.sasl = resolveSASL(options.sasl)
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

function resolveSASL(options: KafkaSASLOptions): NonNullable<KafkaConnectionOptions['sasl']> {
  // Read as the library's type, which has every field. Only those are copied, so an unknown key stops here.
  const {
    mechanism,
    username,
    password,
    token,
    oauthBearerExtensions,
    authenticate,
    authBytesValidator,
    reauthFraction,
    reauthLeadTime,
    lazyReauthentication,
  }: SASLOptions = options
  const sasl: SASLOptions = { mechanism }

  if (username !== undefined) {
    sasl.username = username
  }
  if (password !== undefined) {
    sasl.password = typeof password === 'string' ? () => password : password
  }
  if (token !== undefined) {
    sasl.token = typeof token === 'string' ? () => token : token
  }
  if (oauthBearerExtensions !== undefined) {
    sasl.oauthBearerExtensions = oauthBearerExtensions
  }
  if (authenticate !== undefined) {
    sasl.authenticate = guardAuthenticator(authenticate)
  }
  if (authBytesValidator !== undefined) {
    sasl.authBytesValidator = guardValidator(authBytesValidator)
  } else if (mechanism === 'OAUTHBEARER') {
    sasl.authBytesValidator = refuseTokenError
  }
  if (reauthFraction !== undefined) {
    sasl.reauthFraction = reauthFraction
  }
  if (reauthLeadTime !== undefined) {
    sasl.reauthLeadTime = Math.ceil(reauthLeadTime)
  }
  if (lazyReauthentication !== undefined) {
    sasl.lazyReauthentication = lazyReauthentication
  }

  return sasl
}

// The library calls the application's function where nothing catches what it throws, or what an async one rejects with.
function reportThrown(what: string, callback: (error: Error) => void, run: () => void): void {
  const attempt = async (): Promise<void> => run()
  attempt().catch((thrown: unknown) => {
    // Kept as it is, an Error or not: turning it into one can throw, and the library would get no answer.
    callback(new AuthenticationError(`The ${what} threw an error.`, { cause: thrown as Error }))
  })
}

function guardAuthenticator(authenticate: SASLCustomAuthenticator): SASLCustomAuthenticator {
  return (mechanism, connection, api, username, password, token, callback) =>
    reportThrown(`SASL/${mechanism} authenticator`, callback, () =>
      authenticate(mechanism, connection, api, username, password, token, callback),
    )
}

function guardValidator(
  validate: NonNullable<SASLOptions['authBytesValidator']>,
): NonNullable<SASLOptions['authBytesValidator']> {
  return (authBytes, callback) => reportThrown('SASL authBytesValidator', callback, () => validate(authBytes, callback))
}

// RFC 7628 § 3.2.2: a broker answers a token it refuses with an error in JSON, and one it accepts with nothing.
function refuseTokenError(authBytes: Buffer, callback: CallbackWithPromise<Buffer>): void {
  if (authBytes.length === 0) {
    callback(null, authBytes)
    return
  }
  // Only a status RFC 6750 defines: the rest is the broker's own text, which could repeat the token.
  const status = /"status"\s*:\s*"(invalid_request|invalid_token|insufficient_scope)"/.exec(
    authBytes.toString('utf8'),
  )?.[1]
  callback(new AuthenticationError(`The broker refused the token: ${status ?? 'no known status'}.`))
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
