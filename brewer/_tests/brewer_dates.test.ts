import { Router, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { brewer, ErrBrewQueryValue } from '../index.js'

const ISO = '2026-10-01T12:34:56.789Z'
const AT = new Date(ISO)

// No query schema, so the call's query takes a Date, which a declared string field does not.
const router = new Router('/')
  .get('/events')
  .handler(ctx => ctx.req.query())
  .get('/stamp')
  .handler(() => ({ at: AT, nested: { at: AT }, list: [AT], wrapped: { toJSON: () => AT } }))

const app = createWebApplication({ adapter: node() }).mount(router)

let origin: string

beforeAll(async () => {
  await app.run()
  origin = app.address!.origin
})

afterAll(async () => {
  await app.close()
})

describe.each([
  ['in process', () => brewer(app)],
  ['over a socket', () => brewer<typeof app>(origin)],
] as const)('brewer sending and reading Dates, %s', (_transport, connect) => {
  it('sends a query Date as its ISO 8601 text', async () => {
    const res = await connect().events.get({ query: { since: AT } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ since: ISO })
  })

  it('sends every Date of a query list', async () => {
    const res = await connect().events.get({ query: { since: AT, day: [AT, AT] } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ since: ISO, day: [ISO, ISO] })
  })

  it('reads a Date a handler returned as its ISO 8601 text', async () => {
    const res = await connect().stamp.get()
    expect(await res.json()).toEqual({ at: ISO, nested: { at: ISO }, list: [ISO], wrapped: {} })
  })
})

it('rejects a call whose query holds an invalid Date and sends nothing', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
  const client = brewer<typeof app>('http://localhost', { fetch })

  await expect(client.events.get({ query: { since: new Date('x') } })).rejects.toBeInstanceOf(ErrBrewQueryValue)
  expect(fetch).toHaveBeenCalledTimes(0)
})
