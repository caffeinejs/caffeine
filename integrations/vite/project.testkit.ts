import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildStatic } from '@caffeinejs/static/build'

import { BUILD_FILE, CLIENT_DIRECTORY, SERVER_DIRECTORY, SERVER_FILE, type FrontEndBuild } from './contract.js'

export interface Project {
  readonly root: string
  write(path: string, text: string): Promise<void>
  /** Writes the Vite config, with `config` and `plugins` placed in it as text. */
  configure(config?: string, plugins?: string): Promise<void>
  remove(): Promise<void>
}

const PLUGIN = fileURLToPath(new URL('./plugin/index.ts', import.meta.url))
const VITE = dirname(createRequire(import.meta.url).resolve('vite/package.json'))

/** A project Vite can serve and build, configured with `config` and `plugins`. */
export async function createProject(config?: string, plugins?: string): Promise<Project> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-vite-')))

  const write = async (path: string, text: string): Promise<void> => {
    const file = join(root, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }

  const configure = async (config = '', plugins = ''): Promise<void> => {
    await write(
      'vite.config.mjs',
      `import { caffeine } from ${JSON.stringify(PLUGIN)}

export default {
  plugins: [caffeine({ client: './web/client.js', server: 'web/server.js', styles: ['web/styles.css'] }), ${plugins}],
  logLevel: 'silent',
  ${config}
}
`,
    )
  }

  await mkdir(join(root, 'node_modules'))
  await symlink(VITE, join(root, 'node_modules', 'vite'), 'dir')
  await write('web/client.js', "import './shared.js'\n")
  await write('web/shared.js', 'export const shared = 1\n')
  await write('web/styles.css', 'body { margin: 0 }\n')
  await write('web/photo.png', 'not a real picture')
  await write('web/server.js', "export const render = () => 'one'\n")
  await configure(config, plugins)

  return { root, write, configure, remove: () => rm(root, { recursive: true, force: true }) }
}

export interface Build {
  /** The build folder, absolute. */
  readonly outDir: string
  remove(): Promise<void>
}

/** A build `vite build` could have written, made by hand: `base` is where its pages look for the files. */
export async function createBuild(base = '/'): Promise<Build> {
  const outDir = await realpath(await mkdtemp(join(tmpdir(), 'caffeine-vite-build-')))
  const client = join(outDir, CLIENT_DIRECTORY)
  const record: FrontEndBuild = {
    base,
    scripts: [`${base}assets/app-1a2b.js`],
    preloads: [`${base}assets/shared-5e6f.js`],
    styles: [`${base}assets/styles-3c4d.css`],
  }

  const write = async (file: string, text: string): Promise<void> => {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }

  await write(join(client, 'assets/app-1a2b.js'), 'console.log("app")\n')
  await write(join(client, 'assets/shared-5e6f.js'), 'export const shared = 1\n')
  await write(join(client, 'assets/styles-3c4d.css'), 'body { margin: 0 }\n')
  await write(join(client, 'robots.txt'), 'User-agent: *\n')
  await write(join(client, BUILD_FILE), JSON.stringify(record))
  await write(join(outDir, SERVER_DIRECTORY, SERVER_FILE), "export const render = () => 'built'\n")
  await buildStatic({ root: client })

  return { outDir, remove: () => rm(outDir, { recursive: true, force: true }) }
}
