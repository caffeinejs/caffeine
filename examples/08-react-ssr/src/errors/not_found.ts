import { Catch, ErrHTTPNotFound, type ErrorHandler, type IContext } from '@caffeinejs/http'

import { Pages } from '../front_end/front_end.js'

/** Answers an unknown product, and a URL no route matches, with a React page. */
@Catch(ErrHTTPNotFound, [Pages])
export class NotFoundPage implements ErrorHandler<ErrHTTPNotFound> {
  constructor(private readonly pages: Pages) {}

  handle(ctx: IContext) {
    ctx.status(404)

    return this.pages.render(ctx, 'NotFound', {})
  }
}
