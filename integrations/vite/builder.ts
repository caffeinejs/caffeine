import { resolve } from 'node:path'

/** What `vite()` runs on, resolved. */
export interface ViteOptions {
  /** Absolute. */
  readonly root: string
  /** Absolute. */
  readonly outDir: string
  readonly dev: boolean
}

export const kBuild: unique symbol = Symbol('caffeine.vite.build')

/** Authors what `vite()` serves: where the project and its build are, and whether Vite serves the front end. */
export class ViteBuilder {
  #root: string | undefined
  #outDir: string | undefined
  #dev: boolean | undefined

  /** The directory that holds `vite.config.ts`, which is Vite's root. Default: the working directory. */
  root(directory: string): this {
    this.#root = directory
    return this
  }

  /** The folder `vite build` writes, from the root: `build.outDir` in `vite.config.ts`. Default `'dist'`. */
  outDir(directory: string): this {
    this.#outDir = directory
    return this
  }

  /** Whether Vite serves the front end, rather than the build. Default: unless `NODE_ENV` is `production`. */
  dev(dev: boolean): this {
    this.#dev = dev
    return this
  }

  [kBuild](): ViteOptions {
    const root = resolve(this.#root ?? '.')

    return {
      root,
      outDir: resolve(root, this.#outDir ?? 'dist'),
      dev: this.#dev ?? process.env.NODE_ENV !== 'production',
    }
  }
}
