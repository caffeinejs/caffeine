import { FeatureBuilder, kFeatureName, type FeatureConfigureKit } from '@caffeinejs/application'
import { Scopes, type InjectionToken } from '@caffeinejs/di'

import { kCookieSettings, type CookiePluginOptions } from './keys.js'
import type { CookieParseOptions } from './options.js'
import type { CookieSecret, CookieSigner, CookieSigningAlgorithm } from './signer.js'

/** How the cookie feature sets up every server's cookies. */
export interface CookieOptions {
  /**
   * Whether servers handle cookies. Defaults to `true`; when off, reading or setting one throws `ErrCookiesDisabled`.
   */
  enabled: boolean
  /**
   * Signs cookies: the first secret of an array signs, and any of them verifies. Each must be at least 32 characters.
   */
  secret?: CookieSecret
  /** The HMAC hash the secret signs with. Defaults to `SHA-256`. */
  algorithm?: CookieSigningAlgorithm
  /** What every cookie a server sets starts from, and how cookies read from a request are decoded. */
  parseOptions?: CookieParseOptions
}

/**
 * Configures the cookies of every server of the application: `.cookie(k => k.secret(...))`. A fluent method wins over
 * the same setting of {@link CookieBuilder.config}.
 */
export class CookieBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'cookie'

  #config: Partial<CookieOptions> | undefined
  #enabled: boolean | undefined
  #secret: CookieSecret | undefined
  #signer: CookieSigner | InjectionToken<CookieSigner> | undefined
  #algorithm: CookieSigningAlgorithm | undefined
  #parseOptions: CookieParseOptions | undefined

  /**
   * Reads the settings from a node of the configuration tree, e.g. `config.app.cookie`. A {@link signer} replaces both
   * the node's secret and its algorithm.
   */
  config(config: Partial<CookieOptions>): this {
    this.#config = config
    return this
  }

  /**
   * Turns cookies on or off. When off, reading or setting one throws `ErrCookiesDisabled`, and a scheme that keeps its
   * session in a cookie refuses to start.
   */
  enabled(enabled: boolean): this {
    this.#enabled = enabled
    return this
  }

  /**
   * The secret signed cookies are signed with. An array rotates: the first signs, and any of them verifies.
   *
   * @throws ErrCookieConfiguration when the server starts, if a secret is shorter than 32 characters or a
   * {@link signer} is set too.
   */
  secret(secret: CookieSecret): this {
    this.#secret = secret
    return this
  }

  /**
   * Signs with a signer of the application's own, given as the instance or as the container key it resolves from.
   *
   * @throws ErrCookieConfiguration when the server starts, if the key resolves to nothing, or a {@link secret} or an
   *   {@link algorithm} is set too.
   */
  signer(signer: CookieSigner | InjectionToken<CookieSigner>): this {
    this.#signer = signer
    return this
  }

  /**
   * The HMAC hash a {@link secret} signs with, and a secret handed to a single call.
   *
   * @throws ErrCookieConfiguration when the server starts, if a {@link signer} is set too.
   */
  algorithm(algorithm: CookieSigningAlgorithm): this {
    this.#algorithm = algorithm
    return this
  }

  /** What every cookie a server sets starts from, and how cookies read from a request are decoded. */
  parseOptions(options: CookieParseOptions): this {
    this.#parseOptions = options
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    // What the engine builds each server's cookie support from, ahead of everything `.use(...)` registers.
    kit.container.bind(kCookieSettings, t => t.toValue(this.#settings()).lifetime(Scopes.SINGLETON).internal())
  }

  #settings(): CookiePluginOptions {
    return {
      enabled: this.#enabled ?? this.#config?.enabled ?? true,
      signer: this.#signer,
      // A signer written in code is the last word over a secret and an algorithm the configuration carries.
      secret: this.#secret ?? (this.#signer === undefined ? this.#config?.secret : undefined),
      algorithm: this.#algorithm ?? (this.#signer === undefined ? this.#config?.algorithm : undefined),
      parseOptions: this.#parseOptions ?? this.#config?.parseOptions,
    }
  }
}
