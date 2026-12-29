import { resolve } from 'node:path'

import { buildStatic, type BuildOptions } from '@caffeinejs/static/build'
import type { Plugin } from 'vite'

/** {@link caffeineStatic}'s options: {@link BuildOptions} but `root`, which is the client build's output directory. */
export interface CaffeineStaticOptions extends Omit<BuildOptions, 'root'> {
  /** Writes compressed variants. Default `true`, but `false` under `vite build --watch`. */
  readonly compress?: boolean
}

/** Runs `buildStatic` on the client build's output directory each time Vite writes it. */
export function caffeineStatic(options: CaffeineStaticOptions = {}): Plugin {
  return {
    name: 'caffeine:static',
    enforce: 'post',
    applyToEnvironment: environment => environment.config.consumer === 'client',
    writeBundle: {
      order: 'post',
      async handler(output) {
        const { root, build } = this.environment.config
        if (!build.write) {
          return
        }
        await buildStatic({
          ...options,
          compress: options.compress ?? !build.watch,
          // Rolldown writes a relative output.dir under the working directory, not under Vite's root.
          root: output.dir === undefined ? resolve(root, build.outDir) : resolve(output.dir),
        })
      },
    },
  }
}
