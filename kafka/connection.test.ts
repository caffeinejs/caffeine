import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecureContext } from 'node:tls'
import { inspect } from 'node:util'

import { testTLS } from '@caffeinejs/testing/tls'
import { describe, expect, it, type TestContext } from 'vitest'

import { resolveConnection, tlsFromConfig } from './connection.js'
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
