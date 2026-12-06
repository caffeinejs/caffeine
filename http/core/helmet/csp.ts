import { configurationError } from '../server/error.js'
import { HEADER_NAME } from '../server/settings.js'

/**
 * A directive that can carry the request's nonce: the script and style fetch directives that honor one, named as on
 * the wire or in camelCase.
 */
export type NonceDirective =
  | 'script-src'
  | 'script-src-elem'
  | 'style-src'
  | 'style-src-elem'
  | 'scriptSrc'
  | 'scriptSrcElem'
  | 'styleSrc'
  | 'styleSrcElem'

/** The `Content-Security-Policy` that `helmet()` writes. */
export interface ContentSecurityPolicyConfig {
  /** Starts from the default directives, which {@link directives} adds to and overrides. Defaults to `true`. */
  useDefaults?: boolean
  /**
   * Each directive's value, its name written as on the wire (`script-src`) or in camelCase (`scriptSrc`, the spelling
   * an environment variable folds to). A keyword is quoted, as on the wire: `"'self'"`. `[]` writes the directive
   * alone, such as `upgrade-insecure-requests`; `null` drops a default one. `directives: null` on a route that
   * overlays the plugin's policy keeps the plugin's directives. A nonce is never written here: name the directive in
   * {@link nonceDirectives}, and each request gets its own.
   */
  directives?: Readonly<Record<string, readonly string[] | null>> | null
  /** Writes `Content-Security-Policy-Report-Only` instead: the browser reports what the policy refuses, and allows it. */
  reportOnly?: boolean
  /**
   * The directives that carry `'nonce-…'` on an answer whose request asked for its nonce with `cspNonce(ctx)`. Each
   * must be in the policy.
   */
  nonceDirectives?: readonly NonceDirective[]
}

/** A policy as `helmet()` writes it, resolved at start-up. */
export interface ResolvedContentSecurityPolicy {
  readonly name: 'content-security-policy' | 'content-security-policy-report-only'
  /** The header value without a nonce. */
  readonly value: string
  /** {@link value} split right after each directive that carries a nonce: `[value]` when none does. */
  readonly segments: readonly string[]
  /** Whether the policy has a directive that carries a nonce. */
  readonly hasNonce: boolean
}

/** The directives whose value is a source list: the fetch directives, and the document and navigation ones. */
export const SOURCE_LIST_DIRECTIVES: ReadonlySet<string> = new Set([
  'base-uri',
  'child-src',
  'connect-src',
  'default-src',
  'fenced-frame-src',
  'font-src',
  'form-action',
  'frame-ancestors',
  'frame-src',
  'img-src',
  'manifest-src',
  'media-src',
  'object-src',
  'script-src',
  'script-src-attr',
  'script-src-elem',
  'style-src',
  'style-src-attr',
  'style-src-elem',
  'worker-src',
])

// The directives with a grammar of their own, each checked against it. With the source lists, the CSP Level 3
// directives and the few still honored from before it: a name outside both is a typo.
const OTHER_DIRECTIVES: ReadonlyMap<string, (sources: readonly string[]) => string | undefined> = new Map([
  ['upgrade-insecure-requests', none],
  ['block-all-mixed-content', none],
  [
    'report-to',
    sources =>
      sources.length === 1 && HEADER_NAME.test(sources[0]!) ? undefined : 'names one reporting endpoint, by its name',
  ],
  ['report-uri', sources => (sources.length > 0 ? undefined : 'names at least one URL')],
  [
    'require-trusted-types-for',
    sources =>
      sources.length > 0 && sources.every(source => source.toLowerCase() === "'script'")
        ? undefined
        : `takes "'script'", quoted`,
  ],
  ['trusted-types', trustedTypes],
  ['sandbox', sandbox],
  [
    'webrtc',
    sources =>
      sources.length === 1 && (sources[0]!.toLowerCase() === "'allow'" || sources[0]!.toLowerCase() === "'block'")
        ? undefined
        : `takes "'allow'" or "'block'", quoted`,
  ],
])

// helmet's default directives, in its order.
const DEFAULT_DIRECTIVES: readonly (readonly [name: string, sources: readonly string[]])[] = [
  ['default-src', ["'self'"]],
  ['base-uri', ["'self'"]],
  ['font-src', ["'self'", 'https:', 'data:']],
  ['form-action', ["'self'"]],
  ['frame-ancestors', ["'self'"]],
  ['img-src', ["'self'", 'data:']],
  ['object-src', ["'none'"]],
  ['script-src', ["'self'"]],
  ['script-src-attr', ["'none'"]],
  ['style-src', ["'self'", 'https:', "'unsafe-inline'"]],
  ['upgrade-insecure-requests', []],
]

