import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

// A feature is loaded only by an application that imports it. What another package needs from one belongs in a shared
// module: an import of the feature itself loads its codecs, plugins and decorators for an application without it.

const run = promisify(execFile)
const root = fileURLToPath(new URL('..', import.meta.url))

// In a process of its own, so that no module is in the cache before `specifier` is imported.
async function compressionModulesLoadedBy(specifier: string): Promise<string[]> {
  const script = `
    import { registerHooks } from 'node:module'
    const loaded = []
    registerHooks({
      load(url, context, next) {
        if (url.includes('/core/compress/')) loaded.push(url)
        return next(url, context)
      },
    })
    await import(${JSON.stringify(specifier)})
    process.stdout.write(JSON.stringify(loaded), () => process.exit())
  `
  const { stdout } = await run(process.execPath, ['--input-type=module', '--eval', script], { cwd: root })

  return JSON.parse(stdout) as string[]
}

describe('compression', { timeout: 30_000 }, () => {
  it.each(['@caffeinejs/http', '@caffeinejs/caching/http', '@caffeinejs/static'])(
    'is not loaded by an application that imports %s alone',
    async specifier => {
      expect(await compressionModulesLoadedBy(specifier)).toEqual([])
    },
  )

  // Without this, a renamed directory would leave the cases above passing on nothing.
  it('is loaded by its own import', async () => {
    expect(await compressionModulesLoadedBy('@caffeinejs/http/compress')).toContainEqual(
      expect.stringContaining('/core/compress/compress.js'),
    )
  })
})
