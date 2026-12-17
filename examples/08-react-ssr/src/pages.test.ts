import type * as Vite from '@caffeinejs/vite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { builtApp } from './built_app.testkit.js'

const started = vi.hoisted(() => Promise.withResolvers<AbortSignal>())

vi.mock('@caffeinejs/vite', async importOriginal => ({
  ...(await importOriginal<typeof Vite>()),
  frontEnd: () =>
    Promise.resolve({
      server: {
        renderPage: (_data: unknown, { signal }: { signal: AbortSignal }) => {
          started.resolve(signal)
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason))
          })
        },
      },
      scripts: [],
      styles: [],
      preloads: [],
    }),
}))

describe('Pages', () => {
  it('stops the render when the visitor leaves', async () => {
    const app = builtApp()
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
