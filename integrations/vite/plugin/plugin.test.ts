import { access, readFile, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ErrConfiguration } from '@caffeinejs/http'
import { createBuilder, resolveConfig } from 'vite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { FrontEndBuild } from '../contract.js'
import { createProject, type Project } from '../project.testkit.js'
import { caffeine } from './plugin.js'

async function build(root: string): Promise<void> {
  await (await createBuilder({ root }, null)).buildApp()
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  )
}

async function recordIn(root: string, directory = 'dist'): Promise<FrontEndBuild> {
  return JSON.parse(await readFile(join(root, directory, 'client', '.vite', 'caffeine.json'), 'utf8')) as FrontEndBuild
}

/** Whether each URL of the record names a file in the client directory, which is served at `base`. */
async function namedFiles(root: string, record: FrontEndBuild, directory = 'dist'): Promise<boolean[]> {
  return Promise.all(
    [...record.scripts, ...record.preloads, ...record.styles].map(url =>
      exists(join(root, directory, 'client', url.slice(record.base.length))),
    ),
  )
}

describe('caffeine', { timeout: 60_000 }, () => {
  let project: Project

  beforeEach(async () => {
    project = await createProject()
  })

  afterEach(async () => {
    await project.remove()
  })

  it("builds the browser's files and the server's together", async () => {
    await build(project.root)

    const { render } = (await import(pathToFileURL(join(project.root, 'dist/server/entry.mjs')).href)) as {
      render: () => string
    }
    const record = await recordIn(project.root)

    expect(render()).toBe('one')
    expect(record.scripts).toHaveLength(1)
    expect(record.styles).toHaveLength(1)
    expect(await namedFiles(project.root, record)).toEqual([true, true])
    expect(await exists(join(project.root, 'dist/client/static.manifest.json'))).toBe(true)
  })

  it('builds into the folder the Vite config sets', async () => {
    await project.configure("build: { outDir: 'site' },")

    await build(project.root)

    expect(await exists(join(project.root, 'site/server/entry.mjs'))).toBe(true)
    expect(await namedFiles(project.root, await recordIn(project.root, 'site'), 'site')).toEqual([true, true])
    expect(await exists(join(project.root, 'dist'))).toBe(false)
  })

  it.each(['', './'])('refuses a relative base, which nested pages could not use (%j)', async base => {
    await expect(
      resolveConfig(
        {
          root: project.root,
          configFile: false,
          base,
          logLevel: 'silent',
          plugins: [caffeine({ client: 'web/client.js', server: 'web/server.js' })],
        },
        'build',
      ),
    ).rejects.toBeInstanceOf(ErrConfiguration)
  })

  it("records the page's files when the browser build has several outputs", async () => {
    await project.configure(`environments: {
      client: {
        build: {
          rolldownOptions: {
            output: [{ entryFileNames: 'first-[hash].js' }, { entryFileNames: 'second-[hash].js' }],
          },
        },
      },
    },`)

    await build(project.root)

    const record = await recordIn(project.root)
    expect(record.scripts).toHaveLength(1)
    expect(await namedFiles(project.root, record)).toEqual([true, true])
  })

  it("links a component's CSS when cssCodeSplit is off", async () => {
    await project.write('web/client.js', "import './shared.js'\nimport './component.css'\n")
    await project.write('web/component.css', 'p { color: red }\n')
    await project.configure('build: { cssCodeSplit: false },')

    await build(project.root)

    const record = await recordIn(project.root)
    expect(record.styles).toHaveLength(2)
    expect(await namedFiles(project.root, record)).toEqual([true, true, true])
  })

  it.each([false, true])(
    'finds an entry that links to another folder (preserveSymlinks: %s)',
    async preserveSymlinks => {
      await project.write('packages/ui/client.js', 'globalThis.ui = 1\n')
      await project.write('packages/ui/styles.css', 'p { color: red }\n')
      for (const file of ['client.js', 'styles.css']) {
        await rm(join(project.root, 'web', file))
        await symlink(join(project.root, 'packages/ui', file), join(project.root, 'web', file))
      }
      await project.configure(`resolve: { preserveSymlinks: ${preserveSymlinks} },`)

      await build(project.root)

      const record = await recordIn(project.root)
      expect(record.scripts).toHaveLength(1)
      expect(record.styles).toHaveLength(1)
      expect(await namedFiles(project.root, record)).toEqual([true, true])
    },
  )

  it('stops the build on an entry it cannot find in what Vite built', async () => {
    const builder = await createBuilder(
      {
        root: project.root,
        configFile: false,
        logLevel: 'silent',
        // Vite finds `web/client.js` for it, and lists it under that name.
        plugins: [caffeine({ client: 'web/client', server: 'web/server.js' })],
      },
      null,
    )

    // Rolldown wraps what a plugin throws, and replaces its code.
    await expect(builder.buildApp()).rejects.toHaveProperty('errors.0', expect.any(ErrConfiguration))
  })

  it('leaves public/ out, which development would not serve', async () => {
    await project.write('public/robots.txt', 'User-agent: *\n')

    await build(project.root)
    expect(await exists(join(project.root, 'dist/client/robots.txt'))).toBe(false)

    await project.configure("publicDir: 'public',")
    await build(project.root)
    expect(await exists(join(project.root, 'dist/client/robots.txt'))).toBe(true)
  })
})
