import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { type AddressInfo, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'node:querystring'
import { createSecureContext } from 'node:tls'
import { inspect } from 'node:util'

import { Millisecond } from '@caffeinejs/std/duration'
import { testTLS } from '@caffeinejs/testing/tls'
import {
  Admin,
  AuthenticationError,
  ConnectionPool,
  findErrorBy,
  SaslAuthenticateId,
  type SASLCustomAuthenticator,
  SaslHandshakeId,
  type SASLOptions,
  Writer,
} from '@platformatic/kafka'
import { describe, expect, it, type TestContext } from 'vitest'

import { type KafkaSASLOptions, resolveConnection, tlsFromConfig } from './connection.js'
import { ErrKafkaInvalidTLS } from './errors.js'

// Markers stand in for the CA and certificate, which the module reads and passes on. The key is a real one: it is
// loaded into a secure context, not passed on as text.
const CA = '-----BEGIN TEST CA-----'
const CERT = '-----BEGIN TEST CERT-----'
const PASSPHRASE = 'connection-test-passphrase'
const KEY = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: PASSPHRASE },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey
const KEY_BODY = KEY.split('\n')[1]!

async function pemFiles({ onTestFinished }: TestContext): Promise<{ ca: string; cert: string; key: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'kafka-tls-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const files = { ca: join(dir, 'ca.pem'), cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') }
  await Promise.all([writeFile(files.ca, CA), writeFile(files.cert, CERT), writeFile(files.key, KEY)])
  return files
}

