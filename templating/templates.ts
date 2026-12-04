import { errMessage } from '@caffeinejs/std/err'
import { LRUCache } from 'lru-cache'

import { ErrTemplateNotFound, ErrTemplatingConfiguration } from './errors.js'

/** What a template renders: the data merged for this render. */
export type TemplateData = Readonly<Record<string, unknown>>

/** A compiled template. Precompiled ones (`runtime.template(spec)`) are served by `memoryLoader`. */
export type TemplateFunction = (data: TemplateData) => string | Promise<string>

/** Runs on every rendered output, after the layout, such as an HTML minifier. */
export type TemplateTransform = (output: string) => string | Promise<string>

export interface TemplateSource {
  readonly source: string
  /** Where it came from, as the loader names it: an absolute path for `fileLoader`, the name for `memoryLoader`. */
  readonly filename: string
}

export interface TemplateLoader {
  /** `name` is relative, validated, and carries its extension. Answers `undefined` when there is no such template. */
  load(
    name: string,
  ): TemplateSource | TemplateFunction | undefined | Promise<TemplateSource | TemplateFunction | undefined>
}

export interface CompileContext {
  /** The loaded template's `filename`; `undefined` for `renderSource`. */
  readonly filename: string | undefined
  /**
   * Loads another template of the same engine registration by name, such as a partial.
   * @throws ErrTemplateNotFound
   */
  load(name: string): Promise<TemplateSource | TemplateFunction>
}

export interface TemplateEngine {
  /** Appended, after a dot, to a name without an extension: `'hbs'`. */
  readonly extension: string
  compile(source: string, context: CompileContext): TemplateFunction | Promise<TemplateFunction>
}

export interface RenderOptions {
  /** The registration's name from `add(name, …)`; the default one when absent. */
  engine?: string
  /**
   * Replaces the registration's layout for this render; `false` renders none. The page's output reaches the layout as
   * `body`, which replaces a `body` key in the data.
   */
  layout?: string | false
  /** `false` skips the registration's transform. */
  transform?: boolean
}

export interface TemplateRegistration {
  readonly name: string | undefined // undefined: the default
  readonly engine: TemplateEngine | undefined
  readonly loader: TemplateLoader | undefined
  readonly extension: string // '' appends nothing
  readonly layout: string | undefined
  readonly defaultContext: TemplateData
  readonly transform: TemplateTransform | undefined
}

