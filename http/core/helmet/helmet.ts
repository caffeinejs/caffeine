import { randomBytes } from 'node:crypto'

import { Day, ErrInvalidDuration, formatDuration, parseDuration, Second, type Duration } from '@caffeinejs/std/duration'

import type { IContext } from '../../context.js'
import type { HTTPPlugin, HTTPPluginConfigurer } from '../../plugin.js'
import { isServerScope } from '../../plugin_slot.js'
import type { ErrConfiguration } from '../error/common.js'
import { configurationError } from '../server/error.js'
import {
  contentSecurityPolicyValue,
  isPlainObject,
  mergeContentSecurityPolicy,
  resolveContentSecurityPolicy,
  type ContentSecurityPolicyConfig,
  type ResolvedContentSecurityPolicy,
} from './csp.js'
import {
  permissionsPolicyValue,
  reportingEndpointsValue,
  type PermissionsPolicyConfig,
  type ReportingEndpointsConfig,
} from './structured_fields.js'

declare module '../routing/options.js' {
  interface RouteOptions {
    /**
     * Read by `helmet()`: this route's security headers over the policy's, member by member, or `false` to write none
     * on its answers. A `contentSecurityPolicy` object here overlays the policy's, directive by directive, unless it
     * sets `useDefaults: false`. Under `global(false)`, `true` or an object is what opts the route in.
     */
    helmet?: HelmetConfig | boolean
    /** Written by `helmet()`: the headers this route's answers carry, `null` where it writes none. */
    [kHelmetPolicy]?: ResolvedHelmet | null
  }
}

declare module '../../context.js' {
  interface ContextVariableMap {
    /** Written by `cspNonce(ctx)`: this request's nonce. */
    [kCSPNonce]?: string
    /** Written by a server's `helmet()` for a request no route matched: the policy its answer carries. */
    [kUnmatchedPolicy]?: ResolvedHelmet
  }
}

const kHelmetPolicy: unique symbol = Symbol('caffeine.http.helmet.policy')
const kCSPNonce: unique symbol = Symbol('caffeine.http.helmet.nonce')
const kUnmatchedPolicy: unique symbol = Symbol('caffeine.http.helmet.unmatched')

export const kBuild: unique symbol = Symbol('caffeine.http.helmet.build')

export type CrossOriginEmbedderPolicy = 'require-corp' | 'credentialless' | 'unsafe-none'
export type CrossOriginOpenerPolicy =
  | 'same-origin'
  | 'same-origin-allow-popups'
  | 'noopener-allow-popups'
  | 'unsafe-none'
export type CrossOriginResourcePolicy = 'same-origin' | 'same-site' | 'cross-origin'
export type ReferrerPolicy =
  | 'no-referrer'
  | 'no-referrer-when-downgrade'
  | 'same-origin'
  | 'origin'
  | 'strict-origin'
  | 'origin-when-cross-origin'
  | 'strict-origin-when-cross-origin'
  | 'unsafe-url'
export type XFrameOptions = 'deny' | 'sameorigin'
export type XPermittedCrossDomainPolicies = 'none' | 'master-only' | 'by-content-type' | 'all'

/** `Strict-Transport-Security`, which `helmet()` writes on HTTPS answers only. */
export interface StrictTransportSecurityConfig {
  /**
   * How long a browser keeps to HTTPS for this host, in whole seconds: a `Duration`, such as `365 * Day`, or duration
   * text, such as `'365d'` or `'10s'`. `0` tells it to forget. Defaults to `365 * Day`.
   */
  maxAge?: Duration | string
  /** Covers every subdomain too. Defaults to `true`. */
  includeSubDomains?: boolean
  /** Asks to be listed in the browsers' preload list: needs `includeSubDomains` and a `maxAge` of a year or more. */
  preload?: boolean
}

/**
 * One `helmet()`'s headers, and what a route's `helmet` option overrides, member by member. `true` writes a member's
 * default, `false` writes nothing, a token writes that token.
 */
