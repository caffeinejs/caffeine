import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildStatic } from '@caffeinejs/static/build'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    /** The site built for this run, outside `site/.vitepress/dist`. */
    site: string
  }
}

/**
 * Builds the site from the current sources into a directory of its own, and removes it after the run.
 *
 * From the sources every run, so an earlier build cannot stand in for them. In its own directory, so a run never
 * touches the output a dev server is serving.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const cwd = dirname(fileURLToPath(import.meta.url))
  const site = await mkdtemp(join(tmpdir(), 'caffeine-blog-'))

  execFileSync('npx', ['vitepress', 'build', 'site', '--outDir', site], { cwd, stdio: 'inherit' })
  await buildStatic({ root: site })
  project.provide('site', site)

  return () => rm(site, { recursive: true, force: true })
}
