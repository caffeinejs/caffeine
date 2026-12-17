import type { ComponentType } from 'react'

import { pages, type PageName, type PageProps } from '../pages/index.js'

/** What the server sends the browser, so both render the same document. It is JSON: no `Date`, `Map` or function. */
export interface PageData<P extends PageName = PageName> {
  readonly page: P
  readonly props: PageProps<P>
  readonly stylesheets: readonly string[]
  readonly preloads: readonly string[]
}

export const PAGE_DATA_ID = 'page-data'

/** The whole HTML document. The server renders it and the browser hydrates it, so `useId()` agrees on both sides. */
export function Document(data: PageData) {
  const Page = pages[data.page] as ComponentType<object>

  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {data.stylesheets.map(href => (
          <link key={href} rel="stylesheet" href={href} />
        ))}
        {data.preloads.map(href => (
          <link key={href} rel="modulepreload" href={href} />
        ))}
      </head>
      <body>
        <Page {...(data.props as object)} />
        <script id={PAGE_DATA_ID} type="application/json" dangerouslySetInnerHTML={{ __html: serialize(data) }} />
      </body>
    </html>
  )
}

// A `<` in the data could close the script element and start another: JSON.parse reads `\u003c` as the same character.
function serialize(data: PageData): string {
  return JSON.stringify(data).replaceAll('<', '\\u003c')
}
