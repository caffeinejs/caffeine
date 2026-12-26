import { Hour, Second } from '@caffeinejs/std/duration'
import {
  AggregationTemporality,
  type DataPoint,
  type Histogram,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUCTION_BUCKETS } from '../auction/auctioneer.js'
import { bid, type FakeDSP, NO_BID, startDSP } from '../util/testing/dsp.js'
import { auction, type Exchange, startExchange } from '../util/testing/exchange.js'

// What the exchange records of its auctions, against fake DSPs on real sockets, on an SDK that keeps its metrics and
// spans in memory.

let exchange: Exchange | undefined
let reader: PeriodicExportingMetricReader
let spans: InMemorySpanExporter
let processor: SimpleSpanProcessor
const fakes: FakeDSP[] = []

// The exchange calling `dsp-a` and `dsp-b`.
async function start(): Promise<{ a: FakeDSP; b: FakeDSP; running: Exchange }> {
  const [a, b] = await Promise.all([startDSP(), startDSP()])
  fakes.push(a, b)
  const running = await startExchange(
    [
      { id: 'dsp-a', dsp: a },
      { id: 'dsp-b', dsp: b },
    ],
    {},
    () =>
      new NodeSDK({
        metricReaders: [reader],
        spanProcessors: [processor],
        logRecordProcessors: [],
      }),
  )
  exchange = running
  return { a, b, running }
}

// Every point of one metric, collected now.
async function points(name: string): Promise<Array<DataPoint<unknown>>> {
  const { resourceMetrics } = await reader.collect()
  return resourceMetrics.scopeMetrics
    .flatMap(scope => scope.metrics)
    .filter(metric => metric.descriptor.name === name)
    .flatMap(metric => metric.dataPoints as Array<DataPoint<unknown>>)
}

// One metric's values, by the DSP each is about.
async function byDSP(name: string): Promise<Record<string, unknown>> {
  return Object.fromEntries((await points(name)).map(point => [point.attributes['exchange.dsp.id'], point.value]))
}

beforeEach(() => {
  // An interval that never fires: each test collects when it wants to read.
  reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 1 * Hour,
  })
  spans = new InMemorySpanExporter()
  processor = new SimpleSpanProcessor({ exporter: spans })
})

afterEach(async () => {
  for (const fake of fakes) {
    fake.release(NO_BID)
  }
  await exchange?.app.close()
  exchange = undefined
  await Promise.all(fakes.splice(0).map(fake => fake.close()))
})

describe('telemetry', () => {
  it('counts an auction and the bid it waits for as in flight, until they are answered', async () => {
    const { a, b, running } = await start()
    a.setDefault('/bid', 'hang')
    b.setDefault('/bid', 'hang')

    const pending = auction(running)
    await Promise.all([a.arrived('/bid', 1), b.arrived('/bid', 1)])

    expect((await points('exchange.active_auctions')).map(point => point.value)).toEqual([1])
    expect(await byDSP('exchange.active_bids')).toEqual({ 'dsp-a': 1, 'dsp-b': 1 })

    a.release(NO_BID)
    b.release(NO_BID)
    expect((await pending).status).toBe(204)

    expect((await points('exchange.active_auctions')).map(point => point.value)).toEqual([0])
    expect(await byDSP('exchange.active_bids')).toEqual({ 'dsp-a': 0, 'dsp-b': 0 })
  })

  // Sold auctions over all auctions is the fill rate.
  it('times every auction, and counts the sold ones for the winner alone', async () => {
    const { a, b, running } = await start()
    a.script('/bid', bid(2), NO_BID)
    b.script('/bid', bid(1.5), NO_BID)

    expect((await auction(running)).status).toBe(200)
    expect((await auction(running)).status).toBe(204)

    expect(await byDSP('exchange.sold_auctions')).toEqual({ 'dsp-a': 1 })
    expect((await points('exchange.auction.duration')).map(point => (point.value as Histogram).count)).toEqual([2])
  })

  it('records auctions and requests in buckets that tell the deadline from what is past it', async () => {
    const { running } = await start()

    await auction(running)

    const boundaries = AUCTION_BUCKETS.map(boundary => boundary / Second)
    expect(boundaries).toEqual(expect.arrayContaining([0.075, 0.08, 0.085]))
    for (const name of ['exchange.auction.duration', 'http.server.request.duration']) {
      // A request is measured once its answer is sent, which the client may see first.
      await vi.waitFor(async () => {
        const recorded = (await points(name)).map(point => (point.value as Histogram).buckets.boundaries)
        expect(recorded).toEqual([boundaries])
      })
    }
  })

  it('counts each attempt of a win notice, with what failed it', async () => {
    const { a, running } = await start()
    a.setDefault('/bid', bid(2))
    a.script('/win', { status: 503 }, { status: 200 })

    await auction(running)

    const own = { 'code.function.name': 'WinNotifier.notify', 'exchange.dsp.id': 'dsp-a' }
    // The notice is sent after the answer, so its second attempt completes some time after it.
    await vi.waitFor(async () => {
      const attempts = await points('exchange.win_notice.attempts')
      expect(attempts.map(({ attributes, value }) => ({ attributes, value }))).toEqual([
        { attributes: { ...own, 'error.type': 'ErrFetchyHTTP' }, value: 1 },
        { attributes: own, value: 1 },
      ])
    })
  })

  it("puts the auction's span in its request's trace", async () => {
    const { running } = await start()
    const parent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'

    const res = await fetch(`${running.origin}/ad`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', traceparent: parent },
      body: JSON.stringify({ slot: { id: 's', w: 1, h: 1 }, floor: 1, site: { domain: 'news.test' } }),
    })

    expect(res.status).toBe(204)
    // A span is exported once the SDK has detected its resource, which may be after it ended.
    await processor.forceFlush()
    const finished = spans.getFinishedSpans()
    const span = finished.find(({ name }) => name === 'Auctioneer.run')
    const handler = finished.find(({ name }) => name === 'handler')
    expect(span?.spanContext().traceId).toBe('0af7651916cd43dd8448eb211c80319c')
    // The handler's span, not the caller's: the auction runs inside the request.
    expect(handler?.spanContext().spanId).toMatch(/^[0-9a-f]{16}$/)
    expect(span?.parentSpanContext?.spanId).toBe(handler?.spanContext().spanId)
  })
})
