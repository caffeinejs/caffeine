import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    /** The front end built for this run, outside what `npm run build` writes. */
    build: string
  }
}

const OUT = 'dist/test'

/**
 * Builds the front end from the current sources on every run, so an earlier build cannot stand in for them.
 *
 * Into a directory of its own, so a run never replaces the files a running server serves. It stays inside the example,
 * since the server build imports `react` from its `node_modules`.
 */
export default function setup(project: TestProject): void {
  const cwd = dirname(fileURLToPath(import.meta.url))

  execFileSync('npx', ['vite', 'build', '--app'], {
    cwd,
    stdio: 'inherit',
    // Vitest sets NODE_ENV to `test`, which would build React for development.
    env: { ...process.env, NODE_ENV: 'production', REACT_SSR_OUT_DIR: OUT },
  })
  project.provide('build', join(cwd, OUT))
}
