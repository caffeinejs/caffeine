import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { builtFrontEnd } from './built.js'

describe('builtFrontEnd()', () => {
  let directory: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'caffeine-react-ssr-'))
    await mkdir(join(directory, 'client/.vite'), { recursive: true })
    await mkdir(join(directory, 'server'))
    await writeFile(join(directory, 'server/entry-server.js'), 'export {}')
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it('names the stylesheet a component imports too, which Vite takes out of the script', async () => {
    await writeFile(
      join(directory, 'client/.vite/manifest.json'),
      JSON.stringify({
        'web/shell/entry-client.tsx': { file: 'assets/entry.js', css: ['assets/entry.css'] },
        'web/styles.css': { file: 'assets/styles.css' },
      }),
    )

    const { scripts, stylesheets } = await (await builtFrontEnd(directory)).load()

    expect(scripts).toEqual(['/assets/entry.js'])
    expect(stylesheets).toEqual(['/assets/styles.css', '/assets/entry.css'])
  })

  it('names the stylesheets of the chunks the script imports, each once and before its own', async () => {
    await writeFile(
      join(directory, 'client/.vite/manifest.json'),
      JSON.stringify({
        'web/shell/entry-client.tsx': {
          file: 'assets/entry.js',
          css: ['assets/entry.css'],
          imports: ['_form.js', '_button.js'],
        },
        '_form.js': { file: 'assets/form.js', css: ['assets/form.css'], imports: ['_button.js'] },
        '_button.js': { file: 'assets/button.js', css: ['assets/button.css'] },
        'web/styles.css': { file: 'assets/styles.css' },
      }),
    )

    const { stylesheets } = await (await builtFrontEnd(directory)).load()

    expect(stylesheets).toEqual(['/assets/styles.css', '/assets/button.css', '/assets/form.css', '/assets/entry.css'])
  })
})
