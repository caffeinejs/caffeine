import { Readable } from 'node:stream'

import { HTML } from './index.js'

const stream = new ReadableStream()

HTML('<html></html>', { doctype: false })
HTML(Promise.resolve('<html></html>'), { doctype: false })
HTML(null)
HTML(Promise.resolve(undefined))
HTML(stream)
HTML(Readable.from([]))
HTML(Promise.resolve(stream))

// A stream gains no doctype, so the option that turns it off has nothing to say about one.
// @ts-expect-error
HTML(stream, { doctype: false })
// @ts-expect-error
HTML(Promise.resolve(stream), { doctype: false })
