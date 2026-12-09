/** A runtime the `@caffeinejs/http` suites run on. */
export type Runtime = 'node' | 'bun'

/** The runtime running this suite. */
export const RUNTIME: Runtime = 'Bun' in globalThis ? 'bun' : 'node'

/** Whether this suite runs on one of `runtimes`: `it.runIf(on('node'))`, `{ fails: on('bun') }`. */
export function on(...runtimes: Runtime[]): boolean {
  return runtimes.includes(RUNTIME)
}