export interface HelmetConfig {
  /** `Content-Security-Policy`. On by default. */
  contentSecurityPolicy?: ContentSecurityPolicyConfig | boolean
  /** `Cross-Origin-Embedder-Policy`. Off by default; `true` writes `require-corp`. */
  crossOriginEmbedderPolicy?: CrossOriginEmbedderPolicy | boolean
  /** `Cross-Origin-Opener-Policy`. Defaults to `same-origin`. */
  crossOriginOpenerPolicy?: CrossOriginOpenerPolicy | boolean
  /** `Cross-Origin-Resource-Policy`. Defaults to `same-origin`. */
  crossOriginResourcePolicy?: CrossOriginResourcePolicy | boolean
  /** `Origin-Agent-Cluster: ?1`. On by default. */
  originAgentCluster?: boolean
  /** `Referrer-Policy`, a token or a list the browser reads from the end. Defaults to `no-referrer`. */
  referrerPolicy?: ReferrerPolicy | readonly ReferrerPolicy[] | boolean
  /** `Strict-Transport-Security`, on HTTPS answers only. Defaults to a year with `includeSubDomains`. */
  strictTransportSecurity?: StrictTransportSecurityConfig | boolean
  /** `X-Content-Type-Options: nosniff`. On by default. */
  xContentTypeOptions?: boolean
  /** `X-DNS-Prefetch-Control`. Defaults to `off`. */
  xDnsPrefetchControl?: 'on' | 'off' | boolean
  /** `X-Download-Options: noopen`. On by default. */
  xDownloadOptions?: boolean
  /** `X-Frame-Options`. Defaults to `sameorigin`, written `SAMEORIGIN`. */
  xFrameOptions?: XFrameOptions | boolean
  /** `X-Permitted-Cross-Domain-Policies`. Defaults to `none`. */
  xPermittedCrossDomainPolicies?: XPermittedCrossDomainPolicies | boolean
  /** `X-XSS-Protection: 0`, which turns off the filter of old browsers. On by default. */
  xXssProtection?: boolean
  /** `Permissions-Policy`. Not written unless set. */
  permissionsPolicy?: PermissionsPolicyConfig | false
  /** `Reporting-Endpoints`, the endpoints CSP's `report-to` names. Not written unless set. */
  reportingEndpoints?: ReportingEndpointsConfig | false
}

/** One `helmet()`'s settings: its headers, and where it writes them. */
export interface HelmetPluginConfig extends HelmetConfig {
  /**
   * Writes the headers on every route it covers and, installed on the server, on a request no route matched. `false`
   * writes them only on a route whose `helmet` option is `true` or an object. Defaults to `true`.
   */
  global?: boolean
}

/**
 * Authors one `helmet()`'s headers. The callback runs while the plugin registers, handed the same `HTTPSetupContext`
 * the plugin gets, so a setting can come from the configuration.
 *
 * What a fluent method sets replaces the same member of what {@link HelmetBuilder.config} handed over.
 */
export class HelmetBuilder {
  #config: HelmetPluginConfig | undefined
  readonly #set: HelmetPluginConfig = {}

  /** Reads the headers from a node of the configuration tree, e.g. `config.app.helmet`, once, as the plugin is built. */
  config(config: HelmetPluginConfig): this {
    this.#config = config
    return this
  }

  /**
   * Writes the headers on every route the plugin covers, the default, and, installed on the server, on a request no
   * route matched. `false` writes them only on a route whose `helmet` option is `true` or an object.
   */
  global(apply = true): this {
    this.#set.global = apply
    return this
  }

  /** `Content-Security-Policy`, on by default with helmet's directives. */
  contentSecurityPolicy(csp: ContentSecurityPolicyConfig | boolean): this {
    this.#set.contentSecurityPolicy = csp
    return this
  }

  /** `Cross-Origin-Embedder-Policy`, off by default; `true` writes `require-corp`. */
  crossOriginEmbedderPolicy(policy: CrossOriginEmbedderPolicy | boolean): this {
    this.#set.crossOriginEmbedderPolicy = policy
    return this
  }

  /** `Cross-Origin-Opener-Policy`, `same-origin` by default. */
  crossOriginOpenerPolicy(policy: CrossOriginOpenerPolicy | boolean): this {
    this.#set.crossOriginOpenerPolicy = policy
    return this
  }

  /** `Cross-Origin-Resource-Policy`, `same-origin` by default. */
  crossOriginResourcePolicy(policy: CrossOriginResourcePolicy | boolean): this {
    this.#set.crossOriginResourcePolicy = policy
    return this
  }

  /** `Origin-Agent-Cluster: ?1`, on by default. */
  originAgentCluster(send: boolean): this {
    this.#set.originAgentCluster = send
    return this
  }

