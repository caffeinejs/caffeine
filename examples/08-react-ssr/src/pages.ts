import { Injectable } from '@caffeinejs/di'
import { HTML } from '@caffeinejs/html'
import type { IContext } from '@caffeinejs/http'
import { frontEnd } from '@caffeinejs/vite'

import type { PageName, PageProps } from '../web/pages/index.js'
import type * as ServerEntry from '../web/shell/entry-server.js'

/** Answers with a React page, its props checked against the page's component. */
@Injectable()
export class Pages {
  render<P extends PageName>(ctx: IContext, page: P, props: PageProps<P>): ReturnType<typeof HTML> {
    return HTML(this.#stream(ctx, page, props))
  }

  async #stream<P extends PageName>(ctx: IContext, page: P, props: PageProps<P>): Promise<ReadableStream> {
    const { server, scripts, styles, preloads } = await frontEnd<typeof ServerEntry>(ctx)

    return server.renderPage({ page, props, stylesheets: styles, preloads }, { scripts, signal: ctx.signal })
  }
}
