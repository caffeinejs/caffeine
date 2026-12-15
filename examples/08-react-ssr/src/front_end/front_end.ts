import { HTML } from '@caffeinejs/html'
import type { HTTPPlugin, IContext } from '@caffeinejs/http'

import type { PageName, PageProps } from '../../web/pages/index.js'
import type * as ServerEntry from '../../web/shell/entry-server.js'

/** The code that renders a page, and what the page loads in the browser. */
export interface LoadedFrontEnd {
  readonly entry: typeof ServerEntry
  readonly scripts: readonly string[]
  readonly stylesheets: readonly string[]
}

/** What differs between development (`dev.ts`) and production (`built.ts`). */
export interface FrontEnd {
  /** Asked for on every request: in development it is the latest edit. */
  load(): Promise<LoadedFrontEnd>
  /** Called once the application listens. */
  start(): Promise<void>
  /** What the server needs for it: the built files, or closing Vite with the application. */
  readonly plugin: HTTPPlugin
}

/** Answers with a React page, its props checked against the page's component. */
export class Pages {
  constructor(private readonly frontEnd: FrontEnd) {}

  render<P extends PageName>(ctx: IContext, page: P, props: PageProps<P>): ReturnType<typeof HTML> {
    return HTML(this.#stream(ctx, page, props))
  }

  async #stream<P extends PageName>(ctx: IContext, page: P, props: PageProps<P>): Promise<ReadableStream> {
    const { entry, scripts, stylesheets } = await this.frontEnd.load()

    return entry.renderPage({ page, props, stylesheets }, { scripts, signal: ctx.signal })
  }
}
