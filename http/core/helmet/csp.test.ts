import { describe, expect, it } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import {
  contentSecurityPolicyValue,
  defaultCSPDirectives,
  mergeContentSecurityPolicy,
  resolveContentSecurityPolicy,
  type ContentSecurityPolicyConfig,
} from './csp.js'

const WHERE = 'build helmet()'

const DEFAULT_CSP =
  "default-src 'self'; base-uri 'self'; font-src 'self' https: data:; form-action 'self'; frame-ancestors 'self'; " +
  "img-src 'self' data:; object-src 'none'; script-src 'self'; script-src-attr 'none'; " +
  "style-src 'self' https: 'unsafe-inline'; upgrade-insecure-requests"

const resolve = (config: ContentSecurityPolicyConfig | true) => resolveContentSecurityPolicy(config, WHERE)

// What a refusal throws: an `ErrConfiguration` whose message names what was wrong.
function refusalOf(config: unknown): ErrConfiguration {
  try {
    resolve(config as ContentSecurityPolicyConfig)
  } catch (err) {
    expect(err).toBeInstanceOf(ErrConfiguration)
    return err as ErrConfiguration
  }
  throw new Error('the policy was accepted')
}

describe('resolveContentSecurityPolicy', () => {
  it("writes helmet's default directives, in its order, when nothing is set", () => {
    expect(resolve(true).value).toBe(DEFAULT_CSP)
    expect(resolve({}).value).toBe(DEFAULT_CSP)
    expect(resolve(true).name).toBe('content-security-policy')
  })

  it('replaces a default directive in place, whichever spelling names it', () => {
    const { value } = resolve({ directives: { scriptSrc: ["'self'", 'https://cdn.example'] } })

    expect(value).toBe(DEFAULT_CSP.replace("script-src 'self';", "script-src 'self' https://cdn.example;"))
  })

  it('appends a directive the defaults do not have, last', () => {
    expect(resolve({ directives: { 'worker-src': ["'self'"] } }).value).toBe(`${DEFAULT_CSP}; worker-src 'self'`)
  })

  it('drops a default directive set to null', () => {
    expect(resolve({ directives: { objectSrc: null } }).value).toBe(DEFAULT_CSP.replace(" object-src 'none';", ''))
  })

  it('keeps only what is written without the defaults', () => {
    expect(resolve({ useDefaults: false, directives: { defaultSrc: ["'none'"] } }).value).toBe("default-src 'none'")
  })

  it('writes a directive with no sources as its name alone', () => {
    const { value } = resolve({ useDefaults: false, directives: { defaultSrc: ["'self'"], sandbox: [] } })

    expect(value).toBe("default-src 'self'; sandbox")
  })

  it('writes the directives whose values are no source lists as their grammars allow', () => {
    const { value } = resolve({
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        reportTo: ['self'],
        requireTrustedTypesFor: ["'script'"],
        trustedTypes: ['default', "'allow-duplicates'"],
        sandbox: ['allow-scripts'],
        webrtc: ["'block'"],
      },
    })

    expect(value).toBe(
      "default-src 'self'; report-to self; require-trusted-types-for 'script'; " +
        "trusted-types default 'allow-duplicates'; sandbox allow-scripts; webrtc 'block'",
    )
  })

  it('takes the keywords of the directives with grammars of their own in any case', () => {
    const { value } = resolve({
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        sandbox: ['ALLOW-SCRIPTS', 'allow-forms'],
        webrtc: ["'ALLOW'"],
        requireTrustedTypesFor: ["'script'", "'SCRIPT'"],
        trustedTypes: ["'ALLOW-DUPLICATES'", 'default'],
      },
    })

    expect(value).toBe(
      "default-src 'self'; sandbox ALLOW-SCRIPTS allow-forms; webrtc 'ALLOW'; " +
        "require-trusted-types-for 'script' 'SCRIPT'; trusted-types 'ALLOW-DUPLICATES' default",
    )
  })

  it('leaves a fixed nonce out of the message that refuses it', () => {
    const err = refusalOf({ directives: { scriptSrc: ["'nonce-s3cr3t'"] } })

    expect(err.message).not.toContain('s3cr3t')
  })

  it('takes a nonce directive named in camelCase', () => {
    const csp = resolve({ nonceDirectives: ['scriptSrc'] })

    expect(contentSecurityPolicyValue(csp, 'abc')).toContain("script-src 'self' 'nonce-abc'")
  })

  it('names the report-only header when the policy only reports', () => {
    expect(resolve({ reportOnly: true }).name).toBe('content-security-policy-report-only')
  })

  describe('refuses a policy a browser would read otherwise than written', () => {
    it.each<[string, unknown, string]>([
      ['an unknown member', { foo: true }, '"foo" is not a Content-Security-Policy setting'],
      [
        'a quoted nonce written into the policy',
        { directives: { scriptSrc: ["'nonce-abc'"] } },
        'a source of directive "script-src" is a fixed nonce, the same on every answer',
      ],
      [
        "'NONE' beside another source",
        { directives: { imgSrc: ["'NONE'", "'self'"] } },
        `directive "img-src" names "'none'" beside other sources`,
      ],
      [
        "a nonce on a directive that is 'NONE'",
        { directives: { scriptSrc: ["'NONE'"] }, nonceDirectives: ['script-src'] },
        `whose only source is "'none'"`,
      ],
      [
        'an upper-case unquoted keyword',
        { directives: { scriptSrc: ['SELF'] } },
        `"SELF" in directive "script-src" is a keyword`,
      ],
      [
        'two reporting endpoints',
        { directives: { reportTo: ['a', 'b'] } },
        'directive "report-to" names one reporting endpoint',
      ],
      [
        'a reporting endpoint that is not a token',
        { directives: { reportTo: ['"a"'] } },
        'directive "report-to" names one reporting endpoint',
      ],
      [
        'an unquoted Trusted Types sink',
        { directives: { requireTrustedTypesFor: ['script'] } },
        `directive "require-trusted-types-for" takes "'script'"`,
      ],
      [
        'a value on a directive that takes none',
        { directives: { upgradeInsecureRequests: ['x'] } },
        'directive "upgrade-insecure-requests" takes no value',
      ],
      [
        'a sandbox flag that is not one',
        { directives: { sandbox: ['scripts'] } },
        'directive "sandbox" has "scripts", which is not a sandbox flag',
      ],
      [
        'a misspelled sandbox flag',
        { directives: { sandbox: ['allow-scritps'] } },
        'directive "sandbox" has "allow-scritps", which is not a sandbox flag',
      ],
      [
        'a WebRTC value that is not one',
        { directives: { webrtc: ['allow'] } },
        `directive "webrtc" takes "'allow'" or "'block'"`,
      ],
      ['a useDefaults that is not a boolean', { useDefaults: 'yes' }, '"useDefaults" must be true or false'],
      ['a reportOnly that is not a boolean', { reportOnly: 1 }, '"reportOnly" must be true or false'],
      ['directives that are not an object', { directives: [] }, '"directives" must be an object'],
      ['a directive given a string', { directives: { scriptSrc: "'self'" } }, 'directive "script-src" must be a list'],
      [
        'a key that is not a directive name',
        { directives: { 'Script-src': [] } },
        '"Script-src" is not a Content-Security-Policy directive name',
      ],
      [
        'an unknown directive',
        { directives: { scriptsrc: ["'self'"] } },
        '"scriptsrc" is not a Content-Security-Policy directive',
      ],
      [
        'one directive in both spellings',
        { directives: { scriptSrc: ["'self'"], 'script-src': ["'self'"] } },
        'directive "script-src" is written twice',
      ],
      ['an empty source', { directives: { scriptSrc: [''] } }, '"" in directive "script-src" is not one source'],
      [
        'a source that starts another directive',
        { directives: { scriptSrc: ['https://a.example; script-src *'] } },
        'is not one source',
      ],
      [
        'a source that starts another policy',
        { directives: { scriptSrc: ['https://a.example,x'] } },
        '"https://a.example,x" in directive "script-src" is not one source',
      ],
      ['a source that breaks the header line', { directives: { scriptSrc: ['x\r\ny'] } }, 'is not one source'],
      ['an unquoted keyword', { directives: { scriptSrc: ['self'] } }, `"self" in directive "script-src" is a keyword`],
      [
        'an unquoted nonce',
        { directives: { scriptSrc: ['nonce-abc'] } },
        `"nonce-abc" in directive "script-src" is a keyword`,
      ],
      [
        "'none' beside another source",
        { directives: { scriptSrc: ["'none'", "'self'"] } },
        `directive "script-src" names "'none'" beside other sources`,
      ],
      ['default-src dropped', { directives: { defaultSrc: null } }, 'has no "default-src"'],
      [
        'no default-src without the defaults',
        { useDefaults: false, directives: { scriptSrc: ["'self'"] } },
        'has no "default-src"',
      ],
      ['nonceDirectives that is not a list', { nonceDirectives: 'script-src' }, '"nonceDirectives" must be a list'],
      [
        'a nonce on a directive that cannot carry one',
        { nonceDirectives: ['img-src'] },
        '"img-src" cannot carry a nonce',
      ],
      [
        'a nonce directive named twice',
        { nonceDirectives: ['script-src', 'script-src'] },
        '"script-src" is named twice',
      ],
      [
        'a nonce on a directive the policy does not have',
        { nonceDirectives: ['style-src-elem'] },
        'names "style-src-elem", which the policy does not have',
      ],
      [
        "a nonce on a directive that is 'none'",
        { directives: { scriptSrc: ["'none'"] }, nonceDirectives: ['script-src'] },
        `whose only source is "'none'"`,
      ],
    ])('%s', (_, config, reason) => {
      const err = refusalOf(config)

      expect(err.message).toContain('Cannot build helmet(): ')
      expect(err.message).toContain(reason)
    })
  })
})