const MEMBERS: ReadonlySet<string> = new Set(
  Object.keys({
    useDefaults: true,
    directives: true,
    reportOnly: true,
    nonceDirectives: true,
  } satisfies Record<keyof ContentSecurityPolicyConfig, true>),
)
const NONCE_DIRECTIVES: ReadonlySet<string> = new Set(['script-src', 'script-src-elem', 'style-src', 'style-src-elem'])
// Written bare, in any case, each is a host name the browser looks for, not the keyword the author meant.
const KEYWORDS: ReadonlySet<string> = new Set([
  'none',
  'self',
  'strict-dynamic',
  'report-sample',
  'inline-speculation-rules',
  'unsafe-inline',
  'unsafe-eval',
  'unsafe-hashes',
  'wasm-unsafe-eval',
])
const HASH_PREFIXES = ['sha256-', 'sha384-', 'sha512-'] as const
const DIRECTIVE_KEY = /^[a-z][a-zA-Z0-9-]*$/
// A source is one token of a directive's value: visible ASCII but `,` and `;`, which would end the policy or the
// directive and start one the author never wrote.
const SOURCE = /^[\x21-\x2B\x2D-\x3A\x3C-\x7E]+$/
// The sandbox flags HTML defines, and the one browsers add for storage access. A browser ignores any other, so a
// misspelled flag would leave what it names forbidden.
const SANDBOX_FLAGS: ReadonlySet<string> = new Set([
  'allow-downloads',
  'allow-forms',
  'allow-modals',
  'allow-orientation-lock',
  'allow-pointer-lock',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-presentation',
  'allow-same-origin',
  'allow-scripts',
  'allow-storage-access-by-user-activation',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-top-navigation-to-custom-protocols',
])
const TRUSTED_TYPES_POLICY = /^[A-Za-z0-9\-#=_/@.%]+$/

/**
 * Checks a policy and reads it into what `helmet()` writes.
 *
 * @throws ErrConfiguration naming `where`, as `build helmet()` or `serve "GET /x"`, for a policy a browser would read
 * otherwise than written.
 */
export function resolveContentSecurityPolicy(
  config: ContentSecurityPolicyConfig | true,
  where: string,
): ResolvedContentSecurityPolicy {
  const csp: ContentSecurityPolicyConfig = config === true ? {} : config
  for (const key of Object.keys(csp)) {
    if (!MEMBERS.has(key)) {
      throw refusal(
        where,
        `"${key}" is not a Content-Security-Policy setting`,
        'Use useDefaults, directives, reportOnly or nonceDirectives',
      )
    }
  }

  for (const key of ['useDefaults', 'reportOnly'] as const) {
    if (csp[key] !== undefined && typeof csp[key] !== 'boolean') {
      throw refusal(where, `the Content-Security-Policy's "${key}" must be true or false`, `Write "${key}: true"`)
    }
  }

  const resolved = new Map<string, readonly string[]>(csp.useDefaults === false ? [] : DEFAULT_DIRECTIVES)
  const written = csp.directives ?? {}
  if (!isPlainObject(written)) {
    throw refusal(
      where,
      'the Content-Security-Policy\'s "directives" must be an object of directive names',
      'Write "directives: { scriptSrc: [\\"\'self\'\\"] }"',
    )
  }

  const seen = new Set<string>()
  for (const [key, sources] of Object.entries(written)) {
    const name = directiveName(key, where)
    if (seen.has(name)) {
      throw refusal(where, `directive "${name}" is written twice`, `Write "${name}" once, in one spelling`)
    }
    seen.add(name)

    if (sources === null) {
      if (name === 'default-src') {
        throw noDefaultSrc(where)
      }
      resolved.delete(name)
      continue
    }

    resolved.set(name, checkValue(name, sources, where))
  }

  if (!resolved.has('default-src')) {
    throw noDefaultSrc(where)
  }

  const nonceNameSet = nonceNames(csp.nonceDirectives, resolved, where)
  const segments: string[] = []
  let value = ''
  let running = ''
  for (const [name, sources] of resolved) {
    const text = sources.length === 0 ? name : `${name} ${sources.join(' ')}`
    const piece = value === '' ? text : `; ${text}`
    value += piece
    running += piece
    if (nonceNameSet.has(name)) {
      segments.push(running)
      running = ''
    }
  }
  segments.push(running)

  return {
    name: csp.reportOnly === true ? 'content-security-policy-report-only' : 'content-security-policy',
    value,
    segments,
    hasNonce: nonceNameSet.size > 0,
  }
}

/**
 * helmet's default directives, dash-case, in its order: a fresh copy each call, to build a policy from with
 * `useDefaults: false`.
 */
export function defaultCSPDirectives(): Record<string, string[]> {
  return Object.fromEntries(DEFAULT_DIRECTIVES.map(([name, sources]) => [name, [...sources]]))
}

/**
 * A route's policy over the plugin's: `over`'s members that are set win, and its directives overlay `base`'s directive
 * by directive, a key that names one of `base`'s replacing it under that name. A policy that sets `useDefaults: false`
 * starts from nothing, so it is taken as it is. Two keys of `over` naming one directive, or directives that are not an
 * object, are left as written for {@link resolveContentSecurityPolicy} to refuse.
 */
export function mergeContentSecurityPolicy(
  base: ContentSecurityPolicyConfig,
  over: ContentSecurityPolicyConfig,
): ContentSecurityPolicyConfig {
  if (over.useDefaults === false) {
    return over
  }

  // Own keys first, an unknown one included, for resolution to refuse; then each member read as resolution reads it,
  // so one a getter holds counts too.
  const merged: Record<string, unknown> = { ...overlay(base, over) }
  for (const key of ['useDefaults', 'reportOnly', 'nonceDirectives'] as const) {
    const value = over[key] ?? base[key]
    if (value !== undefined) {
      merged[key] = value
    }
  }
  delete merged.directives

  const below = base.directives
  const above = over.directives
  if (above === undefined || above === null) {
    return below === undefined || below === null ? merged : { ...merged, directives: below }
  }
  if (!isPlainObject(below) || !isPlainObject(above) || writesOneTwice(above)) {
    return { ...merged, directives: above }
  }

  const directives: Record<string, readonly string[] | null> = {}
  for (const [key, sources] of Object.entries(below)) {
    directives[normalized(key)] = sources
  }
  for (const [key, sources] of Object.entries(above)) {
    const name = normalized(key)
    directives[Object.hasOwn(directives, name) ? name : key] = sources
  }

  return { ...merged, directives }
}

// A directive key's wire name, or the key itself when it is no directive key, for resolution to refuse as written.
function normalized(key: string): string {
  return DIRECTIVE_KEY.test(key) ? dashCase(key) : key
}

function writesOneTwice(directives: object): boolean {
  const names = Object.keys(directives).map(normalized)
  return new Set(names).size !== names.length
}

/** `base` with every member of `over` that is not `undefined` written over it. */
export function overlay<T extends object>(base: T, over: object): T {
  return { ...base, ...Object.fromEntries(Object.entries(over).filter(([, value]) => value !== undefined)) }
}

/** Whether `value` is an object that is not an array: what a member holding named settings must be. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The header value, with `'nonce-…'` added to each nonce directive when the request has a nonce. */
export function contentSecurityPolicyValue(csp: ResolvedContentSecurityPolicy, nonce: string | undefined): string {
  return nonce === undefined ? csp.value : csp.segments.join(` 'nonce-${nonce}'`)
}

// `scriptSrc` and `script-src` name one directive: the first is what configuration folds an environment variable to.
export function dashCase(key: string): string {
  return key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)
}

