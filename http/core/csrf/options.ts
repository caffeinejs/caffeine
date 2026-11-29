import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from '../../context.js'
import { literalPrefix, underPrefix, type LiteralPrefix } from '../routing/paths.js'
import { ErrCSRFConfiguration } from './errors.js'
import { normalizeTrustedOrigin } from './origin.js'

/** The application's word on the origin of a request the check refused: `true` lets it through. */
export type OriginPredicate = (ctx: IContext, origin: URL) => boolean | PromiseLike<boolean>

/** The application's word on a request refused for its `Sec-Fetch-Site`: `true` lets it through. */
export type SecFetchSitePredicate = (ctx: IContext, site: 'same-site' | 'cross-site') => boolean | PromiseLike<boolean>

/**
 * The `csrf` block of the configuration tree, handed over with `c.config(config.app.csrf)`.
 *
 * Every key is spelled the way its environment variable folds: `CSRF__TRUSTED_ORIGINS__0` sets the first trusted
 * origin.
 */
export interface CSRFConfig {
  /** Whether the check runs at all. Defaults to `true`. */
  enabled?: boolean
  /** Origins a cross-origin request may come from, each `scheme://host[:port]`. */
  trustedOrigins?: readonly string[]
  /**
   * Registered route paths the check leaves alone, each a prefix of whole segments: `/webhooks` covers `/webhooks`
   * and `/webhooks/stripe`, not `/webhooks-old`. Written without the base path. `/` is refused: it would cover every
   * route; so is a path starting with `~/`, written from the base path.
   */
  exclude?: readonly string[]
}

/** What one `csrf()` plugin runs on, resolved as it registered. */
export interface CSRFOptions {
  readonly enabled: boolean
  readonly trustedOrigins: ReadonlySet<string>
  readonly exclude: readonly LiteralPrefix[]
  /** Asked in the order written, ahead of {@link siteChecks}, about a refusal that leaves something to ask. */
  readonly originChecks: readonly OriginPredicate[]
  readonly siteChecks: readonly SecFetchSitePredicate[]
}

/**
 * Folds a block onto the defaults. The checks are code, never configuration, and come in beside it.
 *
 * @throws ErrCSRFConfiguration for a trusted origin that is not one, or an excluded path that is `/` itself or starts
 *   with `~/`.
 */
export function resolveCSRFOptions(
  config: CSRFConfig,
  checks: Pick<CSRFOptions, 'originChecks' | 'siteChecks'>,
): CSRFOptions {
  return {
    enabled: config.enabled ?? true,
    trustedOrigins: new Set((config.trustedOrigins ?? []).map(normalizeTrustedOrigin)),
    exclude: (config.exclude ?? []).map(excludedPath),
    ...checks,
  }
}

/** Whether a registered route path is under one of `excluded`. */
export function isExcluded(path: string, excluded: readonly LiteralPrefix[]): boolean {
  return excluded.some(prefix => underPrefix(path, prefix))
}

// What to do instead of excluding a prefix that covers every route.
const COVERS_EVERY_ROUTE = [
  'Turn the check off with enabled(false)',
  'Mark the route itself with @CSRFExempt() or .config({ csrf: { exempt: true } })',
] as const

// A prefix is a run of whole segments, written with or without its trailing slash: the path itself, and what is under
// it. Compared as plain text, `/webhooks` would open `/webhooks-old` as well.
function excludedPath(path: string): LiteralPrefix {
  if (path.startsWith('~/')) {
    const rest = path.slice(1)
    // Without its "~", "~/" is the root, refused below: "/" would be refused too.
    const solutions = literalPrefix(rest).exact === '' ? COVERS_EVERY_ROUTE : [`Write it as "${rest}"`]
    throw new ErrCSRFConfiguration(
      errMessage(
        `Cannot exclude "${path}" from cross-origin protection: a path is matched after the base path is taken off`,
      )
        .solutions(...solutions)
        .reference('@caffeinejs/http', ErrCSRFConfiguration)
        .build(),
    )
  }

  const prefix = literalPrefix(path)

  // Every route sits under `/`: excluding it would turn the check off without saying so.
  if (prefix.exact === '') {
    throw new ErrCSRFConfiguration(
      errMessage(`Cannot exclude "${path}" from cross-origin protection: it covers every route`)
        .solutions(...COVERS_EVERY_ROUTE)
        .reference('@caffeinejs/http', ErrCSRFConfiguration)
        .build(),
    )
  }

  return prefix
}
