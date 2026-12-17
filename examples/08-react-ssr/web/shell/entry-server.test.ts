import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { expect, inject, it } from 'vitest'

import type * as ServerEntry from './entry-server.js'

it('links the shared scripts, so the browser loads them with the first one', async () => {
  const { renderPage } = (await import(
    /* @vite-ignore */ pathToFileURL(join(inject('build'), 'server/entry.mjs')).href
  )) as typeof ServerEntry

  const page = await renderPage(
    { page: 'NotFound', props: {}, stylesheets: [], preloads: ['/assets/shared.js'] },
    { scripts: [], signal: new AbortController().signal },
  )

  expect(await new Response(page).text()).toContain('<link rel="modulepreload" href="/assets/shared.js"/>')
})