function directiveName(key: string, where: string): string {
  if (!DIRECTIVE_KEY.test(key)) {
    throw refusal(
      where,
      `"${key}" is not a Content-Security-Policy directive name`,
      'Write it as on the wire, such as "script-src", or in camelCase, such as "scriptSrc"',
    )
  }

  const name = dashCase(key)
  if (!SOURCE_LIST_DIRECTIVES.has(name) && !OTHER_DIRECTIVES.has(name)) {
    throw refusal(
      where,
      `"${key}" is not a Content-Security-Policy directive`,
      'Check the spelling against the CSP directives, such as "script-src" or "connect-src"',
    )
  }
  return name
}

function checkValue(name: string, sources: unknown, where: string): readonly string[] {
  if (!Array.isArray(sources) || !sources.every(source => typeof source === 'string')) {
    throw refusal(
      where,
      `directive "${name}" must be a list of values, or null`,
      `Write "${name}: [\\"'self'\\"]"`,
      `Drop it with "${name}: null"`,
    )
  }

  const values = sources as string[]
  for (const source of values) {
    if (!SOURCE.test(source)) {
      throw refusal(
        where,
        `"${source}" in directive "${name}" is not one source: a source has no space, comma, semicolon or control character`,
        'Write one source per array item',
      )
    }
  }

  const grammar = OTHER_DIRECTIVES.get(name)
  if (grammar !== undefined) {
    const problem = grammar(values)
    if (problem !== undefined) {
      throw refusal(where, `directive "${name}" ${problem}`, `Write the values the "${name}" directive takes`)
    }
    return values
  }

  for (const source of values) {
    const lower = source.toLowerCase()
    if (KEYWORDS.has(lower) || HASH_PREFIXES.some(prefix => lower.startsWith(prefix)) || lower.startsWith('nonce-')) {
      throw refusal(
        where,
        `"${source}" in directive "${name}" is a keyword, read unquoted as a host name`,
        `Write "'${source}'"`,
      )
    }

    // A nonce is for one answer: one written into the policy goes out on every answer, to every visitor.
    if (lower.startsWith("'nonce-")) {
      // The value is left out of the message: it is a nonce.
      throw refusal(
        where,
        `a source of directive "${name}" is a fixed nonce, the same on every answer`,
        `Name "${name}" in nonceDirectives and read each request's nonce with cspNonce(ctx)`,
      )
    }
  }

  if (values.length > 1 && values.some(isNone)) {
    throw refusal(
      where,
      `directive "${name}" names "'none'" beside other sources, and a browser ignores "'none'" then`,
      `Write "'none'" alone`,
      'Leave out "\'none\'"',
    )
  }

  return values
}

