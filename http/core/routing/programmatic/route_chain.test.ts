import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../../../application.js'
import { adapter } from '../../../platform/adapter.testkit.js'
import { Router } from './programmatic.js'

let app: WebApplication | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('RouteChain on… methods', () => {
  // Every request hook but `onBeforeValidation`, `onAfterHandler`, `onSend` and `onError` has one function type: a
  // method wired to another point would still compile. Each hook pushes its method's name, and they are added in
  // reverse, so a wrong point changes the trace. The second request ends aborted: its caller cancels the body.
  it('runs each hook at the point its method names', async () => {
    const trace: string[] = []
    let ended = Promise.withResolvers<void>()
    let calls = 0
    const router = new Router()
    router
      .get('/fail')
      .onRequestEnd(() => {
        trace.push('onRequestEnd')
        ended.resolve()
      })
      .onRequestAborted(() => void trace.push('onRequestAborted'))
      .onResponse(() => void trace.push('onResponse'))
      .onSend(() => void trace.push('onSend'))
      .onError(() => void trace.push('onError'))
      .onAfterHandler(() => void trace.push('onAfterHandler'))
      .onBeforeHandler(() => void trace.push('onBeforeHandler'))
      .onBeforeValidation(() => void trace.push('onBeforeValidation'))
      .onRequest(() => void trace.push('onRequest'))
      .handler((): ReadableStream<Uint8Array> => {
        if (++calls === 1) {
          throw new Error('boom')
        }
        // Never ends: the caller cancels it.
        return new ReadableStream<Uint8Array>({ start: c => c.enqueue(new Uint8Array(1)) })
      })
    app = createWebApplication({ adapter: adapter() }).mount(router) as WebApplication
    await app.bootstrap()

    expect((await app.request('/fail')).status).toBe(500)
    await ended.promise

    ended = Promise.withResolvers<void>()
    await (await app.request('/fail')).body!.cancel()
    await ended.promise

    expect(trace).toEqual([
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onError',
      'onSend',
      'onResponse',
      'onRequestEnd',
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onAfterHandler',
      'onSend',
      'onRequestAborted',
      'onRequestEnd',
    ])
  })
})
