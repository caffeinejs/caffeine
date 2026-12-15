import { Controller, ErrHTTPNotFound, Get, Post, Schema, type IContext } from '@caffeinejs/http'

import { Pages } from '../front_end/front_end.js'
import { Catalog, ReviewSchema, type Product, type Review } from './catalog.js'

/** Loads the data, then answers with a page: the props are checked against the page's React component. */
@Controller('/', [Catalog, Pages])
export class ProductsController {
  constructor(
    private readonly catalog: Catalog,
    private readonly pages: Pages,
  ) {}

  @Get('/', p => [p.context()])
  list(ctx: IContext) {
    return this.pages.render(ctx, 'Home', { products: this.catalog.list() })
  }

  @Get('/products/:id', p => [p.param('id'), p.context()])
  show(id: string, ctx: IContext) {
    const product = this.#product(id)

    return this.pages.render(ctx, 'Product', { product, reviews: this.catalog.reviews(product.id) })
  }

  @Post('/products/:id/reviews', p => [p.param('id'), p.body(), p.context()])
  @Schema({ body: ReviewSchema })
  review(id: string, draft: Review, ctx: IContext) {
    const product = this.#product(id)
    const review = { author: draft.author.trim(), text: draft.text.trim() }

    if (review.author === '' || review.text === '') {
      ctx.status(422)
      return this.pages.render(ctx, 'Product', {
        product,
        reviews: this.catalog.reviews(product.id),
        draft,
        error: 'Write your name and a review.',
      })
    }

    this.catalog.addReview(product.id, review)

    // A 303 sends the browser to the product with a GET, so reloading that page does not post the review again.
    return ctx.redirect(`~/products/${product.id}`, 303)
  }

  #product(id: string): Product {
    const product = this.catalog.find(id)

    if (product === undefined) {
      throw new ErrHTTPNotFound(`No product with id "${id}"`)
    }

    return product
  }
}
