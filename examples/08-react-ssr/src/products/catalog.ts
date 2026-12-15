import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { Injectable } from '@caffeinejs/di'

export interface Product {
  readonly id: string
  readonly name: string
  readonly description: string
  /** In cents. */
  readonly price: number
}

export const ReviewSchema = $t.Object({
  author: $t.String({ maxLength: 80 }),
  text: $t.String({ maxLength: 500 }),
})

export type Review = InferSchema<typeof ReviewSchema>

const PRODUCTS: readonly Product[] = [
  { id: 'espresso', name: 'Espresso beans', description: 'Dark roast, with notes of cocoa.', price: 1450 },
  { id: 'filter', name: 'Filter beans', description: 'Light roast, bright and floral.', price: 1300 },
  { id: 'kettle', name: 'Gooseneck kettle', description: 'A slow, steady pour for filter coffee.', price: 5900 },
]

// Anyone can post, and each page shows them all.
const MOST_REVIEWS = 50

/** The shop's data, in memory: the newest reviews of each product, lost when the server restarts. */
@Injectable()
export class Catalog {
  readonly #reviews = new Map<string, Review[]>()

  list(): readonly Product[] {
    return PRODUCTS
  }

  find(id: string): Product | undefined {
    return PRODUCTS.find(product => product.id === id)
  }

  reviews(id: string): readonly Review[] {
    return this.#reviews.get(id) ?? []
  }

  addReview(id: string, review: Review): void {
    this.#reviews.set(id, [...this.reviews(id), review].slice(-MOST_REVIEWS))
  }
}
