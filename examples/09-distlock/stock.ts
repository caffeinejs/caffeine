import { setTimeout } from 'node:timers/promises'

import { Injectable } from '@caffeinejs/di'
import { DistLock } from '@caffeinejs/distlock'
import { $p, Args, Controller, Post } from '@caffeinejs/http'
import { Second } from '@caffeinejs/std/duration'

import { StockTable } from './stock.table.js'

@Injectable([DistLock, StockTable])
export class Stock {
  constructor(
    private readonly locks: DistLock,
    private readonly table: StockTable,
  ) {}

  /** Sells one item. The lock covers the read and the write, so no other replica sells in between. */
  sell(sku: string): Promise<string> {
    return this.locks.withLock(`stock:${sku}`, async lock => {
      const left = (await this.table.read(sku)) - 1
      const written = await this.table.write(sku, left, lock.fencingToken)

      return written ? `sold one, ${left} left` : 'write refused, a newer holder wrote first'
    })
  }

  /**
   * The same sale on a replica that freezes between the read and the write, for longer than its lock lasts. A long
   * garbage collection or a suspended virtual machine does this to a real process.
   */
  async sellFrozen(sku: string): Promise<string> {
    // `renew: false` because a frozen process renews nothing.
    const lock = await this.locks.acquire(`stock:${sku}`, { ttl: 1 * Second, renew: false })
    try {
      const left = (await this.table.read(sku)) - 1
      await setTimeout(3 * Second)
      const written = await this.table.write(sku, left, lock.fencingToken)

      return written ? `sold one, ${left} left` : 'write refused, a newer holder wrote first'
    } finally {
      await lock.release()
    }
  }
}

@Controller('/stock', [Stock])
export class StockController {
  constructor(private readonly stock: Stock) {}

  @Post('/:sku/sales')
  @Args([$p.param('sku')])
  sell(sku: string): Promise<string> {
    return this.stock.sell(sku)
  }

  @Post('/:sku/frozen-sales')
  @Args([$p.param('sku')])
  sellFrozen(sku: string): Promise<string> {
    return this.stock.sellFrozen(sku)
  }
}
