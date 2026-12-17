import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { expect, inject, it, onTestFinished, vi } from 'vitest'

import { buildApp } from '../../src/app.js'
import { builtFrontEnd } from '../../src/front_end/built.js'

// Types for jsdom would bring the DOM library into every package's tests: the browser is driven untyped.
const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string, options: object) => any }

it('makes the page the server rendered interactive', async () => {
  const build = inject('build')
  const app = buildApp(await builtFrontEnd(build))
  onTestFinished(() => app.close())
  await app.bootstrap()

  const { window } = new JSDOM(await (await app.request('/products/espresso')).text(), {
    url: 'http://127.0.0.1:9030/products/espresso',
  })
  const { document } = window
  const heading = document.querySelector('h1')
  const reported = vi.fn()
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  // What React calls when the two sides do not agree.
  vi.stubGlobal('reportError', reported)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })

  const manifest = JSON.parse(await readFile(join(build, 'client/.vite/manifest.json'), 'utf8'))
  await import(
    /* @vite-ignore */ pathToFileURL(join(build, 'client', manifest['web/shell/entry-client.tsx'].file)).href
  )

  await vi.waitFor(() => {
    const output = document.querySelector('output')!
    if (output.textContent === '1') {
      ;[...document.querySelectorAll('button')].find(button => button.textContent === '+')!.click()
    }
    expect(output.textContent).toBe('2')
  })
  expect(document.querySelector('.quantity strong')!.textContent).toBe('$29.00')
  // The same element: React took over the server's page rather than render it again.
  expect(document.querySelector('h1')).toBe(heading)
  expect(reported).not.toHaveBeenCalled()
})
