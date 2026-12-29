import type { Static } from '@sinclair/typebox'

import type { moduleGraphConfigSchema } from './config_schema.js'

/** Settings of the module graph generator. */
export type ModuleGraphConfig = Static<typeof moduleGraphConfigSchema> & {
  /** Maps a folder name to the `name` of its generated module. Only a TypeScript or JavaScript config can set it. */
  moduleName?: (name: string) => string
}

export interface CaffeineConfig {
  modules?: ModuleGraphConfig
}

export function defineConfig(config: CaffeineConfig): CaffeineConfig {
  return config
}