// CSP matches a keyword in any case.
function isNone(source: string): boolean {
  return source.toLowerCase() === "'none'"
}

function none(sources: readonly string[]): string | undefined {
  return sources.length === 0 ? undefined : 'takes no value'
}

function sandbox(sources: readonly string[]): string | undefined {
  const flag = sources.find(source => !SANDBOX_FLAGS.has(source.toLowerCase()))
  return flag === undefined ? undefined : `has "${flag}", which is not a sandbox flag such as "allow-scripts"`
}

function trustedTypes(sources: readonly string[]): string | undefined {
  if (sources.length > 1 && sources.some(isNone)) {
    return `names "'none'" beside other policies`
  }

  const bad = sources.find(
    source =>
      source !== '*' &&
      !isNone(source) &&
      source.toLowerCase() !== "'allow-duplicates'" &&
      !TRUSTED_TYPES_POLICY.test(source),
  )
  return bad === undefined ? undefined : `has "${bad}", which is not a policy name`
}

function nonceNames(
  nonceDirectives: unknown,
  resolved: ReadonlyMap<string, readonly string[]>,
  where: string,
): ReadonlySet<string> {
  if (nonceDirectives === undefined) {
    return new Set()
  }

  if (!Array.isArray(nonceDirectives)) {
    throw refusal(where, '"nonceDirectives" must be a list of directives', 'Write "nonceDirectives: [\'script-src\']"')
  }

  const seen = new Set<string>()
  for (const written of nonceDirectives as unknown[]) {
    const name = typeof written === 'string' ? dashCase(written) : undefined
    if (name === undefined || !NONCE_DIRECTIVES.has(name)) {
      throw refusal(
        where,
        `"${String(written)}" cannot carry a nonce`,
        'Use script-src, script-src-elem, style-src or style-src-elem',
      )
    }
    if (seen.has(name)) {
      throw refusal(where, `"${name}" is named twice in "nonceDirectives"`, `Name "${name}" once`)
    }
    seen.add(name)

    const sources = resolved.get(name)
    if (sources === undefined) {
      throw refusal(
        where,
        `"nonceDirectives" names "${name}", which the policy does not have`,
        `Add "${name}" to the directives`,
        `Leave "${name}" out of "nonceDirectives"`,
      )
    }
    if (sources.length === 1 && isNone(sources[0]!)) {
      throw refusal(
        where,
        `"nonceDirectives" names "${name}", whose only source is "'none'"`,
        `Give "${name}" the sources it allows, such as "'self'"`,
      )
    }
  }

  return seen
}

function noDefaultSrc(where: string) {
  return refusal(
    where,
    'the Content-Security-Policy has no "default-src", which helmet() requires as the fallback of every fetch directive',
    'Write "defaultSrc: [\\"\'self\'\\"]"',
    'Turn the policy off with "contentSecurityPolicy: false"',
  )
}

export function refusal(where: string, reason: string, ...solutions: string[]) {
  return configurationError(`Cannot ${where}: ${reason}`, ...solutions)
}
