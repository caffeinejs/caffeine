import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { MountOptions, ResolvedStatic, StaticOptions, StaticRoot } from './config.js'

/** The method that turns a {@link StaticBuilder} into the {@link ResolvedStatic} it describes. */
export const kBuild = Symbol('caffeine.static.build')

/** Configures static file serving, one mount for each {@link StaticBuilder.serve} call. */
export class StaticBuilder {
  #mounts: Array<ResolvedStatic['mounts'][number]> = []
  #config: Partial<StaticOptions> | undefined
  #allowProduction = false

  /**
   * Reads the mounts from a node of the configuration tree, such as `config.app.static`. Ignored when `.serve(...)` is
   * called too.
   */
  config(config: Partial<StaticOptions>): this {
    this.#config = config
    return this
  }

  /** Adds a mount that serves the directory `root`, resolved against the working directory when it is relative. */
  serve(root: StaticRoot, options: MountOptions = {}): this {
    this.#mounts.push({ root: resolveRoot(root), options: { ...options } })
    return this
  }

  /**
   * Allows a `mode: 'scan'` mount in production, which is refused otherwise. Prefer serving what `buildStatic()`
   * writes: a scan serves no compressed variant.
   */
  allowProduction(): this {
    this.#allowProduction = true
    return this
  }

  [kBuild](): ResolvedStatic {
    const configured = this.#mounts.length > 0 || this.#config?.mounts === undefined ? undefined : this.#config.mounts

    return {
      mounts: configured?.map(({ root, ...options }) => ({ root: resolveRoot(root), options })) ?? [...this.#mounts],
      allowProduction: this.#allowProduction,
    }
  }
}

/** Makes a root absolute, the form every mount is compared and resolved in. */
export function resolveRoot(root: StaticRoot): string {
  return resolve(root instanceof URL ? fileURLToPath(root) : root)
}
