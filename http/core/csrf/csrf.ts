import type { HTTPPlugin, HTTPPluginConfigurer } from '../../plugin.js'
import type { Route } from '../routing/route.js'
import { ErrCSRFCrossOrigin } from './errors.js'
import {
  isExcluded,
  resolveCSRFOptions,
  type CSRFConfig,
  type CSRFOptions,
  type OriginPredicate,
  type SecFetchSitePredicate,
} from './options.js'
import { checkOrigin, questionsOf, SAFE_METHODS, type OriginCheckInput } from './origin.js'

export const kBuild = Symbol('caffeine.http.csrf.build')

export class CSRFBuilder {
  #label = 'default'
  #config: CSRFConfig | undefined
  #enabled: boolean | undefined
  #trustedOrigins: string[] | undefined
  #exclude: string[] | undefined
  readonly #originChecks: OriginPredicate[] = []
  readonly #siteChecks: SecFetchSitePredicate[] = []

  /**
   * Reads the settings from a node of the configuration tree, such as `config.app.csrf`. A value set on this builder
   * replaces the node's, a list included.
   */
  config(config: CSRFConfig): this {
    this.#config = config
    return this
  }

  /** Whether the check runs at all. Turn it off only where no client is a browser. */
  enabled(enabled: boolean = true): this {
    this.#enabled = enabled
    return this
  }

  /**
   * Origins a cross-origin request may come from, each `scheme://host[:port]`: a front-end served from another
   * origin, a partner's site posting a form here, or the public origin of a proxy that rewrites `Host`.
   *
   * @throws ErrCSRFConfiguration at start-up when one is not an origin.
   */
  trustedOrigins(...origins: string[]): this {
    this.#trustedOrigins = [...(this.#trustedOrigins ?? []), ...origins]
    return this
  }

  /**
   * Registered route paths the check leaves alone, each a prefix of whole segments: `/webhooks` covers
   * `/webhooks/stripe`, not `/webhooks-old`. A route's own mark, such as `csrf: { exempt: false }`, wins over it.
   *
   * @throws ErrCSRFConfiguration at start-up when one is `/` itself, or starts with `~/`.
   */
  exclude(...prefixes: string[]): this {
    this.#exclude = [...(this.#exclude ?? []), ...prefixes]
    return this
  }

  /**
   * Lets a refused request through when `check` returns `true` for its origin, such as any subdomain of a domain.
   * Compare `hostname` and `protocol`, never a prefix of the string: `https://app.example.com.evil.example` would pass.
   */
  trustOrigin(check: OriginPredicate): this {
    this.#originChecks.push(check)
    return this
  }

  /**
   * Lets a refused request through when `check` returns `true` for its `Sec-Fetch-Site`. Accepting `same-site` trusts
   * every subdomain, one a user can publish to or one taken over included; {@link trustOrigin} can name the hosts
   * instead.
   */
  allowSecFetchSite(check: SecFetchSitePredicate): this {
    this.#siteChecks.push(check)
    return this
  }

  /** Labels this plugin in its log line: `caffeine-csrf` for the default, `caffeine-csrf:<label>` otherwise. */
  name(label: string): this {
    this.#label = label
    return this
  }

  [kBuild](): { label: string; options: CSRFOptions } {
    return {
      label: this.#label,
      options: resolveCSRFOptions(
        {
          enabled: this.#enabled ?? this.#config?.enabled,
          trustedOrigins: this.#trustedOrigins ?? this.#config?.trustedOrigins,
          exclude: this.#exclude ?? this.#config?.exclude,
        },
        { originChecks: [...this.#originChecks], siteChecks: [...this.#siteChecks] },
      ),
    }
  }
}

/**
 * Refuses a request from an origin the application does not trust with {@link ErrCSRFCrossOrigin}, judging by the
 * headers a browser sends: `.use(csrf())`. A route that changes state on a safe method, such as `GET`, is not
 * protected.
 *
 * @throws ErrCSRFConfiguration at start-up for a trusted origin that is not one, or an excluded path that is `/` itself
 *   or starts with `~/`.
 */
export function csrf<C = unknown>(configure?: HTTPPluginConfigurer<CSRFBuilder, C>): HTTPPlugin<C> {
  return context => {
    const builder = new CSRFBuilder()
    configure?.(builder, context)

    // Resolved as the plugin registers: a bad setting fails start-up where it was written.
    const { label, options } = builder[kBuild]()

    return csrfProtection(label === 'default' ? 'caffeine-csrf' : `caffeine-csrf:${label}`, options)(context)
  }
}

function csrfProtection(name: string, options: CSRFOptions): HTTPPlugin {
  return context => {
    if (!options.enabled) {
      context.logger.warn({ plugin: name }, 'Cross-origin protection is turned off')
      return
    }

    const asks = options.originChecks.length > 0 || options.siteChecks.length > 0
    const exempt = new WeakSet<Route>()

    context.server.onRoute(route => {
      // A route's own mark is the more specific word: `csrf: { exempt: false }` keeps it under an excluded prefix.
      const mark = route.options.csrf?.exempt
      if (mark === true || (mark === undefined && isExcluded(route.url, options.exclude))) {
        exempt.add(route)
      }
    })

    context.server.onRequest(function csrf(ctx) {
      const route = ctx.route
      if (SAFE_METHODS.has(ctx.req.method) || route === undefined || exempt.has(route)) {
        return
      }

      const input: OriginCheckInput = {
        method: ctx.req.method,
        secFetchSite: ctx.req.header('sec-fetch-site'),
        origin: ctx.req.header('origin'),
        host: ctx.req.host,
        protocol: ctx.req.protocol,
      }
      const { verdict, reason, askable } = checkOrigin(input, options)
      if (verdict !== 'deny') {
        return
      }

      const refuse = (): ErrCSRFCrossOrigin => {
        context.logger.warn(
          {
            reqId: ctx.req.id,
            reason,
            method: input.method,
            path: ctx.req.path,
            host: input.host,
            origin: input.origin,
            secFetchSite: input.secFetchSite,
          },
          'Cross-origin request refused',
        )
        return new ErrCSRFCrossOrigin(reason)
      }

      if (!asks || askable === undefined) {
        throw refuse()
      }

      const questions = questionsOf(ctx, askable, options)

      // Only `true` lets the request through; a throw or a rejection fails it.
      return (async () => {
        for (const question of questions) {
          if ((await question()) === true) {
            return
          }
        }

        throw refuse()
      })()
    })
  }
}
