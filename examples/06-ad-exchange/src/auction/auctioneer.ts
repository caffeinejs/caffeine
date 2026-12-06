import { randomUUID } from 'node:crypto'

import { Injectable } from '@caffeinejs/di'
import { InFlightCounted, Timed, Traced } from '@caffeinejs/o11y/aop'
import { type Duration, Millisecond, Second } from '@caffeinejs/std/duration'

import { DSPFleet } from '../dsps/dsp.fleet.js'
import type { BidRequest, BidResponse } from '../dsps/dsp.schemas.js'
import type { AdRequest, AdResponse } from './auction.schemas.js'

/**
 * The histogram boundaries of an auction, and of the request that runs it. Finest from 70ms to 100ms, between the 80ms
 * each DSP has to answer and the 100ms an ad server waits; then the timeouts of slower ad servers, up to 1s.
 */
export const AUCTION_BUCKETS: readonly Duration[] = [
  5 * Millisecond,
  10 * Millisecond,
  15 * Millisecond,
  20 * Millisecond,
  25 * Millisecond,
  30 * Millisecond,
  35 * Millisecond,
  40 * Millisecond,
  45 * Millisecond,
  50 * Millisecond,
  60 * Millisecond,
  70 * Millisecond,
  75 * Millisecond,
  80 * Millisecond,
  85 * Millisecond,
  90 * Millisecond,
  95 * Millisecond,
  100 * Millisecond,
  120 * Millisecond,
  150 * Millisecond,
  200 * Millisecond,
  300 * Millisecond,
  500 * Millisecond,
  1 * Second,
]

/**
 * Runs one first-price auction: every DSP is asked at once, and the highest bid at or above the floor wins at its own
 * price. Two equal bids go to the DSP listed first in `dsps`.
 *
 * Each DSP resolves with a bid or a reason for none, within its own time limit, so the auction never waits on a DSP
 * past that limit and never fails because of one.
 */
@Injectable([DSPFleet])
export class Auctioneer {
  constructor(private readonly fleet: DSPFleet) {}

  /** The winning bid, or `undefined` when none reached the floor. Rejects only when `signal` aborts. */
  @Traced()
  @InFlightCounted({
    name: 'exchange.active_auctions',
    unit: '{auction}',
    description: 'Auctions running now',
  })
  @Timed({
    name: 'exchange.auction.duration',
    description: 'Duration of auctions, sold or not',
    durationBuckets: AUCTION_BUCKETS,
  })
  async run(ad: AdRequest, signal: AbortSignal): Promise<AdResponse | undefined> {
    const auctionID = randomUUID()
    const results = await Promise.all(
      this.fleet.dsps.map(dsp => {
        const request: BidRequest = {
          id: auctionID,
          tmax: dsp.tmax,
          imp: { id: ad.slot.id, w: ad.slot.w, h: ad.slot.h, bidfloor: ad.floor },
          site: ad.site,
          ...(ad.user === undefined ? {} : { user: ad.user }),
        }
        return this.fleet.bid(dsp, request, signal)
      }),
    )

    let winner: { dsp: string; bid: BidResponse } | undefined
    let bids = 0
    for (const { dsp, bid } of results) {
      if (bid === undefined || bid.price < ad.floor) {
        continue
      }
      bids++
      if (winner === undefined || bid.price > winner.bid.price) {
        winner = { dsp, bid }
      }
    }

    if (winner === undefined) {
      return undefined
    }
    return { auctionID, winner: { dsp: winner.dsp, price: winner.bid.price, adm: winner.bid.adm }, bids }
  }
}
