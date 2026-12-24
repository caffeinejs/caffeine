import { setTimeout } from 'node:timers/promises'

import { Configuration, Provides } from '@caffeinejs/di'
import { Millisecond } from '@caffeinejs/std/duration'

const QUERY_TIME = 20 * Millisecond

interface Row {
  qty: number
  /** The fencing token of the last write. */
  fence: number
}

/**
 * Stands in for a database table. A read and a write each take a moment, as a query does, so two replicas that sell at
 * the same time without a lock read the same quantity, and one of the sales is lost.
 */
export class StockTable {
  readonly #rows = new Map<string, Row>()

  async read(sku: string): Promise<number> {
    await setTimeout(QUERY_TIME)

    return this.#row(sku).qty
  }

  /**
   * Writes the quantity, unless a newer lock holder has written already. In SQL:
   * `UPDATE stock SET qty = $1, fence = $2 WHERE sku = $3 AND fence <= $2`.
   *
   * @returns Whether the row was updated.
   */
  async write(sku: string, qty: number, fencingToken: number): Promise<boolean> {
    await setTimeout(QUERY_TIME)

    if (fencingToken < this.#row(sku).fence) {
      return false
    }

    this.#rows.set(sku, { qty, fence: fencingToken })

    return true
  }

  // Every product starts with six items.
  #row(sku: string): Row {
    return this.#rows.get(sku) ?? { qty: 6, fence: 0 }
  }
}

// One table for the whole process: the replicas share it, as they would share a database.
const table = new StockTable()

@Configuration()
export class StockTableConfig {
  @Provides(StockTable)
  table(): StockTable {
    return table
  }
}