  /** `Referrer-Policy`, `no-referrer` by default. */
  referrerPolicy(policy: ReferrerPolicy | readonly ReferrerPolicy[] | boolean): this {
    this.#set.referrerPolicy = policy
    return this
  }

  /** `Strict-Transport-Security` on HTTPS answers, a year with `includeSubDomains` by default. */
  strictTransportSecurity(hsts: StrictTransportSecurityConfig | boolean): this {
    this.#set.strictTransportSecurity = hsts
    return this
  }

  /** `X-Content-Type-Options: nosniff`, on by default. */
  xContentTypeOptions(send: boolean): this {
    this.#set.xContentTypeOptions = send
    return this
  }

  /** `X-DNS-Prefetch-Control`, `off` by default. */
  xDNSPrefetchControl(value: 'on' | 'off' | boolean): this {
    this.#set.xDnsPrefetchControl = value
    return this
  }

  /** `X-Download-Options: noopen`, on by default. */
  xDownloadOptions(send: boolean): this {
    this.#set.xDownloadOptions = send
    return this
  }

  /** `X-Frame-Options`, `SAMEORIGIN` by default. */
  xFrameOptions(action: XFrameOptions | boolean): this {
    this.#set.xFrameOptions = action
    return this
  }

  /** `X-Permitted-Cross-Domain-Policies`, `none` by default. */
  xPermittedCrossDomainPolicies(policy: XPermittedCrossDomainPolicies | boolean): this {
    this.#set.xPermittedCrossDomainPolicies = policy
    return this
  }

  /** `X-XSS-Protection: 0`, on by default. */
  xXSSProtection(send: boolean): this {
    this.#set.xXssProtection = send
    return this
  }

  /** `Permissions-Policy`, not written unless set. */
  permissionsPolicy(features: PermissionsPolicyConfig | false): this {
    this.#set.permissionsPolicy = features
    return this
  }

  /** `Reporting-Endpoints`, not written unless set. */
  reportingEndpoints(endpoints: ReportingEndpointsConfig | false): this {
    this.#set.reportingEndpoints = endpoints
    return this
  }

