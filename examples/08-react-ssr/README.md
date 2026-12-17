# React SSR

A small coffee shop whose pages React draws and Caffeine serves. A controller owns each route, loads the data and
answers with a page. The browser then hydrates that page, so its React components become interactive.

It shows:

- **Typed pages.** `this.pages.render(ctx, 'Product', { product, reviews })` checks the props against the `Product`
  component.
- **Live editing.** In development, a saved component or stylesheet changes the open page and keeps its state.
- **A production build.** Vite writes hashed files and `@caffeinejs/static` serves them, compressed ahead of time.
- **A form that works without JavaScript**, with a redirect after the post and protection against other sites posting it.
- **A 404 page** drawn by React.

## Run it

From the repository root:

```sh
make example:react-ssr
```

Or, once the packages are built (`npm run build`):

```sh
npm run dev -w @caffeinejs/example-react-ssr
```

Open <http://127.0.0.1:9030>. Raise the quantity of a product, then edit `web/components/Quantity.tsx` and save: the
page changes and the quantity stays. Edit a file under `src/` and the server restarts, then the open page reloads.

To build once and serve the result as in production:

```sh
npm run build -w @caffeinejs/example-react-ssr
npm start -w @caffeinejs/example-react-ssr
```

## How a page gets to the browser

1. `ProductsController` loads the product and calls `Pages.render` with a page name and its props.
2. `Pages` calls `frontEnd(ctx)` from `@caffeinejs/vite`. It returns the code that renders and the URLs of the scripts,
   the stylesheets and the preloads. In development they come from Vite. In production they come from the build.
3. React renders the whole document to a stream, and `HTML(...)` from `@caffeinejs/html` answers with it. The props
   travel in the same document, as JSON in a `<script>` the browser does not run.
4. The browser loads the script, reads the props back and hydrates the same document.

`vite()` in `src/app.ts` decides where `frontEnd` reads from: Vite when `NODE_ENV` is not `production`, and the build
when it is. In development, Vite starts once the application listens, on its own port, normally 5173, and the page
loads its scripts and stylesheet from there. Your controllers do not go through Vite: `tsx` runs them. See
[`@caffeinejs/vite`](../../integrations/vite/README.md) for the options.

## Layout

```text
08-react-ssr/
├── vite.config.ts        caffeine() names the entries and the stylesheet: two builds, the browser's files and the
│                         code that renders on the server
├── src/                  the server
│   ├── app.ts            the application: routes, the 404 page, csrf(), vite()
│   ├── main.ts           starts the application
│   ├── pages.ts          renders a page by name, with the files frontEnd() returns
│   ├── products/         the controller and its data, in memory
│   └── errors/           the handler that answers with the 404 page
└── web/                  what React draws
    ├── shell/            glue: the HTML document, and one entry for each side
    ├── pages/            one component per page; index.ts lists them
    ├── components/       the quantity picker and the review form
    └── styles.css
```

`vite.config.ts`, `src/pages.ts` and `web/shell/` are the parts to copy into an application of your own, with the
`vite()` line of `src/app.ts`. The client entry, `web/shell/entry-client.tsx`, imports `@vitejs/plugin-react/preamble`
first: without it the page shows in development but never hydrates.

To add a page, write its component in `web/pages/`, list it in `web/pages/index.ts`, and render it by that name from a
controller.

## Limits

- Props cross to the browser as JSON, so a `Date`, a `Map` or a function does not survive. The visitor can read all of
  them: pass only what the page may show.
- Every page is in one browser script. An application with many pages would split it.
- The catalog is in memory and keeps the 50 newest reviews of each product.
- The handler loads the data before the page renders. Content that arrives late through `Suspense` would also have to
  send its data to the browser, which this example does not do.
- It sets no security headers. A Content-Security-Policy has to allow Vite's origin in development.
