import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { resolveContentSecurityPolicy, SOURCE_LIST_DIRECTIVES } from './csp.js'

const KEYWORDS = [
  'none',
  'self',
  'strict-dynamic',
  'report-sample',
  'inline-speculation-rules',
  'unsafe-inline',
  'unsafe-eval',
  'unsafe-hashes',
  'wasm-unsafe-eval',
]

// The directives whose value is a source list: the others have grammars of their own.
const name = fc.constantFrom(...[...SOURCE_LIST_DIRECTIVES].filter(directive => directive !== 'default-src'))
// A host-like source the policy accepts: not a keyword a browser would read as a host name.
const source = fc
  .stringMatching(/^[a-z0-9][a-z0-9.:/]{0,20}$/)
  .filter(text => !KEYWORDS.includes(text) && !/^(nonce|sha256|sha384|sha512)-/.test(text))
const directives = fc.uniqueArray(fc.tuple(name, fc.array(source, { maxLength: 4 })), {
  selector: ([directive]) => directive,
  maxLength: 8,
})

describe('a Content-Security-Policy', () => {
  it.prop([directives])(
    'writes exactly the directives and sources it was given, in order, on one header line',
    written => {
      const csp = resolveContentSecurityPolicy(
        { useDefaults: false, directives: { 'default-src': ["'self'"], ...Object.fromEntries(written) } },
        'build helmet()',
      )

      expect(csp.value).not.toMatch(/[\r\n\0]/)
      expect(csp.value).toBe(
        ["default-src 'self'", ...written.map(([directive, sources]) => [directive, ...sources].join(' '))].join('; '),
      )
    },
  )

  it.prop([fc.tuple(fc.string(), fc.constantFrom(';', ','), fc.string()).map(parts => parts.join(''))])(
    'refuses a source that would end the directive or the policy',
    text => {
      expect(() => resolveContentSecurityPolicy({ directives: { scriptSrc: [text] } }, 'build helmet()')).toThrow(
        ErrConfiguration,
      )
    },
  )
})
