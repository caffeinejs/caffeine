import type { InferConfig, SchemaSatisfies } from '../config/types.js'
import type { LoggerConfig } from '../logger/config.js'
import { $t } from '../schema/t.js'

/** The schema of the logger's configuration block, satisfying {@link LoggerConfig}. */
export const LoggerConfigSchema = $t.Object({
  level: $t.Optional($t.String()),
  enabled: $t.Optional($t.Boolean()),
})

type _Satisfies = SchemaSatisfies<LoggerConfig, InferConfig<typeof LoggerConfigSchema>>