function refusal(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

type Validator = NonNullable<SASLOptions['authBytesValidator']>

const TOKEN = 'connection-test-token'
const NOT_EMPTY = Buffer.from('{"status":"invalid_token"}')

function saslFor(options: KafkaSASLOptions): SASLOptions {
  return resolveConnection({ sasl: options }).options().sasl!
}

// Every call of the callback `run` is given, once it was answered and whatever else was queued ran.
async function answers(run: (callback: never) => void): Promise<unknown[][]> {
  const calls: unknown[][] = []
  await new Promise<void>(resolve => {
    run(((...args: unknown[]) => {
      calls.push(args)
      resolve()
    }) as never)
  })
  await new Promise(resolve => setImmediate(resolve))
  return calls
}

const validate = (sasl: SASLOptions, bytes: Buffer) => answers(callback => sasl.authBytesValidator!(bytes, callback))

const authenticate = (sasl: SASLOptions) =>
  answers(callback => sasl.authenticate!('PLAIN', {} as never, {} as never, 'u', 'p', undefined, callback))

describe('resolveConnection', () => {
  it('keeps the CA and certificate text as given', () => {
    const options = resolveConnection({ tls: { ca: CA, cert: CERT }, tlsServerName: 'kafka' }).options()

    expect(options).toEqual({ tls: { ca: CA, cert: CERT }, tlsServerName: 'kafka' })
  })

  it('keeps the server name beside tls, false included, and leaves it out when unset', () => {
    expect(resolveConnection({ tls: true, tlsServerName: 'kafka.internal' }).options()).toEqual({
      tls: {},
      tlsServerName: 'kafka.internal',
    })
    expect(resolveConnection({ tls: true, tlsServerName: false }).options()).toEqual({ tls: {}, tlsServerName: false })
    expect(Object.keys(resolveConnection({ tls: true }).options())).toEqual(['tls'])
  })

  it('reads caFile and certFile', async context => {
    const files = await pemFiles(context)

    const { tls } = resolveConnection({ tls: { caFile: files.ca, certFile: files.cert } }).options()

    expect(tls).toEqual({ ca: CA, cert: CERT })
  })

  it('loads the key and its passphrase into a secure context, so no secret stays as text', () => {
    const { tls } = resolveConnection({ tls: { key: KEY, passphrase: PASSPHRASE } }).options()

    expect(tls?.secureContext).toBeDefined()
    expect(tls?.key).toBe(undefined)
    expect(tls?.passphrase).toBe(undefined)
    const printed = inspect(tls, { customInspect: false, showHidden: true, depth: Infinity })
    expect(printed).not.toContain(KEY_BODY)
    expect(printed).not.toContain(PASSPHRASE)
  })

  it('drops the credentials beside a secure context given in code, which Node would not read anyway', () => {
    const secureContext = createSecureContext({ key: KEY, passphrase: PASSPHRASE })

    const { tls, tlsServerName } = resolveConnection({
      tls: { secureContext, key: KEY, passphrase: PASSPHRASE, pfx: Buffer.from('pfx'), cert: CERT, ca: CA },
      tlsServerName: 'kafka',
    }).options()

    expect(tls).toEqual({ secureContext })
    expect(tlsServerName).toBe('kafka')
    expect(tls?.secureContext).toBe(secureContext)
  })

  it('keeps no certificate text beside the secure context it builds, since a PEM bundle can hold the key', async ({
    onTestFinished,
  }) => {
    // One PEM bundle, the key and the certificate, named as both keyFile and certFile.
    const { key, cert } = testTLS()
    const dir = await mkdtemp(join(tmpdir(), 'kafka-tls-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const bundle = join(dir, 'bundle.pem')
    await writeFile(bundle, `${key}\n${cert}`)

    const { tls } = resolveConnection({ tls: { keyFile: bundle, certFile: bundle, ca: CA } }).options()

    expect(Object.keys(tls ?? {})).toEqual(['secureContext'])
    expect(inspect(tls, { customInspect: false, showHidden: true, depth: Infinity })).not.toContain(key.split('\n')[1]!)
  })

  it('reads keyFile into the secure context', async context => {
    const files = await pemFiles(context)

    const { tls } = resolveConnection({ tls: { keyFile: files.key, passphrase: PASSPHRASE } }).options()

    expect(tls?.secureContext).toBeDefined()
    expect(tls?.key).toBe(undefined)
    // The key really is parsed: the same file with the wrong passphrase cannot be loaded.
    const error = refusal(() => resolveConnection({ tls: { keyFile: files.key, passphrase: 'wrong-passphrase' } }))
    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_TLS' })
  })

  it('refuses a key its passphrase does not open, naming neither', () => {
    const error = refusal(() => resolveConnection({ tls: { key: KEY, passphrase: 'wrong-passphrase' } }))

    expect(error).toBeInstanceOf(ErrKafkaInvalidTLS)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_TLS' })
    expect((error as Error).message).not.toContain('wrong-passphrase')
    expect((error as Error).message).not.toContain(KEY_BODY)
  })

  it('turns tls true into an empty options object, which the library reads as on', () => {
    expect(resolveConnection({ tls: true }).options()).toEqual({ tls: {} })
  })

  it.each([false, undefined])('leaves tls out when it is %s', tls => {
    expect(resolveConnection({ tls }).options()).toEqual({})
  })

  it.for([
    ['ca', 'caFile'],
    ['cert', 'certFile'],
    ['key', 'keyFile'],
  ] as const)('refuses %s and %s together, which would be ambiguous', async ([value, file], context) => {
    const files = await pemFiles(context)

    const error = refusal(() => resolveConnection({ tls: { [value]: 'inline', [file]: files.ca } }).options())

    expect(error).toBeInstanceOf(ErrKafkaInvalidTLS)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_TLS' })
  })

  it('reports an unreadable file with its path and the cause, never its contents', async context => {
    const files = await pemFiles(context)
    const missing = join(tmpdir(), `kafka-tls-missing-${process.pid}.pem`)

    const error = refusal(() => resolveConnection({ tls: { keyFile: missing, caFile: files.ca } }).options())

    expect(error).toBeInstanceOf(ErrKafkaInvalidTLS)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_TLS', cause: { code: 'ENOENT' } })
    expect((error as Error).message).toContain(missing)
    expect((error as Error).message).not.toContain(CA)
  })

  it('keeps Node options given in code', () => {
    const { tls } = resolveConnection({ tls: { rejectUnauthorized: false, minVersion: 'TLSv1.3' } }).options()

    expect(tls).toEqual({ rejectUnauthorized: false, minVersion: 'TLSv1.3' })
  })

  it('keeps mechanism, username and password only, the password as a function the library calls', () => {
    const sasl = { mechanism: 'SCRAM-SHA-512', username: 'u', password: 'p', extra: 'x' } as const

    const resolved = resolveConnection({ sasl }).options().sasl

    expect(Object.keys(resolved ?? {}).sort()).toEqual(['mechanism', 'password', 'username'])
    expect(resolved).toMatchObject({ mechanism: 'SCRAM-SHA-512', username: 'u' })
    const password = resolved?.password
    expect(typeof password).toBe('function')
    expect((password as () => string)()).toBe('p')
  })

  it('names the SASL mechanism', () => {
    expect(resolveConnection({ sasl: { mechanism: 'PLAIN', username: 'u', password: 'p' } }).mechanism).toBe('PLAIN')
    expect(resolveConnection({}).mechanism).toBe(undefined)
  })

  it('hands a text token to the library as a function, so no secret stays as text', () => {
    const sasl = saslFor({ mechanism: 'OAUTHBEARER', token: TOKEN })

    expect(Object.keys(sasl).sort()).toEqual(['authBytesValidator', 'mechanism', 'token'])
    expect((sasl.token as () => string)()).toBe(TOKEN)
    expect(inspect(sasl, { depth: Infinity, showHidden: true })).not.toContain(TOKEN)
  })

  it('passes credential functions on as they are, for the library to call at each authentication', () => {
    const username = (): string => 'u'
    const password = (): string => 'p'
    const token = (): string => TOKEN

    const plain = saslFor({ mechanism: 'PLAIN', username, password })
    const bearer = saslFor({ mechanism: 'OAUTHBEARER', token })

    expect(plain.username).toBe(username)
    expect(plain.password).toBe(password)
    expect(bearer.token).toBe(token)
  })

  it('keeps the extensions and the re-authentication settings, with the lead time in whole milliseconds', () => {
    const oauthBearerExtensions = { traceId: 't-1' }

    const sasl = saslFor({
      mechanism: 'OAUTHBEARER',
      token: TOKEN,
      oauthBearerExtensions,
      reauthFraction: 0.5,
      reauthLeadTime: 1500.2 * Millisecond,
      lazyReauthentication: false,
    })

    expect(sasl.oauthBearerExtensions).toBe(oauthBearerExtensions)
    expect(sasl.reauthFraction).toBe(0.5)
    expect(sasl.reauthLeadTime).toBe(1501)
    expect(sasl.lazyReauthentication).toBe(false)
  })

  it('accepts an empty answer to a token, as a broker that accepts it sends', async () => {
    const empty = Buffer.alloc(0)

    const calls = await validate(saslFor({ mechanism: 'OAUTHBEARER', token: TOKEN }), empty)

    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe(null)
    expect(calls[0]![1]).toBe(empty)
  })

  it.each(['invalid_token', 'insufficient_scope'])('refuses a token the broker answers with %s', async status => {
    const calls = await validate(
      saslFor({ mechanism: 'OAUTHBEARER', token: TOKEN }),
      Buffer.from(`{"status":"${status}"}`),
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBeInstanceOf(AuthenticationError)
    expect(calls[0]![0]).toMatchObject({ code: 'PLT_KFK_AUTHENTICATION' })
  })

  it('keeps the token out of the refusal, whatever the broker answers', async () => {
    const answer = Buffer.from(`{"status":"${TOKEN}","detail":"${TOKEN}"}`)

    const calls = await validate(saslFor({ mechanism: 'OAUTHBEARER', token: TOKEN }), answer)

    expect(calls[0]![0]).toBeInstanceOf(AuthenticationError)
    expect(inspect(calls[0]![0], { depth: Infinity, showHidden: true })).not.toContain(TOKEN)
  })

  it('lets an authBytesValidator of the application replace the check for a refused token', async () => {
    const accepted = Buffer.from('accepted')
    const authBytesValidator: Validator = (_bytes, callback) => callback(null, accepted)

    const calls = await validate(saslFor({ mechanism: 'OAUTHBEARER', token: TOKEN, authBytesValidator }), NOT_EMPTY)

    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe(null)
    expect(calls[0]![1]).toBe(accepted)
  })

  it.for(['PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512'] as const)('sets no authBytesValidator for %s', mechanism => {
    expect(saslFor({ mechanism, username: 'u', password: 'p' }).authBytesValidator).toBe(undefined)
  })

  const failure = new Error('the Kerberos server is down')
  const failures = [
    [
      'throws',
      (): never => {
        throw failure
      },
    ],
    ['rejects', (): Promise<never> => Promise.reject(failure)],
  ] as const

  it.for(failures)('fails the connection when authenticate %s, keeping what it threw', async ([, fail]) => {
    const calls = await authenticate(saslFor({ mechanism: 'GSSAPI', authenticate: fail }))

    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBeInstanceOf(AuthenticationError)
    expect((calls[0]![0] as Error).cause).toBe(failure)
  })

  it.for(failures)('fails the connection when authBytesValidator %s, keeping what it threw', async ([, fail]) => {
    const calls = await validate(
      saslFor({ mechanism: 'OAUTHBEARER', token: TOKEN, authBytesValidator: fail }),
      NOT_EMPTY,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBeInstanceOf(AuthenticationError)
    expect((calls[0]![0] as Error).cause).toBe(failure)
  })

  it.for([
    ['a string', 'no ticket'],
    ['a parsed answer, which has no text form', parse('error=invalid_grant')],
  ] as const)('fails the connection when authenticate rejects with %s, keeping it', async ([, thrown]) => {
    const calls = await authenticate(saslFor({ mechanism: 'GSSAPI', authenticate: () => Promise.reject(thrown) }))

    expect(calls[0]![0]).toBeInstanceOf(AuthenticationError)
    expect((calls[0]![0] as Error).cause).toBe(thrown)
  })

  it('hands authenticate what the library called it with, and its answer to the library', async () => {
    const response = { authBytes: Buffer.alloc(0) }
    const received: unknown[][] = []
    const own: SASLCustomAuthenticator = (...args) => {
      received.push(args)
      args[6](null, response as never)
    }
    const given = ['GSSAPI', {}, {}, 'u', 'p', 't'] as const
    let callback: unknown

    const sasl = saslFor({ mechanism: 'GSSAPI', authenticate: own })
    const calls = await answers(library => {
      callback = library
      sasl.authenticate!(...(given as unknown as [never, never, never, string, string, string]), library)
    })

    expect(received).toHaveLength(1)
    for (const [index, value] of [...given, callback].entries()) {
      expect(received[0]![index]).toBe(value)
    }
    expect(calls).toEqual([[null, response]])
  })
})

describe('tlsFromConfig', () => {
  it('drops keys outside the data shape, so a configuration block cannot turn certificate checks off', () => {
    const tls = tlsFromConfig({ ca: CA, rejectUnauthorized: false } as never)

    expect(tls).toEqual({ ca: CA })
  })

  it('drops a servername, which is set with tlsServerName', () => {
    const tls = tlsFromConfig({ ca: CA, servername: 'kafka' } as never)

    expect(tls).toEqual({ ca: CA })
  })

  it.each([true, false, undefined])('returns %s as given', tls => {
    expect(tlsFromConfig(tls)).toBe(tls)
  })
})

// The API key of ApiVersions, which the library does not export.
const API_VERSIONS = 18

// A broker that takes any handshake, and answers each SaslAuthenticate with `authBytes`.
async function saslBroker({ onTestFinished }: Pick<TestContext, 'onTestFinished'>, authBytes: Buffer) {
  const respond = (request: Buffer): Buffer => {
    const response = Writer.create().appendInt32(request.readInt32BE(4))
    switch (request.readInt16BE(0)) {
      case API_VERSIONS:
        // It lists no API: the client then takes its newest SaslAuthenticate.
        response.appendInt16(0).appendInt8(1).appendInt32(0).appendTaggedFields()
        break
      case SaslHandshakeId:
        response.appendInt16(0).appendInt32(0)
        break
      case SaslAuthenticateId:
        response.appendTaggedFields().appendInt16(0).appendString(null).appendBytes(authBytes)
        response.appendInt64(0n).appendTaggedFields()
        break
    }
    return response.prependLength().buffer
  }

  const sockets: Socket[] = []
  const server = createServer(socket => {
    sockets.push(socket.on('error', () => undefined))
    let received = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk])
      while (received.length >= 4 && received.length >= 4 + received.readInt32BE(0)) {
        const end = 4 + received.readInt32BE(0)
        socket.write(respond(received.subarray(4, end)))
        received = received.subarray(end)
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    for (const socket of sockets) {
      socket.destroy()
    }
    server.close()
  })
  return { host: '127.0.0.1', port: (server.address() as AddressInfo).port }
}

describe('resolveConnection, on a connection of the library', () => {
  const failure = new Error('the Kerberos server is down')

  it.for<[string, KafkaSASLOptions]>([
    ['the broker refuses the token', { mechanism: 'OAUTHBEARER', token: TOKEN }],
    ['authenticate rejects', { mechanism: 'GSSAPI', authenticate: () => Promise.reject(failure) }],
  ])('does not retry the request that opened the connection when %s', async ([, sasl], context) => {
    const broker = await saslBroker(context, NOT_EMPTY)
    const admin = new Admin({
      clientId: 'connection-test',
      bootstrapBrokers: [broker],
      retries: 2,
      retryDelay: 1 * Millisecond,
      ...resolveConnection({ sasl }).options(),
    })
    context.onTestFinished(() => admin.close())
    let failed = 0
    admin.on('client:broker:failed', () => failed++)

    const error = await admin.metadata({ topics: [] }).catch((reason: unknown) => reason)

    expect(findErrorBy(error as Error, 'code', 'PLT_KFK_AUTHENTICATION')).not.toBe(null)
    expect(failed).toBe(1)
  })

  it('closes a connection already open when its authenticate rejects after it answered', async context => {
    const broker = await saslBroker(context, Buffer.alloc(0))
    const answered = Promise.withResolvers<void>()
    const { sasl } = resolveConnection({
      sasl: {
        mechanism: 'GSSAPI',
        authenticate: async (_mechanism, connection, api, _username, _password, _token, callback) => {
          api(connection, Buffer.from('ticket'), callback)
          await answered.promise
          throw failure
        },
      },
    }).options()
    const pool = new ConnectionPool('connection-test', { sasl })
    context.onTestFinished(() => pool.close())
    const connection = await pool.get(broker)
    const reported = new Promise<Error>(resolve => connection.once('error', resolve))
    const closed = new Promise<void>(resolve => connection.once('close', () => resolve()))

    answered.resolve()

    expect(findErrorBy(await reported, 'message', failure.message)).toBe(failure)
    await closed
    expect(pool.has(broker)).toBe(false)
  })
})
