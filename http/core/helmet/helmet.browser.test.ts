import { describe, expect, inject, it } from 'vitest'
import { server } from 'vitest/browser'

import { browser, type BrowserElement, type BrowserMessage } from './_tests/browser_dom.js'

const origin = inject('helmetOrigin')

type Message = Record<string, unknown> | string

interface Frame {
  /** Every message the page posted, in order. */
  readonly received: Message[]
  /** The first message, past or to come, that `predicate` accepts. */
  next(predicate: (data: Message) => boolean): Promise<Message>
  /** Settles when the frame's `load` fires, whether the page was shown or refused. */
  readonly loaded: Promise<void>
  /** A round trip through the page: everything it posted before answering has arrived. */
  ping(): Promise<void>
  remove(): void
}

// A page of the server's in an iframe of the test page, which is another origin of the same site.
function frame(path: string, allow?: string): Frame {
  const iframe = browser.document.createElement('iframe')
  const received: Message[] = []
  const waiting: { predicate: (data: Message) => boolean; resolve: (data: Message) => void }[] = []

  const listener = (event: BrowserMessage) => {
    if (event.source !== iframe.contentWindow) {
      return
    }

    const data = event.data as Message
    received.push(data)
    for (const wait of waiting.splice(0)) {
      if (wait.predicate(data)) {
        wait.resolve(data)
      } else {
        waiting.push(wait)
      }
    }
  }
  browser.addEventListener('message', listener)

  const loaded = new Promise<void>(resolve => iframe.addEventListener('load', resolve, { once: true }))
  if (allow !== undefined) {
    iframe.setAttribute('allow', allow)
  }
  iframe.src = origin + path
  browser.document.body.append(iframe)

  const next = (predicate: (data: Message) => boolean) => {
    const seen = received.find(predicate)
    return seen === undefined
      ? new Promise<Message>(resolve => waiting.push({ predicate, resolve }))
      : Promise.resolve(seen)
  }

  return {
    received,
    next,
    loaded,
    async ping() {
      const pong = next(data => data === 'pong')
      iframe.contentWindow!.postMessage('ping', '*')
      await pong
    },
    remove() {
      browser.removeEventListener('message', listener)
      iframe.remove()
    },
  }
}

// Whether the browser shows the server's image on the test page.
async function image(path: string): Promise<'load' | 'error'> {
  const img = browser.document.createElement('img')
  const settled = new Promise<'load' | 'error'>(resolve => {
    img.addEventListener('load', () => resolve('load'), { once: true })
    img.addEventListener('error', () => resolve('error'), { once: true })
  })
  img.src = origin + path
  browser.document.body.append(img as BrowserElement)

  try {
    return await settled
  } finally {
    img.remove()
  }
}

const has = (key: string, value?: unknown) => (data: Message) =>
  typeof data === 'object' && key in data && (value === undefined || data[key] === value)

describe('helmet() in a browser', () => {
  it('serves from another origin of the same site as the test page', () => {
    const served = new URL(origin)

    expect(browser.location.hostname).toBe(served.hostname)
    expect(browser.location.port).not.toBe(served.port)
  })

  it('runs a nonced script, and blocks and reports an inline one', async () => {
    const page = frame('/csp/nonce')
    try {
      await page.next(has('done'))
      const violation = await page.next(has('violated'))

      expect((violation as { violated: string }).violated).toMatch(/^script-src/)
      expect(page.received.some(has('ran', 'nonced'))).toBe(true)
      expect(page.received.some(has('ran', 'inline'))).toBe(false)
    } finally {
      page.remove()
    }
  })

  it('reports an inline script under a report-only policy, and lets it run', async () => {
    const page = frame('/csp/report-only')
    try {
      await page.next(has('done'))
      await page.next(has('violated'))

      expect(page.received.some(has('ran', 'inline'))).toBe(true)
    } finally {
      page.remove()
    }
  })

  it('keeps a page out of a frame of another origin by default', async () => {
    const open = frame('/frame/open')
    const kept = frame('/frame/default')
    try {
      await open.next(has('ran', 'open-frame'))
      await kept.loaded
      await open.ping()

      expect(kept.received).toEqual([])
    } finally {
      open.remove()
      kept.remove()
    }
  })

  // `same-site` is left out: Chromium refuses it between two ports of 127.0.0.1, where WebKit allows it.
  it.each<[string, 'load' | 'error']>([
    ['/pixel', 'error'],
    ['/pixel/cross-origin', 'load'],
  ])('shows %s on another origin as its Cross-Origin-Resource-Policy says: %s', async (path, outcome) => {
    expect(await image(path)).toBe(outcome)
  })

  it.each<[string, string]>([
    ['/referrer/default', ''],
    ['/referrer/origin', `${origin}/`],
  ])('sends the Referer the Referrer-Policy of %s says', async (path, referer) => {
    const page = frame(path)
    try {
      const sent = await page.next(has('referer'))

      expect((sent as { referer: string }).referer).toBe(referer)
    } finally {
      page.remove()
    }
  })

  // Chromium alone tells a page what its Permissions-Policy allows.
  it.runIf(server.browser === 'chromium')('takes away a feature the Permissions-Policy names', async () => {
    const control = frame('/permissions/control', 'camera')
    const denied = frame('/permissions', 'camera')
    try {
      expect(await control.next(has('camera'))).toEqual({ camera: true })
      expect(await denied.next(has('camera'))).toEqual({ camera: false })
    } finally {
      control.remove()
      denied.remove()
    }
  })
})
