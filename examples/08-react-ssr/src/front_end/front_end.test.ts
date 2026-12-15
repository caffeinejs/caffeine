import { describe, expect, it, onTestFinished } from 'vitest'

import { buildApp } from '../app.js'
import type { FrontEnd, LoadedFrontEnd } from './front_end.js'

describe('Pages', () => {
  it('stops the render when the visitor leaves', async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const entry: LoadedFrontEnd['entry'] = {
      renderPage: (_data, { signal }) => {
        started.resolve(signal)
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason))
        })
      },
    }
    const frontEnd: FrontEnd = {
      load: () => Promise.resolve({ entry, scripts: [], stylesheets: [] }),
      start: () => Promise.resolve(),
      plugin: () => {},
    }
    const app = buildApp(frontEnd)
    onTestFinished(() => app.close())
    await app.bootstrap()
    const visitor = new AbortController()

    const answer = app.request('/', { signal: visitor.signal })
    const signal = await started.promise
    const left = new Error('left')
    visitor.abort(left)

    await expect(answer).rejects.toBe(left)
    expect(signal.aborted).toBe(true)
  })
})
