import type { Scheduler } from './scheduler.js'

/** What `Scheduler.add` takes. Only the types check it: `npm run test:typecheck`. */

declare const scheduler: Scheduler

scheduler.add('a', '0 3 * * *', (_, context) => void context.region.toUpperCase(), { context: { region: 'eu' } })

scheduler.add('a', '0 3 * * *', run => void run.signal)

// @ts-expect-error — the function needs a context and none is given.
scheduler.add('a', '0 3 * * *', (_, context: { region: string }) => void context.region)

// @ts-expect-error — the context is of another type.
scheduler.add('a', '0 3 * * *', (_, context: { region: string }) => void context.region, { context: { region: 1 } })