export function resolveTemplateName(name: string, extension: string): string {
  const segments = name.split('/')
  if (
    name === '' ||
    name.includes('\0') ||
    name.includes('\\') ||
    name.startsWith('/') ||
    segments.some(segment => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new ErrTemplateNotFound(
      name,
      'a template name is a relative path with no empty, "." or ".." segment, no "\\" and no NUL',
      'Pass a path relative to the loader\'s roots, such as "pages/home"',
    )
  }

  return extension !== '' && !segments[segments.length - 1]!.includes('.') ? `${name}.${extension}` : name
}

interface Entry {
  readonly key: string
  readonly registration: TemplateRegistration
}

/**
 * Renders templates through the engines `Templating()` installed. Built by `Templating()`. Inject it; do not
 * construct it.
 */
export class Templates {
  readonly #entries = new Map<string | undefined, Entry>()
  readonly #cache: LRUCache<string, Promise<TemplateFunction>> | undefined

  constructor(
    registrations: readonly TemplateRegistration[],
    cache: { readonly enabled: boolean; readonly size: number },
  ) {
    registrations.forEach((registration, index) => {
      this.#entries.set(registration.name, { key: String(index), registration })
    })
    this.#cache = cache.enabled ? new LRUCache<string, Promise<TemplateFunction>>({ max: cache.size }) : undefined
  }

  /**
   * Renders the template `name` with `data` merged over the engine's default context.
   * @throws ErrTemplateNotFound
   * @throws ErrTemplatingConfiguration
   */
  async render(name: string, data?: object, options?: RenderOptions): Promise<string> {
    const entry = this.#entry(options?.engine, `template "${name}"`)
    const page = await this.#byName(entry, name)
    return this.#finish(entry, page, data, options)
  }

  /**
   * Renders a template given as a string. `source` is template code that runs on the server: never build it from
   * request input.
   * @throws ErrTemplatingConfiguration
   */
  async renderSource(source: string, data?: object, options?: RenderOptions): Promise<string> {
    const subject = 'a template source'
    const entry = this.#entry(options?.engine, subject)
    const page = await this.#cached(`${entry.key}\0s\0${source}`, () =>
      this.#compile(entry.registration, source, undefined, subject),
    )
    return this.#finish(entry, page, data, options)
  }

  /** Empties the cache of compiled templates. */
  clearCache(): void {
    this.#cache?.clear()
  }

  #entry(engine: string | undefined, subject: string): Entry {
    const entry = this.#entries.get(engine)
    if (entry !== undefined) {
      return entry
    }

    if (engine === undefined) {
      throw new ErrTemplatingConfiguration(
        errMessage(`Cannot render ${subject}: no default template engine was added`)
          .solutions(
            'Pass the engine to render with, such as { engine: "mail" }',
            'Or add a default one with .add(e => e.engine(...))',
          )
          .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
          .build(),
      )
    }

    throw new ErrTemplatingConfiguration(
      errMessage(`Cannot render ${subject}: no template engine is named "${engine}"`)
        .solutions(`Add it with .add("${engine}", e => e.engine(...))`)
        .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
        .build(),
    )
  }

  async #byName(entry: Entry, name: string): Promise<TemplateFunction> {
    const resolved = resolveTemplateName(name, entry.registration.extension)
    return this.#cached(`${entry.key}\0n\0${resolved}`, async () => {
      const loaded = await this.#load(entry.registration, name, resolved)
      return typeof loaded === 'function'
        ? loaded
        : this.#compile(entry.registration, loaded.source, loaded.filename, `template "${name}"`)
    })
  }

  async #load(
    registration: TemplateRegistration,
    name: string,
    resolved: string,
  ): Promise<TemplateSource | TemplateFunction> {
    const label = registration.name ?? 'default'
    if (registration.loader === undefined) {
      throw new ErrTemplatingConfiguration(
        errMessage(`Cannot render template "${name}": template engine "${label}" has no loader`)
          .solutions('Give it one with .loader(fileLoader("views")) from @caffeinejs/templating/fs')
          .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
          .build(),
      )
    }

    const loaded = await registration.loader.load(resolved)
    if (loaded === undefined) {
      throw new ErrTemplateNotFound(name, `template engine "${label}" has no "${resolved}"`)
    }

    return loaded
  }

  async #compile(
    registration: TemplateRegistration,
    source: string,
    filename: string | undefined,
    subject: string,
  ): Promise<TemplateFunction> {
    if (registration.engine === undefined) {
      throw new ErrTemplatingConfiguration(
        errMessage(
          `Cannot compile ${subject}: template engine "${registration.name ?? 'default'}" has no engine to compile a source`,
        )
          .solutions(
            'Set one with .engine(handlebarsEngine(handlebars))',
            'Or load precompiled template functions with memoryLoader({ "page.hbs": template })',
          )
          .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
          .build(),
      )
    }

    return registration.engine.compile(source, {
      filename,
      load: name => this.#load(registration, name, resolveTemplateName(name, registration.extension)),
    })
  }

  #cached(key: string, create: () => Promise<TemplateFunction>): Promise<TemplateFunction> {
    const cache = this.#cache
    if (cache === undefined) {
      return create()
    }

    const hit = cache.get(key)
    if (hit !== undefined) {
      return hit
    }

    const promise = create()
    cache.set(key, promise)
    promise.catch(() => {
      if (cache.peek(key) === promise) {
        cache.delete(key)
      }
    })

    return promise
  }

  async #finish(
    entry: Entry,
    page: TemplateFunction,
    data: object | undefined,
    options: RenderOptions | undefined,
  ): Promise<string> {
    const { registration } = entry
    const merged = { ...registration.defaultContext, ...data }
    let output = await page(merged)

    const layout = options?.layout !== undefined ? options.layout : registration.layout
    if (typeof layout === 'string') {
      const layoutPage = await this.#byName(entry, layout)
      output = await layoutPage({ ...merged, body: output })
    }

    if (registration.transform !== undefined && options?.transform !== false) {
      output = await registration.transform(output)
    }

    return output
  }
}
