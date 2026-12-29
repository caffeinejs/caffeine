# @caffeinejs/cli

The `caffeine` command of CaffeineJS: it scaffolds a new application and generates the code an application builds
from, such as its module graph. It also builds and verifies static release directories.

```sh
npm install -E -D @caffeinejs/cli
```

```sh
npx @caffeinejs/cli scaffold my-app   # a new application in ./my-app, before any install
npx caffeine generate modules         # in an application: the module graph, from .caffeinerc.*
npx caffeine static build --root web/dist
npx caffeine static verify --root staged/web
npx caffeine --version
```

The command is a native binary. npm installs the one for your platform as an optional dependency, so an install with
optional dependencies left out (`--omit=optional`) has no `caffeine` to run. Binaries are built for Linux (x64 and
arm64, glibc and musl), macOS (x64 and arm64) and Windows (x64).

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Configuration

`caffeine generate modules` reads `.caffeinerc.ts`, `.js`, `.mjs`, `.json`, `.yaml` or `.yml` in the current directory,
or the file `--config` names:

```ts
import { defineConfig } from '@caffeinejs/cli'

export default defineConfig({
  modules: {
    include: ['src/**/*.ts'],
    exclude: ['**/main.ts', '**/*.test.ts'],
  },
})
```

`moduleName`, a function that maps a folder name to the name of its module, needs a TypeScript or JavaScript config.

A class is provided only when it is a named export and imports its decorator, such as `@Injectable` or `@Controller`,
from the Caffeine package that defines it.

## Static releases

Install `@caffeinejs/static` in the project before running `caffeine static build` or `caffeine static verify`.
The command loads that project's `@caffeinejs/static/build` implementation.

```sh
npx caffeine static build --cwd ./my-app --root web/dist --exclude 'assets/*.map'
npx caffeine static verify --cwd ./my-app --root staged/web
```

Place `static` immediately after `caffeine`, followed by `build` or `verify`. `--root DIR` is required.
`--cwd PROJECT` selects the project and defaults to the current working directory. A relative `--root` resolves
from the selected project directory. `--exclude GLOB` leaves out the files a glob on root-relative paths matches and
may be repeated. It applies to `build` only: `verify` with `--exclude` exits 2. Each command reports file count,
variant count and bytes. Exit codes are 0 for success, 1 for a build or verification failure and 2 for invalid
arguments.

## License

[MIT](LICENSE)
