# @caffeinejs/html

HTML responses for a CaffeineJS HTTP application: `HTML(...)` answers a request with the markup a renderer produced, as
a string or as a stream. It works with any renderer, such as `@kitajs/html` or React.

```sh
npm install -E @caffeinejs/html
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Quick start

With [`@kitajs/html`](https://github.com/kitajs/html), a JSX expression is the markup, so there is no render step:

```sh
npm install @kitajs/html
```

Point the JSX compiler at it in `tsconfig.json`:

```json
{
  "compilerOptions": {
    "jsx": "react-jsx",
    "jsxImportSource": "@kitajs/html"
  }
}
```

A layout is a component that takes children, and a handler returns the page:

```tsx
import { HTML } from '@caffeinejs/html'
import { Controller, Get } from '@caffeinejs/http'
import type { Children } from '@kitajs/html'

function Layout(props: { title: string; children?: Children }) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <title safe>{props.title}</title>
      </head>
      <body>{props.children}</body>
    </html>
  )
}

function Hello(props: { name: string }) {
  return (
    <Layout title="Hello">
      <h1 safe>{props.name}</h1>
    </Layout>
  )
}

@Controller('/hello')
export class HelloController {
  @Get('/:name', p => [p.param('name')])
  hello(name: string) {
    return HTML(<Hello name={name} />)
  }
}
```

## Escaping

`HTML(...)` escapes nothing: it sends the markup as the renderer wrote it. `@kitajs/html` does not escape an element's
children either, unless the element has the `safe` attribute. A value that holds HTML, such as a name a user typed, is
an injection without it:

```tsx
<h1>{name}</h1>      // wrong: a name of <script>…</script> runs
<h1 safe>{name}</h1> // right: it shows as text
```

Put `safe` on the element that directly holds the value, never on one that holds other elements, whose tags it would
escape too. Nothing reports a forgotten one: `@kitajs/ts-html-plugin`, which does, does not support TypeScript 7. Where
pages show a lot of outside text, use a renderer that escapes by default, such as React.

## Other renderers

Pass `HTML(...)` what the renderer returns. React escapes text by default:

```tsx
import { HTML } from '@caffeinejs/html'
import { Controller, Get } from '@caffeinejs/http'
import { renderToString } from 'react-dom/server'

function Hello(props: { name: string }) {
  return (
    <html lang="en">
      <body>
        <h1>{props.name}</h1>
      </body>
    </html>
  )
}

@Controller('/hello')
export class HelloController {
  @Get('/:name', p => [p.param('name')])
  hello(name: string) {
    return HTML(renderToString(<Hello name={name} />))
  }
}
```

A project compiles its JSX for one renderer, the one `jsxImportSource` names: `react` here.

## Streaming

`HTML(...)` also takes a web stream, a Node `Readable`, or a promise of either, and sends each chunk as it is rendered.
With `@kitajs/html`, the browser shows the page at once and each `Suspense` when its content is ready:

```tsx
import { HTML } from '@caffeinejs/html'
import { Controller, Get } from '@caffeinejs/http'
import { Suspense, renderToStream } from '@kitajs/html/suspense'

async function Orders() {
  const orders = await Promise.resolve(['Coffee', 'Tea'])

  return (
    <ul>
      {orders.map(order => (
        <li safe>{order}</li>
      ))}
    </ul>
  )
}

function Dashboard(props: { rid: number | string }) {
  return (
    <>
      {'<!doctype html>'}
      <html lang="en">
        <body>
          <h1>Orders</h1>
          <Suspense rid={props.rid} fallback={<p>Loading</p>} catch={<p>Could not load the orders</p>}>
            <Orders />
          </Suspense>
        </body>
      </html>
    </>
  )
}

@Controller('/dashboard')
export class DashboardController {
  @Get('/')
  dashboard() {
    return HTML(renderToStream(rid => <Dashboard rid={rid} />))
  }
}
```

- A stream gains no doctype, so the page writes its own. React writes one for an `<html>` root.
- A stream that fails before its first chunk is answered by the application's error handlers. One that fails later cuts
  the page, since the status has already been sent.
- Give every `Suspense` of `@kitajs/html` a `catch`. Without one, a failure cuts the page, or ends the process when the
  page component is `async`.
- Keep the page component passed to `renderToStream` synchronous, and load what it needs in the handler. A page that
  awaits before its `Suspense` never sends the content that comes late.
- Pass `ctx.signal` to a renderer or a `fetch` that takes one. It aborts when the client leaves or the route's timeout
  fires, so work nobody waits for stops.
- `@kitajs/html` streams inline scripts without a nonce. Under a Content-Security-Policy that refuses them, such as the
  default one of `helmet()`, the browser keeps showing the fallback.

With React, pass `renderToReadableStream(...)`, or pipe `renderToPipeableStream(...)` into a `PassThrough` and pass that.

## Doctype and content type

A document that starts with `<html>` and has no doctype gains `<!doctype html>`. A fragment is left as it is. Turn the
prefix off for one response with `HTML(page, { doctype: false })`.

`Content-Type` is `text/html; charset=utf-8`, unless the route's `@Produces` or the handler's own
`ctx.header('content-type', ...)` set another.

## Error pages

An error handler returns `HTML(...)` as a route handler does:

```tsx
import { HTML } from '@caffeinejs/html'
import { Catch, ErrHTTPNotFound, type ErrorHandler, type IContext } from '@caffeinejs/http'

@Catch(ErrHTTPNotFound)
export class NotFoundPage implements ErrorHandler<ErrHTTPNotFound> {
  handle(ctx: IContext) {
    ctx.status(404)

    return HTML(
      <html lang="en">
        <body>
          <h1>Page not found</h1>
        </body>
      </html>,
    )
  }
}
```

Register it for the whole application with `.errorHandling(e => e.globalHandlers(NotFoundPage))`.

## Assets and inline scripts

`assetURL(ctx, path)` from `@caffeinejs/static` gives the fingerprinted URL of a file the application serves, and
`cspNonce(ctx)` the request's nonce for an inline script:

```tsx
import { HTML } from '@caffeinejs/html'
import { Controller, Get, type IContext } from '@caffeinejs/http'
import { cspNonce } from '@caffeinejs/http/helmet'
import { assetURL } from '@caffeinejs/static'

@Controller('/')
export class HomeController {
  @Get('/', p => [p.context()])
  home(ctx: IContext) {
    return HTML(
      <html lang="en">
        <head>
          <link rel="stylesheet" href={assetURL(ctx, 'site.css')} />
        </head>
        <body>
          <script nonce={cspNonce(ctx)}>{'console.log("ready")'}</script>
        </body>
      </html>,
    )
  }
}
```

The policy names the directives that carry the nonce:

```ts
import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { helmet } from '@caffeinejs/http/helmet'
import { staticFiles } from '@caffeinejs/static'

const app = createWebApplication({ adapter: node() })
  .use(helmet(h => h.contentSecurityPolicy({ nonceDirectives: ['script-src'] })))
  .use(staticFiles(s => s.serve('public')))
```

## License

[MIT](LICENSE)
