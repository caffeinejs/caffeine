import { describe, expect, it } from 'vitest'

import { Catalog } from './catalog.js'

describe('Catalog', () => {
  it('keeps the 50 newest reviews of a product, so posting forever does not fill the memory', () => {
    const catalog = new Catalog()

    for (let i = 1; i <= 51; i++) {
      catalog.addReview('filter', { author: 'Ada', text: String(i) })
    }

    expect(catalog.reviews('filter').map(review => review.text)).toEqual(
      Array.from({ length: 50 }, (_, index) => String(index + 2)),
    )
  })
})
