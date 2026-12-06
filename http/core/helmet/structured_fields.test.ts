import { describe, expect, it } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { permissionsPolicyValue, reportingEndpointsValue } from './structured_fields.js'

const WHERE = 'build helmet()'

function refusalOf(write: () => string): ErrConfiguration {
  try {
    write()
  } catch (err) {
    expect(err).toBeInstanceOf(ErrConfiguration)
    return err as ErrConfiguration
  }
  throw new Error('the value was accepted')
}

describe('permissionsPolicyValue', () => {
  it('writes an RFC 8941 dictionary: none, every origin, self and canonical origins, dash-case names', () => {
    const value = permissionsPolicyValue(
      {
        camera: [],
        geolocation: ['self', 'https://Maps.Example:443'],
        fullscreen: ['*'],
        clipboardWrite: ['self'],
      },
      WHERE,
    )

    expect(value).toBe('camera=(), geolocation=(self "https://maps.example"), fullscreen=*, clipboard-write=(self)')
  })

  it.each<[string, Record<string, unknown>, string]>([
    ['an empty policy', {}, '"permissionsPolicy" is empty'],
    ["a quoted 'self'", { camera: ["'self'"] }, `feature "camera" names "'self'"`],
    ['"*" beside another origin', { camera: ['*', 'self'] }, 'feature "camera" names "*" beside other origins'],
    [
      'a URL that is not an origin',
      { camera: ['https://a.example/path'] },
      'an item of feature "camera" is not an origin',
    ],
    ['a feature name with a space', { 'bad name': [] }, '"bad name" is not a Permissions-Policy feature name'],
    [
      'one feature in both spellings',
      { clipboardWrite: [], 'clipboard-write': [] },
      'feature "clipboard-write" is written twice',
    ],
    ['an allowlist that is not a list', { camera: 'self' }, 'feature "camera" must be a list of origins'],
  ])('refuses %s', (_, config, reason) => {
    const err = refusalOf(() => permissionsPolicyValue(config as never, WHERE))

    expect(err.message).toContain(`Cannot ${WHERE}: ${reason}`)
  })
})

describe('permissionsPolicyValue, from origins a URL parser lets through', () => {
  it('escapes a quote the host of an origin carries, so the rest of the policy stands', () => {
    const value = permissionsPolicyValue({ camera: [], geolocation: ['https://a%22b.example'] }, WHERE)

    expect(value).toBe('camera=(), geolocation=("https://a\\"b.example")')
  })

  it('leaves the credentials of a refused origin out of the message', () => {
    const err = refusalOf(() => permissionsPolicyValue({ camera: ['https://user:secret@a.example'] }, WHERE))

    expect(err.message).toContain('feature "camera"')
    expect(err.message).not.toContain('secret')
  })
})

describe('reportingEndpointsValue', () => {
  it('writes an RFC 8941 dictionary of strings, for https, loopback http and this server', () => {
    const value = reportingEndpointsValue(
      { csp: 'https://r.example/csp', local: 'http://localhost:8080/r', default: '/reports' },
      WHERE,
    )

    expect(value).toBe('csp="https://r.example/csp", local="http://localhost:8080/r", default="/reports"')
  })

  it('takes every IPv4 loopback address for an http endpoint', () => {
    expect(reportingEndpointsValue({ local: 'http://127.0.0.2/r' }, WHERE)).toBe('local="http://127.0.0.2/r"')
  })

  it('escapes a quote and a backslash in a URL', () => {
    expect(reportingEndpointsValue({ csp: '/r?q="x"\\' }, WHERE)).toBe('csp="/r?q=\\"x\\"\\\\"')
  })

  it.each<[string, Record<string, unknown>, string]>([
    ['an empty list', {}, '"reportingEndpoints" is empty'],
    ['a name with an upper-case letter', { cspEndpoint: '/r' }, '"cspEndpoint" is not a reporting endpoint name'],
    ['a relative URL', { csp: 'reports' }, 'reporting endpoint "csp" must be'],
    ['a protocol-relative URL', { csp: '//evil.example' }, 'reporting endpoint "csp" must be'],
    ['a path a URL parser reads as another host', { csp: '/\\evil.example' }, 'reporting endpoint "csp" must be'],
    ['an http URL off the loopback host', { csp: 'http://evil.example/r' }, 'reporting endpoint "csp" must be'],
    ['an http URL just off the loopback range', { csp: 'http://128.0.0.1/r' }, 'reporting endpoint "csp" must be'],
    ['another scheme', { csp: 'ftp://a.example' }, 'reporting endpoint "csp" must be'],
    ['a URL that breaks the header line', { csp: 'https://a.example/\n' }, 'reporting endpoint "csp" must be'],
  ])('refuses %s', (_, config, reason) => {
    const err = refusalOf(() => reportingEndpointsValue(config as never, WHERE))

    expect(err.message).toContain(`Cannot ${WHERE}: ${reason}`)
  })
})
