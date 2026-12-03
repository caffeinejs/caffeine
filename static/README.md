# @caffeinejs/static

Static file serving for a CaffeineJS HTTP application, a single-page application included.

```sh
npm install -E @caffeinejs/static
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Verify a staged release

After the frontend build finishes, run the finalizer on its output. Before publishing, verify the directory that will actually be deployed.

```ts
import { buildStatic, verifyStatic } from '@caffeinejs/static/build'

await buildStatic({ root: 'web/dist' })
const { files, variants, bytes } = await verifyStatic({ root: 'staged/web' })
```

`verifyStatic` reads the release without modifying it. It checks each stored object's length and SHA-256, then checks that each gzip, Brotli or zstd representation decodes to its identity's length and SHA-256. Its byte count includes the stored variants. A failure rejects with `ErrStaticManifest` and identifies the failing object. Install `@caffeinejs/cli` as a development dependency to run the same operations from a build tool. The command loads the selected project's `@caffeinejs/static/build` implementation.

```sh
caffeine static build --root web/dist
caffeine static verify --root staged/web
```

Use `--cwd PROJECT` to select another project. A relative `--root` resolves from that directory.
Build reports the uncompressed bytes. Verify reports all stored bytes checked, including compressed variants.

## License

[MIT](LICENSE)
