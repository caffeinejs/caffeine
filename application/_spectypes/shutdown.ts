import type { InferConfig, SchemaSatisfies } from '../config/types.js'
import { $t } from '../schema/t.js'
import type { ShutdownConfig } from '../shutdown/shutdown_options.js'
import { SHUTDOWN_SIGNALS } from '../shutdown/signals.js'

/** The schema of the shutdown configuration block, satisfying {@link ShutdownConfig}. */
export const ShutdownConfigSchema = $t.Object({
  // No member has a default here: the defaults depend on where the process runs.
  drainDelay: $t.Optional($t.Duration()),
  shutdownTimeout: $t.Optional($t.Duration()),
  terminationGracePeriod: $t.Optional($t.Duration()),
  // `$t.List` rather than `$t.Array`: `SHUTDOWN__SIGNALS=SIGTERM,SIGINT` should be two signals, not one signal
  // with a comma in its name.
  signals: $t.Optional($t.Union([$t.Literal(false), $t.List($t.UnionEnum(SHUTDOWN_SIGNALS))])),
})

type _Satisfies = SchemaSatisfies<ShutdownConfig, InferConfig<typeof ShutdownConfigSchema>>
