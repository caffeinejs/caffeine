import { afterEach, expect, it } from 'vitest'

import { buildApp } from './app.js'

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
})

it('serves a page in development whose files all answer', async () => {
  const app = buildApp({ listen: { host: '127.0.0.1', port: 0 } })
  close = () => app.close()
  await app.run()

  const body = await (await app.request('/')).text()
  const urls = [...body.matchAll(/(?:<script type="module" src|<link rel="stylesheet" href)="([^"]+)"/g)].map(
    ([, url]) => url!,
  )
  // A kept-alive socket would hold Vite's close.
  const answers = await Promise.all(urls.map(url => fetch(url, { headers: { connection: 'close' } })))
  await Promise.all(answers.map(res => res.text()))

  expect(urls.map(url => new URL(url).pathname)).toEqual([
    '/web/styles.css',
    '/@vite/client',
    '/web/shell/entry-client.tsx',
  ])
  expect(answers.map(res => res.status)).toEqual([200, 200, 200])
})