  [kBuild](): HelmetPluginConfig {
    return overlay(this.#config ?? {}, this.#set)
  }
}

/**
 * Security response headers: `.use(helmet())`, or `.use(helmet(h => h.contentSecurityPolicy({ ... })))`.
 *
 * By default every answer it covers carries helmet's headers: `Content-Security-Policy` with helmet's directives,
 * `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy` `same-origin`, `Origin-Agent-Cluster`,
 * `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-DNS-Prefetch-Control: off`,
 * `X-Download-Options`, `X-Frame-Options: SAMEORIGIN`, `X-Permitted-Cross-Domain-Policies: none` and
 * `X-XSS-Protection: 0`. `Strict-Transport-Security` goes out on HTTPS answers only, as RFC 6797 requires: those whose
 * `ctx.req.protocol` is `https`, which behind a proxy that ends TLS takes `trustProxy`. A cleartext answer carries one
 * only when something else wrote it.
 *
 * The headers are written as an answer goes out, a refusal or an error included, from a send hook at position `'last'`:
 * after the route's own hooks and a response cache's, and before the `'last'` hooks of plugins registered after it, so
 * register it after any plugin whose `'last'` hook changes the status or renders the body. A header the answer
 * already carries is left as it is. The plain 500 the server falls back to when a send hook fails twice carries none.
 * On a server it covers every answer, a 404 included; on a router or a controller, the answers of its routes. With
 * `global(false)` it writes only on routes whose `helmet` option is `true` or an object, and leaves the others to any
 * other `helmet()` over them. A route's `helmet` option or `@Helmet(...)` overrides the plugin's members one by one,
 * and `false` writes nothing; a `contentSecurityPolicy` object there overlays the plugin's, directive by directive,
 * unless it sets `useDefaults: false`. Across levels, a route's `helmet` value replaces its router's or controller's
 * whole value, as route options do.
 *
 * A request that calls `cspNonce(ctx)` gets its nonce in the directives `nonceDirectives` names, and `Cache-Control:
 * no-store` unless the answer sets its own, so no cache hands the nonce to another visitor. A 304 on such a route
 * carries no CSP, so a cache keeps the one it stored with the page. A page carrying a nonce cannot be replayed by
 * `idempotency()`, which stores the body, nor revalidated when its answer sets a `Cache-Control` that allows it.
 *
 * @throws ErrConfiguration at start-up for a member, a token or a directive it does not know, a CSP without
 * `default-src` or with a source that is not one, an HSTS `maxAge` that is not a duration or not whole seconds or a
 * `preload` the preload list refuses, a route covered by two `helmet()` policies, and a `global` that is not true or
 * false.
 */
export function helmet<C = unknown>(configure?: HTTPPluginConfigurer<HelmetBuilder, C>): HTTPPlugin<C> {
  return {
    register(context) {
      const builder = new HelmetBuilder()
      configure?.(builder, context)

      const { global = true, ...config } = builder[kBuild]()
      if (typeof global !== 'boolean') {
        throw refusal(
          'build helmet()',
          '"global" must be true or false',
          'Write "global: false" to cover only the routes that set helmet',
        )
      }
      // Resolved as the plugin registers: a bad setting fails start-up where it was written.
      const own = resolve(config, 'build helmet()')

      context.server.onRoute(route => {
        const where = `serve "${route.methods.join('|')} ${route.url}"`
        const value = route.options.helmet
        // A route that did not opt in is not this policy's: another one over it may cover it.
        if (!global && (value === undefined || value === false)) {
          return
        }

        if (route.options[kHelmetPolicy] !== undefined) {
          throw refusal(
            where,
            'it is covered by two helmet() policies',
            'Register helmet() once and tune routes with .config({ helmet: { ... } })',
          )
        }

        let policy: ResolvedHelmet | null
        if (value === undefined || value === true) {
          policy = own
        } else if (value === false) {
          policy = null
        } else if (isPlainObject(value)) {
          policy = resolve(overlayRoute(config, value), where)
        } else {
          throw refusal(
            where,
            'its helmet setting must be an object or a boolean',
            'Write "helmet: { xFrameOptions: \'deny\' }" or "helmet: false"',
          )
        }

        route.options[kHelmetPolicy] = policy
        // Last of the route's send hooks: the status, the nonce and the headers are final only once every other hook,
        // a response cache's included, has run.
        if (policy !== null) {
          const written = policy
          // First of the route's send hooks, right after the handler: a nonce it took keeps the answer out of a
          // response cache, whose hook decides what to store before the last ones run.
          if (written.csp !== undefined && written.csp.nonceAt.length > 0) {
            route.onSend(keepOutOfCaches, { position: 'first' })
          }
          route.onSend(ctx => writeHeaders(ctx, written), { position: 'last' })
        }
      })

      // A request no route matches runs the server's own hooks alone. The policy is told to it as early as it can be,
      // for `cspNonce`, and its answer is written from the policy itself, whatever hook ran or did not.
      if (global && isServerScope(context.server)) {
        context.server.onRequest(ctx => {
          if (ctx.route === undefined) {
            ctx.vars.set(kUnmatchedPolicy, own)
          }
        })
        context.server.onSend(ctx => {
          if (ctx.route === undefined) {
            writeHeaders(ctx, own)
          }
        })
      }
    },
  }
}

/**
 * This request's CSP nonce, for `<script nonce="…">` and `<style nonce="…">`: 16 random bytes in base64, made on the
 * first call and the same for the rest of the request. The answer's CSP carries it in the directives the policy's
 * `nonceDirectives` names.
 *
 * @throws ErrConfiguration on a route no `helmet()` policy with `nonceDirectives` covers, or a request no route matched
 * when the server's has none, or the request was refused before the server's hooks ran, as a malformed path is.
 */
export function cspNonce(ctx: IContext<object, object, object, object, object, unknown>): string {
  const policy = policyOf(ctx)
  if (policy === undefined || policy === null || policy.csp === undefined || policy.csp.nonceAt.length === 0) {
    throw configurationError(
      `Cannot read the CSP nonce of "${ctx.req.method} ${ctx.route?.url ?? ctx.req.path}": no helmet() policy over it names nonceDirectives`,
      "Set contentSecurityPolicy({ nonceDirectives: ['script-src'] }) on helmet() or on the route",
    )
  }

  const made = ctx.vars[kCSPNonce]
  if (made !== undefined) {
    return made
  }

  const nonce = randomBytes(16).toString('base64')
  ctx.vars.set(kCSPNonce, nonce)
  return nonce
}

/** The headers one policy writes, resolved at start-up. */
interface ResolvedHelmet {
  /** Every header but the CSP and HSTS, lower-case names. */
  readonly headers: readonly (readonly [name: string, value: string])[]
  readonly csp: ResolvedContentSecurityPolicy | undefined
  /** `Strict-Transport-Security`, for HTTPS answers. */
  readonly hsts: string | undefined
}

// The policy a request's answer carries: its route's, or, for a request no route matched, the server's.
function policyOf(ctx: IContext<object, object, object, object, object, unknown>): ResolvedHelmet | null | undefined {
  return ctx.route === undefined ? ctx.vars[kUnmatchedPolicy] : ctx.options[kHelmetPolicy]
}

// Writes a policy's headers on the answer going out, leaving those it already carries.
function writeHeaders(ctx: IContext, policy: ResolvedHelmet): void {
  for (const [name, value] of policy.headers) {
    if (!ctx.hasHeader(name)) {
      ctx.header(name, value)
    }
  }

  if (policy.hsts !== undefined && ctx.req.protocol === 'https' && !ctx.hasHeader('strict-transport-security')) {
    ctx.header('strict-transport-security', policy.hsts)
  }

  const csp = policy.csp
  if (csp === undefined) {
    return
  }

  if (csp.nonceAt.length === 0) {
    if (!ctx.hasHeader(csp.name)) {
      ctx.header(csp.name, csp.value)
    }
    return
  }

  keepOutOfCaches(ctx)
  // A 304 updates the stored page's headers: a CSP here, the handler's own included, would not match the nonce its
  // body carries.
  if (ctx.statusCode === 304) {
    ctx.removeHeader(csp.name)
  } else if (!ctx.hasHeader(csp.name)) {
    ctx.header(csp.name, contentSecurityPolicyValue(csp, ctx.vars[kCSPNonce]))
  }
}

// An answer whose request took a nonce is for that request alone: no cache keeps it, unless the answer says otherwise.
function keepOutOfCaches(ctx: IContext): void {
  if (ctx.vars[kCSPNonce] !== undefined && !ctx.hasHeader('cache-control')) {
    ctx.header('cache-control', 'no-store')
  }
}

/** A member whose header is one token, or nothing. */
interface TokenMember {
  readonly key: keyof HelmetConfig
  readonly header: string
  /** The tokens a string may name; empty for a member that is only on or off. */
  readonly tokens: readonly string[]
  /** What goes out when the member is unset; `undefined` for nothing. */
  readonly unset: string | undefined
  /** What goes out for `true`. */
  readonly on: string
  /** How a token is written on the wire. */
  readonly wire?: (token: string) => string
  /** The key of helmet's object for this member, `{ policy: 'same-origin' }`, pointed at the token it holds. */
  readonly helmetShape?: 'policy' | 'action' | 'allow' | 'permittedPolicies'
}

const COEP: readonly CrossOriginEmbedderPolicy[] = ['require-corp', 'credentialless', 'unsafe-none']
const COOP: readonly CrossOriginOpenerPolicy[] = [
  'same-origin',
  'same-origin-allow-popups',
  'noopener-allow-popups',
  'unsafe-none',
]
const CORP: readonly CrossOriginResourcePolicy[] = ['same-origin', 'same-site', 'cross-origin']
const REFERRER: readonly ReferrerPolicy[] = [
  'no-referrer',
  'no-referrer-when-downgrade',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
]
const FRAME: readonly XFrameOptions[] = ['deny', 'sameorigin']
const CROSS_DOMAIN: readonly XPermittedCrossDomainPolicies[] = ['none', 'master-only', 'by-content-type', 'all']

// In the order the headers go out, the CSP and HSTS apart.
const BEFORE_REFERRER: readonly TokenMember[] = [
  {
    key: 'crossOriginEmbedderPolicy',
    header: 'cross-origin-embedder-policy',
    tokens: COEP,
    unset: undefined,
    on: 'require-corp',
    helmetShape: 'policy',
  },
  {
    key: 'crossOriginOpenerPolicy',
    header: 'cross-origin-opener-policy',
    tokens: COOP,
    unset: 'same-origin',
    on: 'same-origin',
    helmetShape: 'policy',
  },
  {
    key: 'crossOriginResourcePolicy',
    header: 'cross-origin-resource-policy',
    tokens: CORP,
    unset: 'same-origin',
    on: 'same-origin',
    helmetShape: 'policy',
  },
  { key: 'originAgentCluster', header: 'origin-agent-cluster', tokens: [], unset: '?1', on: '?1' },
]
const AFTER_REFERRER: readonly TokenMember[] = [
  { key: 'xContentTypeOptions', header: 'x-content-type-options', tokens: [], unset: 'nosniff', on: 'nosniff' },
  {
    key: 'xDnsPrefetchControl',
    header: 'x-dns-prefetch-control',
    tokens: ['on', 'off'],
    unset: 'off',
    on: 'off',
    helmetShape: 'allow',
  },
  { key: 'xDownloadOptions', header: 'x-download-options', tokens: [], unset: 'noopen', on: 'noopen' },
  {
    key: 'xFrameOptions',
    header: 'x-frame-options',
    tokens: FRAME,
    unset: 'SAMEORIGIN',
    on: 'SAMEORIGIN',
    wire: token => token.toUpperCase(),
    helmetShape: 'action',
  },
  {
    key: 'xPermittedCrossDomainPolicies',
    header: 'x-permitted-cross-domain-policies',
    tokens: CROSS_DOMAIN,
    unset: 'none',
    on: 'none',
    helmetShape: 'permittedPolicies',
  },
  { key: 'xXssProtection', header: 'x-xss-protection', tokens: [], unset: '0', on: '0' },
]

const MEMBERS: ReadonlySet<string> = new Set([
  'contentSecurityPolicy',
  'crossOriginEmbedderPolicy',
  'crossOriginOpenerPolicy',
  'crossOriginResourcePolicy',
  'originAgentCluster',
  'referrerPolicy',
  'strictTransportSecurity',
  'xContentTypeOptions',
  'xDnsPrefetchControl',
  'xDownloadOptions',
  'xFrameOptions',
  'xPermittedCrossDomainPolicies',
  'xXssProtection',
  'permissionsPolicy',
  'reportingEndpoints',
])
const HSTS_MEMBERS: ReadonlySet<string> = new Set(['maxAge', 'includeSubDomains', 'preload'])
const DEFAULT_MAX_AGE: Duration = 365 * Day
// The preload list takes a host whose HSTS lasts a year or more, subdomains included.
const PRELOAD_MAX_AGE: Duration = 365 * Day

/**
 * Checks `config` and reads it into the headers it writes.
 *
 * @throws ErrConfiguration naming `where`, as `build helmet()` or `serve "GET /x"`.
 */
function resolve(config: HelmetConfig, where: string): ResolvedHelmet {
  for (const key of Object.keys(config)) {
    if (!MEMBERS.has(key)) {
      throw unknownMember(key, where)
    }
  }

  const headers: (readonly [string, string])[] = []
  const write = (members: readonly TokenMember[]) => {
    for (const member of members) {
      const value = tokenOf(config, member, where)
      if (value !== undefined) {
        headers.push([member.header, value])
      }
    }
  }

  write(BEFORE_REFERRER)
  const referrer = referrerPolicyOf(config.referrerPolicy, where)
  if (referrer !== undefined) {
    headers.push(['referrer-policy', referrer])
  }
  write(AFTER_REFERRER)

  const permissions = config.permissionsPolicy
  if (permissions !== undefined && permissions !== false) {
    headers.push(['permissions-policy', permissionsPolicyValue(permissions, where)])
  }

  const endpoints = config.reportingEndpoints
  if (endpoints !== undefined && endpoints !== false) {
    headers.push(['reporting-endpoints', reportingEndpointsValue(endpoints, where)])
  }

  const csp = config.contentSecurityPolicy
  if (csp !== undefined && typeof csp !== 'boolean' && !isPlainObject(csp)) {
    throw refusal(
      where,
      '"contentSecurityPolicy" must be an object or a boolean',
      'Write "contentSecurityPolicy: { directives: { ... } }" or "contentSecurityPolicy: false"',
    )
  }

  return {
    headers,
    csp: csp === false ? undefined : resolveContentSecurityPolicy(csp ?? true, where),
    hsts: strictTransportSecurityOf(config.strictTransportSecurity, where),
  }
}

function tokenOf(config: HelmetConfig, member: TokenMember, where: string): string | undefined {
  const value: unknown = config[member.key]
  if (value === undefined) {
    return member.unset
  }
  if (value === true) {
    return member.on
  }
  if (value === false) {
    return undefined
  }
  if (typeof value === 'string' && member.tokens.includes(value)) {
    return member.wire === undefined ? value : member.wire(value)
  }

  const wrapped = member.helmetShape === undefined ? undefined : helmetToken(value, member.helmetShape)
  if (wrapped !== undefined && member.tokens.includes(wrapped)) {
    throw refusal(
      where,
      `"${member.key}" takes the token itself, not helmet's { ${member.helmetShape} } object`,
      `Write "${member.key}: '${wrapped}'"`,
    )
  }

  const allowed = member.tokens.length === 0 ? 'true or false' : `one of ${member.tokens.join(', ')}, true or false`
  throw refusal(
    where,
    `"${member.key}" must be ${allowed}, not ${typeof value === 'string' ? `"${value}"` : typeof value}`,
    `Write "${member.key}: ${member.tokens.length === 0 ? 'false' : `'${member.tokens[0]}'`}"`,
  )
}

function referrerPolicyOf(value: HelmetConfig['referrerPolicy'], where: string): string | undefined {
  if (value === undefined || value === true) {
    return 'no-referrer'
  }
  if (value === false) {
    return undefined
  }

  if (isPlainObject(value) && Object.keys(value).length === 1 && 'policy' in value) {
    const wrapped: unknown = value.policy
    const list = typeof wrapped === 'string' ? [wrapped] : Array.isArray(wrapped) ? wrapped : []
    if (list.length > 0 && list.every(token => (REFERRER as readonly unknown[]).includes(token))) {
      throw refusal(
        where,
        `"referrerPolicy" takes the token itself, not helmet's { policy } object`,
        typeof wrapped === 'string'
          ? `Write "referrerPolicy: '${wrapped}'"`
          : `Write "referrerPolicy: [${list.map(token => `'${String(token)}'`).join(', ')}]"`,
      )
    }
  }

  const tokens: unknown[] = typeof value === 'string' ? [value] : Array.isArray(value) ? [...value] : [value]
  const solution = "Write \"referrerPolicy: 'no-referrer'\", or a list such as ['no-referrer', 'strict-origin']"
  if (tokens.length === 0) {
    throw refusal(where, '"referrerPolicy" names no policy', solution, 'Write "referrerPolicy: false" to send none')
  }

  const seen = new Set<string>()
  for (const token of tokens) {
    if (typeof token !== 'string' || !(REFERRER as readonly string[]).includes(token)) {
      throw refusal(
        where,
        `"referrerPolicy" must name ${REFERRER.join(', ')}, not ${typeof token === 'string' ? `"${token}"` : typeof token}`,
        solution,
      )
    }
    if (seen.has(token)) {
      throw refusal(where, `"referrerPolicy" names "${token}" twice`, `Name "${token}" once`)
    }
    seen.add(token)
  }

  return tokens.join(', ')
}

function strictTransportSecurityOf(value: HelmetConfig['strictTransportSecurity'], where: string): string | undefined {
  if (value === false) {
    return undefined
  }

  const hsts = value === undefined || value === true ? {} : value
  if (!isPlainObject(hsts)) {
    throw refusal(
      where,
      '"strictTransportSecurity" must be an object or a boolean',
      'Write "strictTransportSecurity: { maxAge: 365 * Day }"',
    )
  }

  for (const key of Object.keys(hsts)) {
    if (!HSTS_MEMBERS.has(key)) {
      throw refusal(
        where,
        `"${key}" is not a Strict-Transport-Security setting`,
        'Use maxAge, includeSubDomains or preload',
      )
    }
  }

  for (const key of ['includeSubDomains', 'preload'] as const) {
    if (hsts[key] !== undefined && typeof hsts[key] !== 'boolean') {
      throw refusal(where, `Strict-Transport-Security's "${key}" must be true or false`, `Write "${key}: true"`)
    }
  }

  const maxAge = maxAgeOf(hsts.maxAge ?? DEFAULT_MAX_AGE, where)
  if (typeof maxAge !== 'number' || !Number.isFinite(maxAge) || maxAge < 0) {
    throw refusal(
      where,
      'Strict-Transport-Security\'s "maxAge" must be a duration of zero or more',
      "Write a duration, such as 365 * Day or '365d'",
    )
  }
  if (maxAge % Second !== 0) {
    throw refusal(
      where,
      `Strict-Transport-Security's maxAge "${formatDuration(maxAge)}" is not whole seconds, which the header is written in`,
      `Write ${Math.floor(maxAge / Second)} * Second, or another whole number of seconds`,
    )
  }

  const includeSubDomains = hsts.includeSubDomains ?? true
  const preload = hsts.preload ?? false
  if (preload && !includeSubDomains) {
    throw refusal(
      where,
      'Strict-Transport-Security asks for preload without includeSubDomains, which the preload list refuses',
      'Set includeSubDomains: true',
      'Leave preload off',
    )
  }
  if (preload && maxAge < PRELOAD_MAX_AGE) {
    throw refusal(
      where,
      `Strict-Transport-Security asks for preload with maxAge "${formatDuration(maxAge)}", under the year the preload list refuses`,
      'Set maxAge to 365 * Day or more',
      'Leave preload off',
    )
  }

  return (
    `max-age=${Math.floor(maxAge / Second)}` +
    (includeSubDomains ? '; includeSubDomains' : '') +
    (preload ? '; preload' : '')
  )
}

// Duration text read as a Duration; anything else is left for the caller to check.
function maxAgeOf(value: unknown, where: string): unknown {
  if (typeof value !== 'string') {
    return value
  }

  try {
    return parseDuration(value)
  } catch (error) {
    if (!(error instanceof ErrInvalidDuration)) {
      throw error
    }
    throw refusal(
      where,
      `Strict-Transport-Security's maxAge "${value}" is not a duration: duration text is numbers with units, ns to d, spanning at most about 292 years`,
      "Write duration text, such as '365d' or '10s'",
      'Write a Duration, such as 365 * Day',
    )
  }
}

/** `base` with every member of `over` that is not `undefined` written over it. */
function overlay<T extends HelmetConfig>(base: T, over: object): T {
  return { ...base, ...Object.fromEntries(Object.entries(over).filter(([, value]) => value !== undefined)) }
}

/** A route's `helmet` object over the plugin's: {@link overlay}, its CSP overlaying the plugin's directive by directive. */
function overlayRoute(base: HelmetConfig, over: Record<string, unknown>): HelmetConfig {
  const merged = overlay(base, over)
  const below = base.contentSecurityPolicy
  const above = over.contentSecurityPolicy
  if (isPlainObject(below) && isPlainObject(above)) {
    merged.contentSecurityPolicy = mergeContentSecurityPolicy(below, above)
  }
  return merged
}

// helmet's own names for the members, which a config copied from it carries.
const LEGACY: ReadonlyMap<string, keyof HelmetConfig> = new Map([
  ['hsts', 'strictTransportSecurity'],
  ['frameguard', 'xFrameOptions'],
  ['noSniff', 'xContentTypeOptions'],
  ['dnsPrefetchControl', 'xDnsPrefetchControl'],
  ['ieNoOpen', 'xDownloadOptions'],
  ['permittedCrossDomainPolicies', 'xPermittedCrossDomainPolicies'],
  ['xssFilter', 'xXssProtection'],
])

function unknownMember(key: string, where: string): ErrConfiguration {
  const now = LEGACY.get(key)
  if (now !== undefined) {
    const solutions = [`Write "${now}"`]
    if (key === 'hsts') {
      solutions.push(
        "Write maxAge as a Duration: maxAge is a Duration in milliseconds, such as 365 * Day, or duration text, such as '365d'",
      )
    }
    return refusal(where, `"${key}" is helmet's older name for "${now}"`, ...solutions)
  }

  if (key === 'xPoweredBy' || key === 'hidePoweredBy') {
    return refusal(where, `Caffeine sends no X-Powered-By, so helmet() has none to remove`, `Leave "${key}" out`)
  }

  return refusal(
    where,
    `"${key}" is not a helmet() setting`,
    'Use one of the HelmetConfig members, such as xFrameOptions',
  )
}

// The token helmet's `{ <shape>: … }` object holds, as this plugin spells it, or `undefined` when it is not one.
function helmetToken(value: unknown, shape: NonNullable<TokenMember['helmetShape']>): string | undefined {
  if (!isPlainObject(value) || Object.keys(value).length !== 1 || !(shape in value)) {
    return undefined
  }

  const held: unknown = value[shape]
  if (shape === 'allow') {
    return held === true ? 'on' : held === false ? 'off' : undefined
  }
  return typeof held === 'string' ? held.toLowerCase() : undefined
}

function refusal(where: string, reason: string, ...solutions: string[]): ErrConfiguration {
  return configurationError(`Cannot ${where}: ${reason}`, ...solutions)
}
