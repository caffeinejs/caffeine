import { describe, expect, inject, it } from 'vitest'
import { server } from 'vitest/browser'

import { browser, type BrowserMessage } from './_tests/browser_dom.js'

const { streams, pages } = inject('sseOrigins')

type Message =
  | { readonly type: 'open' }
  | { readonly type: 'event'; readonly event: string; readonly data: string; readonly id: string }
  | { readonly type: 'error'; readonly readyState: number }
  | 'pong'

type Posted = Exclude<Message, 'pong'>

interface Frame {
  /** The next message the page posted, in the order they arrived; each is handed out once. */
  take(): Promise<Posted>
  /** A round trip through the page: everything it posted before answering has arrived. `pong` is not handed out. */
  ping(): Promise<void>
  /** How many messages arrived and were not taken. */
  readonly pending: number
  /** Settles when the frame's `load` fires. */
  readonly loaded: Promise<void>
  remove(): void
}

/** An iframe of the test page at `url`, an absolute URL on either origin. */
function frame(url: string): Frame {
  const iframe = browser.document.createElement('iframe')
  const arrived: Posted[] = []
  const takers: ((message: Posted) => void)[] = []
  const pongs: (() => void)[] = []

  const listener = (event: BrowserMessage) => {
    if (event.source !== iframe.contentWindow) {
      return
    }

    const message = event.data as Message
    if (message === 'pong') {
      for (const pong of pongs.splice(0)) {
        pong()
      }
      return
    }

    const taker = takers.shift()
    if (taker === undefined) {
      arrived.push(message)
    } else {
      taker(message)
    }
  }
  browser.addEventListener('message', listener)

  const loaded = new Promise<void>(resolve => iframe.addEventListener('load', resolve, { once: true }))
  iframe.src = url
  browser.document.body.append(iframe)

  return {
    take() {
      const message = arrived.shift()
      return message === undefined ? new Promise<Posted>(resolve => takers.push(resolve)) : Promise.resolve(message)
    },
    async ping() {
      const pong = new Promise<void>(resolve => pongs.push(resolve))
      iframe.contentWindow!.postMessage('ping', '*')
      await pong
    },
    get pending() {
      return arrived.length
    },
    loaded,
    remove() {
      browser.removeEventListener('message', listener)
      iframe.remove()
    },
  }
}

interface PageOptions {
  /** The stream's path on `streams`. */
  readonly stream: string
  /** The key every state of the server is kept under for this test. */
  readonly key: string
  readonly events?: string
  readonly credentials?: boolean
  /** The origin the page is served from. */
  readonly from?: string
}

// The page that opens an `EventSource` on the stream, and the key the stream's server state is kept under.
function page({ stream, key, events, credentials, from = streams }: PageOptions): Frame {
  const src = `${streams}${stream}?k=${key}`
  const query = `src=${encodeURIComponent(src)}&events=${events ?? ''}&credentials=${credentials === true ? 1 : 0}`
  return frame(`${from}/page?${query}`)
}

const newKey = () => crypto.randomUUID()

// The next event the page dispatched, past the `open` and `error` messages of a connection that came and went.
async function nextEvent(frame: Frame): Promise<Posted> {
  let message = await frame.take()
  while (message.type !== 'event') {
    message = await frame.take()
  }
  return message
}

const event = (data: string, id = '', name = 'message'): Posted => ({ type: 'event', event: name, data, id })

async function takeEvents(frame: Frame, count: number): Promise<Posted[]> {
  const taken: Posted[] = []
  for (let i = 0; i < count; i++) {
    taken.push(await frame.take())
  }
  return taken
}