describe('contentSecurityPolicyValue', () => {
  const csp = resolve({ nonceDirectives: ['script-src', 'style-src'] })

  it('adds the nonce to each nonce directive, and nowhere else', () => {
    const value = contentSecurityPolicyValue(csp, 'abc')

    expect(value).toBe(
      DEFAULT_CSP.replace("script-src 'self';", "script-src 'self' 'nonce-abc';").replace(
        "style-src 'self' https: 'unsafe-inline';",
        "style-src 'self' https: 'unsafe-inline' 'nonce-abc';",
      ),
    )
  })

  it('writes the policy as resolved for a request that took no nonce', () => {
    expect(contentSecurityPolicyValue(csp, undefined)).toBe(csp.value)
    expect(csp.value).toBe(DEFAULT_CSP)
  })
})

describe('defaultCSPDirectives', () => {
  it("gives helmet's default directives, dash-case, in its order", () => {
    const directives = defaultCSPDirectives()

    expect(Object.keys(directives)).toEqual([
      'default-src',
      'base-uri',
      'font-src',
      'form-action',
      'frame-ancestors',
      'img-src',
      'object-src',
      'script-src',
      'script-src-attr',
      'style-src',
      'upgrade-insecure-requests',
    ])
    expect(resolve({ useDefaults: false, directives }).value).toBe(DEFAULT_CSP)
  })

  it('gives a copy each call, which the defaults do not share', () => {
    const first = defaultCSPDirectives()
    first['script-src']!.push('https://x.example')
    delete first['object-src']

    expect(defaultCSPDirectives()['script-src']).toEqual(["'self'"])
    expect(defaultCSPDirectives()['object-src']).toEqual(["'none'"])
    expect(resolve(true).value).toBe(DEFAULT_CSP)
  })
})

