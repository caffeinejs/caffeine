import { KiB } from '@caffeinejs/std/bytes'
import { describe, expect, inject, it } from 'vitest'

import {
  API,
  Body,
  ErrFetchyHTTP,
  ErrFetchyNetwork,
  ErrFetchyResponseTooLarge,
  GET,
  newClient,
  Param,
  Params,
  POST,
  RawResponse,
  TextResponseConverter,
  UseResponseConverter,
} from '../index.js'
import { FetchTransportFactory, type FetchTransportOptions } from './index.js'

const { primary, secondary } = inject('fetchyOrigins')

@API()
class FixtureAPI {
  @GET('/echo')
  echo!: () => Promise<unknown>

  @GET('/cookie/{id}/set')
  @Params([Param('id')])
  setCookie!: (id: string) => Promise<unknown>

  @GET('/cookie/{id}/read')
  @Params([Param('id')])
  readCookie!: (id: string) => Promise<unknown>

  @POST('/redirect/{code}/{where}')
  @Params([Param('code'), Param('where'), Body()])
  redirect!: (code: string, where: string, body: string) => Promise<unknown>

  @GET('/large')
  @UseResponseConverter(TextResponseConverter)
  large!: () => Promise<string>

  @GET('/gzip-large')
  @UseResponseConverter(TextResponseConverter)
  gzipLarge!: () => Promise<string>

  @GET('/gzip-random')
  @RawResponse()
  gzipRandom!: () => Promise<Response>
}

function clientOf(baseURL: string, options: FetchTransportOptions): FixtureAPI {
  return newClient().baseURL(baseURL).transportFactory(new FetchTransportFactory(options)).build().create(FixtureAPI)
}

describe('FetchTransport options in a browser', () => {
  it('uses the custom fetch supplied to FetchTransport', async () => {
    const urls: string[] = []
    const custom = clientOf(primary, {
      fetch: (url, init) => {
        urls.push(url)

        return fetch(url, init)
      },
    })

    await custom.echo()

    expect(urls).toEqual([`${primary}/echo`])
  })

  // A cross-origin request sends no cookie by default: only the credentials init makes this one carry it.
  it('applies the credentials default when setting and reading a cross-origin cookie', async () => {
    const id = crypto.randomUUID()
    const including = clientOf(secondary, { init: { credentials: 'include' } })

    await including.setCookie(id)

    expect(await clientOf(secondary, {}).readCookie(id)).toEqual({ value: null })
    expect(await including.readCookie(id)).toEqual({ value: 'seen' })
  })

  it("hands back a redirect as an opaque response under init.redirect 'manual'", async () => {
    const error = (await clientOf(primary, { init: { redirect: 'manual' } })
      .redirect('302', 'same', 'keep me')
      .catch((caught: unknown) => caught)) as ErrFetchyHTTP

    expect(error).toBeInstanceOf(ErrFetchyHTTP)
    expect(error.status).toBe(0)
  })

  it("fails a redirect under init.redirect 'error' with ErrFetchyNetwork", async () => {
    const error = (await clientOf(primary, { init: { redirect: 'error' } })
      .redirect('302', 'same', 'keep me')
      .catch((caught: unknown) => caught)) as ErrFetchyNetwork

    expect(error.constructor).toBe(ErrFetchyNetwork)
  })

  it('applies the mode default to a cross-origin request', async () => {
    const sameOrigin = clientOf(secondary, { init: { mode: 'same-origin' } })

    const error = (await sameOrigin.echo().catch((caught: unknown) => caught)) as ErrFetchyNetwork

    expect(error.constructor).toBe(ErrFetchyNetwork)
  })

  it('passes the configured cache default to fetch', async () => {
    const caches: RequestInit['cache'][] = []
    const custom = clientOf(primary, {
      init: { cache: 'no-store' },
      fetch: (url, init) => {
        caches.push(init.cache)

        return fetch(url, init)
      },
    })

    await custom.echo()

    expect(caches).toEqual(['no-store'])
  })

  it('rejects a response that exceeds the configured size limit', async () => {
    await expect(clientOf(primary, { maxResponseSize: 1 * KiB }).large()).rejects.toBeInstanceOf(
      ErrFetchyResponseTooLarge,
    )
  })

  // A cross-origin response hides its content-encoding unless the server exposes it, as this one does not: its
  // content-length counts encoded bytes, so it cannot say the decoded body is past the limit.
  it('reads whole a body that decodes within maxResponseSize when its encoding is hidden', async () => {
    const response = await clientOf(primary, { maxResponseSize: 1 * KiB }).gzipRandom()

    expect(Number(response.headers.get('content-length'))).toBeGreaterThan(1 * KiB)
    expect((await response.arrayBuffer()).byteLength).toBe(1 * KiB)
  })

  it('refuses a gzip body that decodes past maxResponseSize', async () => {
    await expect(clientOf(primary, { maxResponseSize: 64 * KiB }).gzipLarge()).rejects.toBeInstanceOf(
      ErrFetchyResponseTooLarge,
    )
  })
})
