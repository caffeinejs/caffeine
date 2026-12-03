import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const run = promisify(execFile)
const pkg = fileURLToPath(new URL('..', import.meta.url))
const root = join(pkg, '..')
const require = createRequire(import.meta.url)
const tsc = join(dirname(require.resolve('typescript/package.json')), 'bin', 'tsc')

// A consumer outside the repository, over a copy of the built package: only there does its `exports` map decide which of
// its types the compiler may name.
describe('a package that emits declarations', { timeout: 60_000 }, () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'caffeine-o11y-'))
    const modules = join(dir, 'node_modules')
    const installed = join(modules, '@caffeinejs', 'o11y')
    await mkdir(installed, { recursive: true })
    await mkdir(join(modules, '@opentelemetry'))
    await cp(join(pkg, 'dist'), join(installed, 'dist'), { recursive: true })
    await cp(join(pkg, 'package.json'), join(installed, 'package.json'))
    for (const name of ['di', 'std', 'application', 'http']) {
      await symlink(join(root, name), join(modules, '@caffeinejs', name), 'junction')
    }
    await symlink(
      dirname(dirname(require.resolve('@opentelemetry/api'))),
      join(modules, '@opentelemetry', 'api'),
      'junction',
    )
    await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
    await writeFile(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          declaration: true,
          emitDeclarationOnly: true,
          outDir: 'out',
          target: 'es2022',
          module: 'nodenext',
          lib: ['esnext', 'esnext.decorators', 'decorators', 'dom'],
          types: [],
          skipLibCheck: true,
        },
        files: ['shared.ts'],
      }),
    )
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('can export a decorator kept in a constant', async () => {
    await writeFile(
      join(dir, 'shared.ts'),
      `import { Counted, InFlightCounted, Timed, Traced } from '@caffeinejs/o11y/aop'
export const counted = Counted({ name: 'shop.orders' })
export const countedItems = Counted({ name: 'shop.items', value: (items: string[]) => items.length })
export const inFlight = InFlightCounted({ name: 'shop.active_orders' })
export const inFlightItems = InFlightCounted({ name: 'shop.active_orders', attributes: (items: string[]) => ({ 'shop.items': items.length }) })
export const timed = Timed({ name: 'shop.order.duration' })
export const timedItems = Timed({ name: 'shop.order.duration', attributes: (items: string[]) => ({ 'shop.items': items.length }) })
export const traced = Traced()
export const tracedItems = Traced({ attributes: (items: string[]) => ({ 'shop.items': items.length }) })
`,
    )

    const output = await run(process.execPath, [tsc, '--project', dir, '--pretty', 'false']).then(
      () => '',
      (err: { stdout: string; message: string }) => err.stdout || err.message,
    )

    expect(output).toBe('')
  })
})
