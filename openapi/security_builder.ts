import type { OpenAPISecurityOptions } from './options.js'

/**
 * Configures who may read the document, by the names of schemes and policies the application registers. With no role
 * and no policy, it asks for what a bare `@Authorize()` does.
 */
export class OpenAPISecurityBuilder {
  #schemes: string[] = []
  #roles: string[] = []
  #policy: string[] = []

  /** Which authentication schemes may authenticate the caller, by the names given to `Authentication(...)`. */
  schemes(...names: string[]): this {
    this.#schemes.push(...names)
    return this
  }

  /** Roles the caller must hold, on top of being authenticated. */
  roles(...names: string[]): this {
    this.#roles.push(...names)
    return this
  }

  /** Named authorization policies the caller must satisfy, registered via `Authorization(...)`. */
  policy(...names: string[]): this {
    this.#policy.push(...names)
    return this
  }

  /** The resolved options. */
  build(): OpenAPISecurityOptions {
    return {
      ...(this.#schemes.length > 0 ? { schemes: [...this.#schemes] } : {}),
      ...(this.#roles.length > 0 ? { roles: [...this.#roles] } : {}),
      ...(this.#policy.length > 0 ? { policy: [...this.#policy] } : {}),
    }
  }
}
