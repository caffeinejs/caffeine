# @caffeinejs/templating

Named template engines for a CaffeineJS application: install them once with `Templating()`, then render with the injected `Templates` from any package.

```sh
npm install -E @caffeinejs/templating
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Rendering

```ts
import { createApplication } from '@caffeinejs/application'
import { handlebarsEngine, Templates, Templating } from '@caffeinejs/templating'
import { fileLoader } from '@caffeinejs/templating/fs'
import handlebars from 'handlebars'

const app = createApplication().install(
  Templating(t => t.add(e => e.engine(handlebarsEngine(handlebars)).loader(fileLoader('views')).layout('layout'))),
)
await app.bootstrap()

const page = await app.container.get(Templates).render('pages/home', { name: 'Ada' })
```

- A template name is a path relative to the loader's directory. The engine's extension is added to a name without one.
- A key in the data of a render wins over the same key in `defaultContext(...)`.
- The layout gets the same data, and the page's output as `body`, which replaces a `body` key in the data. Write it
  unescaped: `{{{body}}}` in Handlebars, `<%- body %>` in EJS.
- Compiled templates are cached, Handlebars partials included. Turn the cache off with `cache(false)` to see edits to
  the files.
- `renderSource(...)` runs its text as code on the server. Never build it from request input.

## HTTP views

`View(...)` from `@caffeinejs/templating/http` answers a request with a template. Never take its name from request
input.

- The data is `defaultContext(...)`, then `viewLocals(ctx)`, then the view's model: the later one wins.
- `Content-Type` is `text/html; charset=utf-8`, unless the response already has one.
- `.config({ view: { transform: false } })` on a route skips the engine's `transform(...)` for its views.

## Loaders and engines

| Function                       | Behavior                                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| `fileLoader(root)`             | Reads from one directory or the first of several with the file. Follows symbolic links   |
| `memoryLoader(templates)`      | Serves sources or precompiled functions by full name, such as `'welcome.hbs'`            |
| `handlebarsEngine(handlebars)` | Partials are named in its `partials` option and come from the loader                     |
| `ejsEngine(ejs)`               | `include()` reads from disk, relative to the template's file, and not through the loader |

An engine that only renders precompiled functions needs no `engine(...)`: give it a `memoryLoader(...)` and an
`extension(...)`.

A `TemplateLoader` of your own gets a relative path with `/` separators and the extension already added, with no empty,
`.` or `..` segment. It returns `undefined` for a template it does not have.

## License

[MIT](LICENSE)