describe('mergeContentSecurityPolicy', () => {
  it("overlays a route's policy on the plugin's, member by member and directive by directive", () => {
    const merged = mergeContentSecurityPolicy(
      { reportOnly: true, directives: { scriptSrc: ["'self'"], workerSrc: ["'self'"] } },
      {
        nonceDirectives: ['script-src'],
        directives: { 'script-src': ["'self'", 'https://cdn.example'], workerSrc: null },
      },
    )

    expect(merged).toEqual({
      reportOnly: true,
      nonceDirectives: ['script-src'],
      directives: { 'script-src': ["'self'", 'https://cdn.example'], 'worker-src': null },
    })
  })

  it("takes a route's policy that starts from nothing as it is", () => {
    const over: ContentSecurityPolicyConfig = { useDefaults: false, directives: { defaultSrc: ["'none'"] } }

    expect(resolve(mergeContentSecurityPolicy({ directives: { workerSrc: ["'self'"] } }, over)).value).toBe(
      "default-src 'none'",
    )
  })

  it("reads each member as the resolver does, a getter's included", () => {
    class Plugin {
      get reportOnly(): boolean {
        return true
      }
      get directives() {
        return { workerSrc: ["'self'"] }
      }
    }
    class Route {
      get reportOnly(): boolean {
        return false
      }
    }

    const csp = resolve(mergeContentSecurityPolicy(new Plugin(), new Route()))

    expect(csp.name).toBe('content-security-policy')
    expect(csp.value).toBe(`${DEFAULT_CSP}; worker-src 'self'`)
  })

  it("keeps the plugin's directives when the route's are null", () => {
    const merged = mergeContentSecurityPolicy(
      { directives: { workerSrc: ["'self'"] } },
      { directives: null as never, reportOnly: true },
    )

    expect(merged).toEqual({ reportOnly: true, directives: { workerSrc: ["'self'"] } })
  })

  it("adds a route directive the plugin's policy does not have", () => {
    const merged = mergeContentSecurityPolicy(
      { directives: { workerSrc: ["'self'"] } },
      { directives: { mediaSrc: ["'self'"] } },
    )

    expect(resolve(merged).value).toBe(`${DEFAULT_CSP}; worker-src 'self'; media-src 'self'`)
  })

  it.each([
    ['camelCase first', { scriptSrc: ["'self'"], 'script-src': ["'self'"] }],
    ['dash-case first', { 'script-src': ["'self'"], scriptSrc: ["'self'"] }],
  ])('still refuses one directive written twice in the route, %s', (_, directives) => {
    // The plugin names the directive too: merged under one name, the two spellings would no longer be seen.
    const err = refusalOf(mergeContentSecurityPolicy({ directives: { scriptSrc: ["'self'"] } }, { directives }))

    expect(err.message).toContain('directive "script-src" is written twice')
  })

  it("still refuses a route's directives that are not an object", () => {
    const err = refusalOf(mergeContentSecurityPolicy({ directives: { workerSrc: [] } }, { directives: [] as never }))

    expect(err.message).toContain('"directives" must be an object')
  })
})
