# Blog

A blog that VitePress builds and Caffeine serves. Each post has one URL with two representations: an HTML page
for browsers and a Markdown file for clients that ask for `text/markdown`. Every file worth compressing is
compressed ahead of time with Brotli, gzip and Zstandard.

Caffeine generates none of the content. VitePress renders the pages, `vitepress-plugin-llms` writes the Markdown
next to them, and `caffeine static build` writes the compressed variants and the manifest the server reads at
start-up.

## Run it

From the repository root:

```sh
make example:blog
```

Or, once the packages and the CLI are built (`npm run build` and `npm run build:cli`):

```sh
npm run dev -w @caffeinejs/example-blog
```

Open <http://127.0.0.1:9020>. Edit a file under `site/` and save: nodemon stops the server, builds the site again
and restarts the server, and the open page reloads itself. This takes a few seconds. It is a full-page reload,
not module hot replacement, because Caffeine serves the built output in dev as it does in production.
`nodemon.json` sets what is watched and the command that runs. Stop it with Ctrl+C: a SIGTERM sent to the
nodemon process alone can leave the server it just started running.

To build once and serve without the dev loop, run `npm start -w @caffeinejs/example-blog`.

## Try it

Ask for the same URL as HTML and as Markdown:

```sh
curl -s -H 'accept: text/html' http://127.0.0.1:9020/posts/hello-caffeine | head -c 300
curl -s -H 'accept: text/markdown' http://127.0.0.1:9020/posts/hello-caffeine
```

A client that names neither type gets HTML, the first extension in the mount's `negotiate` list. Both answers
carry `Vary: Accept, Accept-Encoding`. Each file also keeps its own URL, `/posts/hello-caffeine.md` among them.

Pick an encoding:

```sh
curl -sI -H 'accept-encoding: br' http://127.0.0.1:9020/posts/hello-caffeine | grep -i content-encoding
curl -sI -H 'accept-encoding: gzip' http://127.0.0.1:9020/posts/hello-caffeine | grep -i content-encoding
curl -sI -H 'accept-encoding: zstd' http://127.0.0.1:9020/posts/hello-caffeine | grep -i content-encoding
```

For a whole file, the server picks the encoding the request's `Accept-Encoding` weights highest, and the smallest
variant among encodings weighted the same. A `Range` request is answered from the uncompressed file. Files under
1 KiB are served uncompressed; for a larger compressible file, the build keeps each variant that saves at least 5%.

## Layout

```text
07-blog/
├── nodemon.json              the dev loop: what it watches and the command it runs
├── site/                     VitePress source
│   ├── .vitepress/config.ts  cleanUrls, the llms plugin, the dev build id
│   ├── .vitepress/reload.ts  the script a dev page polls the build id with
│   ├── index.md
│   ├── posts/*.md
│   └── public/images/*.svg   served at /images/..., the URL both formats use
└── src/
    ├── app.ts                one static mount with `negotiate: { extensions: ['.html', '.md'] }`
    ├── app.test.ts
    └── main.ts
```

Images live in `public/` and are linked by absolute path (`/images/espresso.svg`). VitePress would rewrite a
relative image to a hashed `assets/` URL in the HTML but not in the Markdown, and the Markdown's link would break.

## Tests

```sh
npm test -w @caffeinejs/example-blog
```

The suite builds the site from the current sources into a temporary directory, so it can run while the dev loop
is serving `site/.vitepress/dist`.
