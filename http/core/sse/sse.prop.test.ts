import { fc, it } from '@fast-check/vitest'
import { afterAll, beforeAll, describe, expect } from 'vitest'

import { createWebApplication } from '../../application.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { ErrInvalidPayloadType } from '../server/answer.js'
import { parseStream, readStream, type StreamItem } from './_tests/read.js'
import { SSE } from './sse.js'

interface Sent {
  readonly data: string
  readonly event?: string
  readonly id?: string
  readonly comment?: string
}

const LINE_BREAK = /\r\n|\r|\n/

// What the next request's route sends: set before the request, read by the handler when it runs.
let sending: readonly unknown[] = []

const app = createWebApplication().mount(
  new Router('/p').get('/').handler(() => {
    const events = sending
    return SSE(() =>
      (async function* () {
        for (const event of events) {
          yield event as never
        }
      })(),
    )
  }),
)

beforeAll(() => app.bootstrap())
afterAll(() => app.close())

async function send(events: readonly unknown[]): Promise<Response> {
  sending = events
  return await app.fetch(new Request('http://localhost/p'))
}

/** What a client reads of `events`: the preamble, then each comment line and the event. */
function expected(events: readonly Sent[]): StreamItem[] {
  const items: StreamItem[] = [{ kind: 'comment', text: '' }]
  for (const sent of events) {
    if (sent.comment !== undefined) {
      for (const text of sent.comment.split(LINE_BREAK)) {
        items.push({ kind: 'comment', text })
      }
    }
    items.push({ kind: 'event', id: sent.id, event: sent.event, data: sent.data.replace(/\r\n|\r/g, '\n') })
  }
  return items
}

const text = fc.string({ unit: 'binary', maxLength: 24 })
const oneLine = fc.string({ unit: 'binary', maxLength: 24 }).filter(value => !/[\r\n]/.test(value))
const name = oneLine.filter(value => value !== '')
const id = oneLine.filter(value => !value.includes('\0'))

const sent = fc.record({ data: text, event: name, id, comment: text }, { requiredKeys: ['data'] })

const broken = fc
  .tuple(text, fc.constantFrom('\r', '\n', '\r\n'), text)
  .map(([before, lineBreak, after]) => `${before}${lineBreak}${after}`)
const refused = fc.oneof(
  fc.record({ data: text, event: broken }),
  fc.record({ data: text, id: broken }),
  fc.record({ data: text, event: name, id: broken }),
)

describe('SSE() (property)', () => {
  it.prop([fc.array(sent, { maxLength: 8 })])(
    'delivers every event exactly as given, and nothing else',
    async events => {
      const res = await send(events)

      expect(parseStream(await res.text())).toStrictEqual(expected(events))
    },
  )

  it.prop([fc.array(sent, { maxLength: 4 }), refused])(
    'refuses every event name or id that holds a line break',
    async (prefix, bad) => {
      const stream = readStream(await send([...prefix, bad]))

      const read: StreamItem[] = []
      let failure: unknown
      try {
        for (let next = await stream.next(); next !== undefined; next = await stream.next()) {
          read.push(next)
        }
      } catch (err) {
        failure = err
      }

      expect(failure).toBeInstanceOf(ErrInvalidPayloadType)
      expect(read).toStrictEqual(expected(prefix))
    },
  )

  it.prop([fc.jsonValue().filter(value => typeof value !== 'string')])(
    'writes JSON data that parses back',
    async value => {
      const res = await send([{ data: value }])

      const [, parsed] = parseStream(await res.text())
      expect(parsed?.kind).toBe('event')
      expect(JSON.parse((parsed as { data: string }).data)).toStrictEqual(JSON.parse(JSON.stringify(value)))
    },
  )
})
