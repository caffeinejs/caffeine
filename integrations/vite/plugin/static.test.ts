import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

import { readManifest, type StaticManifest } from '@caffeinejs/static'
import { ErrStaticBuild } from '@caffeinejs/static/build'
import { build, createServer, type InlineConfig, type Plugin, type Rolldown } from 'vite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { caffeineStatic } from './static.js'

type Manifest = StaticManifest['files']

const JS = /^assets\/index-[\w-]+\.js$/

/** Values pushed by one side, awaited one at a time by the other, none lost when pushed before it is awaited. */
function queue<T>() {
  const items: T[] = []
  const waiters: ((item: T) => void)[] = []
  return {
    push(item: T): void {
      const waiter = waiters.shift()
      if (waiter) {
        waiter(item)
      } else {
        items.push(item)
      }
    },
    next(): Promise<T> {
      return items.length > 0 ? Promise.resolve(items.shift()!) : new Promise(resolve => waiters.push(resolve))
    },
  }
}

describe('caffeineStatic', () => {
  let project: string

  beforeEach(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-vite-')))
    await writeFile(join(project, 'index.html'), '<!doctype html><script type="module" src="/main.js"></script>\n')
    await writeFile(join(project, 'main.js'), "console.log('hi')\n".repeat(100))
  })

  afterEach(async () => {
    await rm(project, { recursive: true, force: true })
  })

  function config(extra: InlineConfig = {}): InlineConfig {
    return { root: project, configFile: false, logLevel: 'silent', ...extra }
  }

  async function manifestOf(dir: string): Promise<Manifest> {
    return (await readManifest(dir)).files
  }

  async function manifestKeys(dir: string): Promise<string[]> {
    return Object.keys(await manifestOf(dir))
  }

  function variantsOf(manifest: Manifest): string[][] {
    return Object.values(manifest).map(file => Object.keys(file.variants).sort())
  }

  /** Replaces main.js in one rename, so a watcher sees one change. */
  async function replaceMain(text: string): Promise<void> {
    await writeFile(join(project, 'main.js.tmp'), text)
    await rename(join(project, 'main.js.tmp'), join(project, 'main.js'))
  }

  /**
   * Starts a watch build. A recorder sorted after caffeineStatic reads each manifest as soon as it is written, before a
   * later rebuild can empty dist; its closeBundle runs once Vite has reported the rebuild done.
   */
  async function watchBuilds(plugins: Plugin[]) {
    const manifests = queue<Manifest>()
    const closes = queue<void>()
    const errors = queue<Error>()
    const recorder: Plugin = {
      name: 'recorder',
      enforce: 'post',
      writeBundle: {
        order: 'post',
        async handler() {
          manifests.push(await manifestOf(join(project, 'dist')))
        },
      },
      closeBundle() {
        closes.push()
      },
    }
    const watcher = (await build(
      config({ build: { watch: {} }, plugins: [...plugins, recorder] }),
    )) as Rolldown.RolldownWatcher
    watcher.on('event', event => {
      if (event.code === 'ERROR') {
        errors.push(event.error)
      }
    })
    return { watcher, next: () => manifests.next(), closed: () => closes.next(), failed: () => errors.next() }
  }

  async function builtFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true })
    return entries
      .filter(entry => entry.isFile())
      .map(entry => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'))
      .filter(path => path !== 'static.manifest.json' && !path.startsWith('.static-variants/'))
      .sort()
  }

  it('a vite build leaves a manifest listing every file it wrote', async () => {
    await build(config({ build: { outDir: 'site' }, plugins: [caffeineStatic()] }))

    const dist = join(project, 'site')
    const manifest = await manifestOf(dist)
    expect(Object.keys(manifest)).toEqual([expect.stringMatching(JS), 'index.html'])
    expect(Object.keys(manifest)).toEqual(await builtFiles(dist))
    expect(variantsOf(manifest)).toEqual([['br', 'gzip', 'zstd'], []])
  })

  it('does not compress a vite build with compress false', async () => {
    await build(config({ plugins: [caffeineStatic({ compress: false })] }))

    expect(variantsOf(await manifestOf(join(project, 'dist')))).toEqual([[], []])
  })

  it('runs after the other plugins have written, so files they add are in the manifest', async () => {
    const late: Plugin = {
      name: 'late',
      writeBundle: {
        order: 'post',
        async handler(output) {
          await writeFile(join(output.dir ?? '', 'late.txt'), 'late\n')
        },
      },
    }
    await build(config({ plugins: [caffeineStatic(), late] }))

    expect(await manifestKeys(join(project, 'dist'))).toEqual([expect.stringMatching(JS), 'index.html', 'late.txt'])
  })

  it('writes no manifest when a later plugin fails to write, and keeps its error', async () => {
    const failing: Plugin = {
      name: 'failing',
      writeBundle: {
        order: 'post',
        handler() {
          throw new Error('late write failed')
        },
      },
    }

    const error = await build(config({ plugins: [caffeineStatic(), failing] })).then(
      () => undefined,
      (err: unknown) => err,
    )
    expect((error as Error).message).toContain('late write failed')
    expect(existsSync(join(project, 'dist', 'static.manifest.json'))).toBe(false)
  })

  it('fails the vite build when the static build fails', async () => {
    await mkdir(join(project, 'public'))
    await writeFile(join(project, 'public', 'blob.xyz'), 'x')

    const error = await build(config({ plugins: [caffeineStatic()] })).then(
      () => undefined,
      (err: unknown) => err,
    )
    // Rolldown wraps a plugin's error in one that lists it.
    const [cause] = (error as { errors: unknown[] }).errors
    expect(cause).toBeInstanceOf(ErrStaticBuild)
    expect((cause as Error).message).toContain('blob.xyz')
  })

  it('passes its options to the static build, so exclude leaves files out of the manifest', async () => {
    await build(config({ plugins: [caffeineStatic({ exclude: ['assets/*'] })] }))

    expect(await manifestKeys(join(project, 'dist'))).toEqual(['index.html'])
  })

  it('lists the directory the bundle was written to, when the rolldown options move it', async () => {
    await build(
      config({ build: { rolldownOptions: { output: { dir: join(project, 'site') } } }, plugins: [caffeineStatic()] }),
    )

    expect(await manifestKeys(join(project, 'site'))).toEqual([expect.stringMatching(JS), 'index.html'])
  })

  it('resolves a relative output directory as rolldown does, from the working directory', async () => {
    // A root deeper than the climb from the working directory, so resolving from it cannot land in the same place.
    const nested = join(project, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j')
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'index.html'), '<!doctype html>\n')
    const dir = relative(process.cwd(), join(project, 'site'))
    await build(config({ root: nested, build: { rolldownOptions: { output: { dir } } }, plugins: [caffeineStatic()] }))

    expect(await manifestKeys(join(project, 'site'))).toEqual(['index.html'])
  })

  async function staleOutput(): Promise<void> {
    await mkdir(join(project, 'dist'))
    await writeFile(join(project, 'dist', 'index.html'), '<!doctype html>\n')
  }

  it('writes no manifest from the dev server, which serves the source tree', async () => {
    await staleOutput()
    const server = await createServer(
      config({ plugins: [caffeineStatic()], server: { middlewareMode: true, ws: false } }),
    )
    await server.close()

    expect(existsSync(join(project, 'dist', 'static.manifest.json'))).toBe(false)
  })

  it('writes no manifest over a server-side build, which no browser fetches', async () => {
    await writeFile(join(project, 'entry.js'), 'export const x = 1\n')
    await build(config({ build: { ssr: 'entry.js', outDir: 'server' }, plugins: [caffeineStatic()] }))

    const server = join(project, 'server')
    expect(await builtFiles(server)).toHaveLength(1)
    expect(existsSync(join(server, 'static.manifest.json'))).toBe(false)
  })

  it('writes no manifest when the build writes nothing, so a stale directory is never listed', async () => {
    await staleOutput()
    await build(config({ build: { write: false }, plugins: [caffeineStatic()] }))

    expect(existsSync(join(project, 'dist', 'static.manifest.json'))).toBe(false)
  })

  it('writes no manifest after a failed build and keeps the build error', async () => {
    await staleOutput()
    await writeFile(join(project, 'main.js'), "import './missing.js'\n")

    const error = await build(config({ plugins: [caffeineStatic()] })).then(
      () => undefined,
      (err: unknown) => err,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(ErrStaticBuild)
    expect((error as Error).message).toContain('missing.js')
    expect(existsSync(join(project, 'dist', 'static.manifest.json'))).toBe(false)
  })

  it('rewrites the manifest after each watch rebuild, uncompressed', { timeout: 30_000 }, async () => {
    const { watcher, next, closed } = await watchBuilds([caffeineStatic()])
    try {
      const first = await next()
      expect(Object.keys(first)).toEqual([expect.stringMatching(JS), 'index.html'])
      expect(variantsOf(first)).toEqual([[], []])

      await closed()
      await replaceMain("console.log('bye')\n".repeat(100))

      const second = await next()
      expect(Object.keys(second)).toEqual([expect.stringMatching(JS), 'index.html'])
      expect(Object.keys(second)[0]).not.toBe(Object.keys(first)[0])
      expect(variantsOf(second)).toEqual([[], []])
    } finally {
      await watcher.close()
    }
  })

  it('keeps watching after a static build fails', { timeout: 30_000 }, async () => {
    let emitted = false
    const blob: Plugin = {
      name: 'blob',
      generateBundle() {
        if (!emitted) {
          emitted = true
          // An extension nothing types, so the first static build throws.
          this.emitFile({ type: 'asset', fileName: 'blob.xyz', source: 'x' })
        }
      },
    }
    const { watcher, next, failed } = await watchBuilds([blob, caffeineStatic()])
    try {
      expect((await failed()).message).toContain('blob.xyz')
      await replaceMain("console.log('bye')\n".repeat(100))

      expect(Object.keys(await next())).toEqual([expect.stringMatching(JS), 'index.html'])
    } finally {
      await watcher.close()
    }
  })

  it('writes no manifest under watch when the build writes nothing', { timeout: 30_000 }, async () => {
    await staleOutput()
    const watcher = (await build(
      config({ build: { watch: {}, write: false }, plugins: [caffeineStatic()] }),
    )) as Rolldown.RolldownWatcher
    try {
      await new Promise<void>((resolve, reject) => {
        watcher.on('event', event => {
          if (event.code === 'BUNDLE_END') {
            resolve()
          } else if (event.code === 'ERROR') {
            reject(event.error)
          }
        })
      })
    } finally {
      await watcher.close()
    }

    expect(existsSync(join(project, 'dist', 'static.manifest.json'))).toBe(false)
  })

  it('compresses under watch when compress is true', { timeout: 30_000 }, async () => {
    const { watcher, next } = await watchBuilds([caffeineStatic({ compress: true })])
    try {
      expect(variantsOf(await next())).toEqual([['br', 'gzip', 'zstd'], []])
    } finally {
      await watcher.close()
    }
  })
})
