import { Server as HTTPServer } from 'node:http'
import { Server as HTTPSServer } from 'node:https'
import { Server as NetServer } from 'node:net'
import { Server as TLSServer } from 'node:tls'

import { ErrConfiguration } from '@caffeinejs/http'
import { Day, Millisecond, Second } from '@caffeinejs/std/duration'
import { testTLS } from '@caffeinejs/testing/tls'
import { describe, expect, it, vi } from 'vitest'

import { resolveNodeServerSettings } from './settings.js'

const { key, cert } = testTLS()

const noop = (): void => undefined

describe('resolveNodeServerSettings', () => {
  it.each([
    [
      { fetchWaitUntil: () => undefined },
      'Cannot build the server: "fetchWaitUntil" is not a setting of the Node application',
    ],
    [{ listen: 3000 }, 'Cannot set listen: it must be an object of node:net options, not a number'],
    [{ http: [] }, 'Cannot set http: it must be an object of node:http options, not an array'],
    [{ https: 'tls' }, 'Cannot set https: it must be an object of node:https options, not a string'],
    [{ http2: 'yes' }, 'Cannot set http2: it must be true, false or an object of node:http2 options, not a string'],
    [{ http: {}, http2: true }, 'Cannot use the http section with http2: an HTTP/2 server takes no node:http options'],
    [
      { http2: { allowHTTP1: true } },
      'Cannot set http2.allowHTTP1 without https: only an HTTP/2 server over TLS falls back to HTTP/1.1',
    ],
  ])('refuses %j', (settings, message) => {
    expect(() => resolveNodeServerSettings(settings)).toThrow(ErrConfiguration)
    expect(() => resolveNodeServerSettings(settings)).toThrow(message)
  })

  // A key handed over as PEM text in place of the section must never reach a message, and so a log.
  it('refuses an https section that is not an object without printing it', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----'

    expect(() => resolveNodeServerSettings({ https: pem })).toThrow(ErrConfiguration)
    expect(() => resolveNodeServerSettings({ https: pem })).not.toThrow(/secret/)
  })

  it('refuses a section it does not know', () => {
    expect(() => resolveNodeServerSettings({ factory: {} })).toThrow(
      'Cannot build the server: "factory" is not a setting of the Node application',
    )
  })

  it('refuses a trustProxy hop count and takes a list of addresses', () => {
    expect(() => resolveNodeServerSettings({ trustProxy: 1 })).toThrow('a hop count cannot tell a proxy from a client')
    expect(resolveNodeServerSettings({ trustProxy: 'loopback' }).engine.trustProxy?.('127.0.0.1')).toBe(true)
  })

  it('names the Node application and its sections when refusing an unknown setting', () => {
    expect(() => resolveNodeServerSettings({ port: 3000 })).toThrow(
      'Return only handlerTimeout, matcher, constraints, trustProxy, requestIDHeader, bodyLimit, schemaCompiler, listen, http, https, http2, sendTimeout',
    )
  })

  it('waits 20 seconds on a client that takes none of a streamed answer', () => {
    expect(resolveNodeServerSettings({}).sendTimeout).toBe(20 * Second)
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, '20s', 30 * Day])('refuses a sendTimeout of %s', value => {
    const resolve = () => resolveNodeServerSettings({ sendTimeout: value })

    expect(resolve).toThrow(ErrConfiguration)
    expect(resolve).toThrow(`Cannot set sendTimeout to "${String(value)}"`)
  })

  it('takes a sendTimeout of 1 millisecond', () => {
    expect(resolveNodeServerSettings({ sendTimeout: 1 * Millisecond }).sendTimeout).toBe(1 * Millisecond)
  })

  it('builds an HTTP/1.1 server kept alive for 72 seconds', () => {
    const server = resolveNodeServerSettings({}).createServer(noop)

    expect(server).toBeInstanceOf(HTTPServer)
    expect((server as HTTPServer).keepAliveTimeout).toBe(72 * Second)
  })

  it('keeps the keep-alive the http section sets', () => {
    const server = resolveNodeServerSettings({ http: { keepAliveTimeout: 1 * Second } }).createServer(noop)

    expect((server as HTTPServer).keepAliveTimeout).toBe(1 * Second)
  })

  it('builds an HTTPS server from the https section', () => {
    expect(resolveNodeServerSettings({ https: { key, cert } }).createServer(noop)).toBeInstanceOf(HTTPSServer)
  })

  it('builds a cleartext HTTP/2 server under http2', () => {
    const server = resolveNodeServerSettings({ http2: true }).createServer(noop)

    expect(server).toBeInstanceOf(NetServer)
    expect(server).not.toBeInstanceOf(HTTPServer)
    expect(server).not.toBeInstanceOf(TLSServer)
  })

  // Turning the fallback off asks for nothing a cleartext server lacks, as a shared configuration may write it.
  it('builds a cleartext HTTP/2 server with allowHTTP1 turned off', () => {
    const server = resolveNodeServerSettings({ http2: { allowHTTP1: false } }).createServer(noop)

    expect(server).toBeInstanceOf(NetServer)
    expect(server).not.toBeInstanceOf(TLSServer)
  })

  it('builds an HTTP/2 server over TLS under http2 and https', () => {
    const server = resolveNodeServerSettings({ https: { key, cert }, http2: true }).createServer(noop)

    expect(server).toBeInstanceOf(TLSServer)
    expect(server).not.toBeInstanceOf(HTTPSServer)
  })

  // Node sets none, so an abandoned session would hold its socket for good.
  it('closes an HTTP/2 session idle for 72 seconds', () => {
    const server = resolveNodeServerSettings({ http2: true }).createServer(noop)
    let seen: number | undefined
    const session = {
      setTimeout(ms: number, fn: () => void) {
        seen = ms
        fn()
      },
      close: vi.fn(),
    }

    server.emit('session', session)

    expect(seen).toBe(72 * Second)
    expect(session.close).toHaveBeenCalledTimes(1)
  })
})