describe('SSE() in a browser', () => {
  it('fires open before any event exists', async () => {
    const key = newKey()
    const source = page({ stream: '/stream/basic', key })
    let release: Frame | undefined
    try {
      expect(await source.take()).toEqual({ type: 'open' })

      release = frame(`${streams}/release?k=${key}`)

      expect(await source.take()).toEqual(event('hi'))
    } finally {
      source.remove()
      release?.remove()
    }
  })

  it('delivers text, lines, JSON and named events as an EventSource reads them', async () => {
    const key = newKey()
    const source = page({ stream: '/stream/basic', key, events: 'price' })
    let release: Frame | undefined
    try {
      expect(await source.take()).toEqual({ type: 'open' })

      release = frame(`${streams}/release?k=${key}`)

      expect(await takeEvents(source, 6)).toEqual([
        event('hi'),
        event('a\nb'),
        event('{"n":1}'),
        event('7', '', 'price'),
        event('with id', '42'),
        event('after id', '42'),
      ])

      await source.ping()

      expect(source.pending).toBe(0)
    } finally {
      source.remove()
      release?.remove()
    }
  })

  it('carries the last id on later events', async () => {
    const key = newKey()
    const source = page({ stream: '/stream/basic', key })
    let release: Frame | undefined
    try {
      expect(await source.take()).toEqual({ type: 'open' })

      release = frame(`${streams}/release?k=${key}`)
      const events = await takeEvents(source, 5)

      expect(events[3]).toEqual(event('with id', '42'))
      expect(events[4]).toEqual(event('after id', '42'))
    } finally {
      source.remove()
      release?.remove()
    }
  })

  it('reconnects by itself and sends the last id, as UTF-8', async () => {
    const source = page({ stream: '/stream/resume', key: newKey() })
    try {
      expect(await source.take()).toEqual({ type: 'open' })
      expect(await nextEvent(source)).toEqual(event('first', '☕-1'))
      expect(await nextEvent(source)).toEqual(event('☕-1', '☕-1'))
    } finally {
      source.remove()
    }
  })

  it('dispatches an event with empty data and takes its id', async () => {
    const source = page({ stream: '/stream/prime', key: newKey() })
    try {
      expect(await source.take()).toEqual({ type: 'open' })
      expect(await nextEvent(source)).toEqual(event('', 'p1'))
      expect(await nextEvent(source)).toEqual(event('p1', 'p1'))
    } finally {
      source.remove()
    }
  })

  // WebKit does not keep the id of a block without data, which WHATWG keeps: it reconnects with no Last-Event-ID.
  it.skipIf(server.browser === 'webkit')(
    'takes an id from an event without data, which it does not dispatch',
    async () => {
      const source = page({ stream: '/stream/idonly', key: newKey() })
      try {
        expect(await source.take()).toEqual({ type: 'open' })
        expect(await nextEvent(source)).toEqual(event('p2', 'p2'))
      } finally {
        source.remove()
      }
    },
  )

  it('stops reconnecting on a 204', async () => {
    const source = page({ stream: '/stream/gone', key: newKey() })
    try {
      expect(await source.take()).toEqual({ type: 'open' })
      expect(await source.take()).toEqual(event('bye'))

      let message = await source.take()
      while (message.type !== 'error' || message.readyState !== 2) {
        message = await source.take()
      }

      expect(message).toEqual({ type: 'error', readyState: 2 })
    } finally {
      source.remove()
    }
  })

  it('shows a page no comment', async () => {
    const source = page({ stream: '/stream/comments', key: newKey() })
    try {
      expect(await source.take()).toEqual({ type: 'open' })
      expect(await source.take()).toEqual(event('one'))

      await source.ping()

      expect(source.pending).toBe(0)
    } finally {
      source.remove()
    }
  })

  it('delivers forged-looking data as one message', async () => {
    const source = page({ stream: '/stream/forged', key: newKey(), events: 'admin' })
    try {
      expect(await source.take()).toEqual({ type: 'open' })
      expect(await source.take()).toEqual(event('x\n\nevent: admin\ndata: y'))

      await source.ping()

      expect(source.pending).toBe(0)
    } finally {
      source.remove()
    }
  })

  it('streams across origins with credentials', async () => {
    const cookie = frame(`${streams}/cookie`)
    let source: Frame | undefined
    try {
      await cookie.loaded

      source = page({ stream: '/stream/cookie', key: newKey(), credentials: true, from: pages })

      expect(await source.take()).toEqual({ type: 'open' })
      expect(await source.take()).toEqual(event('match'))
    } finally {
      cookie.remove()
      source?.remove()
    }
  })
})
