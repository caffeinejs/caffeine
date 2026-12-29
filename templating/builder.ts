import { FeatureBuilder, kFeatureName, type FeatureConfigureKit } from '@caffeinejs/application'
import { errMessage } from '@caffeinejs/std/err'

import { ErrTemplateNotFound, ErrTemplatingConfiguration } from './errors.js'
import {
  resolveTemplateName,
  Templates,
  type TemplateData,
  type TemplateEngine,
  type TemplateLoader,
  type TemplateRegistration,
  type TemplateTransform,
} from './templates.js'

/** The settings of the templating configuration block. */
export interface TemplatingConfig {
  /** Whether compiled templates are kept between renders. */
  cache: boolean
  /** How many compiled templates the cache keeps, across every engine. */
  cacheSize: number
}

const kRegistration = Symbol('caffeine.templating.registration')

/** Configures one template engine. It needs an engine, a loader or both. */
export class TemplateEngineBuilder {
  #engine: TemplateEngine | undefined
  #loader: TemplateLoader | undefined
  #extension: string | undefined
  #layout: string | undefined
  #defaultContext: object | undefined
  #transform: TemplateTransform | undefined

  engine(engine: TemplateEngine): this {
    this.#engine = engine
    return this
  }

  loader(loader: TemplateLoader): this {
    this.#loader = loader
    return this
  }

  /** The extension of a template name given without one, such as `'hbs'`. Defaults to the engine's. */
  extension(extension: string): this {
    this.#extension = extension
    return this
  }

  /** Wraps the engine's pages in the template `name`, which receives a page's output as `body`. */
  layout(name: string): this {
    this.#layout = name
    return this
  }

  /** Data for every render of this engine. A key in the render's own data wins. */
  defaultContext(data: object): this {
    this.#defaultContext = data
    return this
  }

  transform(transform: TemplateTransform): this {
    this.#transform = transform
    return this
  }

  [kRegistration](name: string | undefined): TemplateRegistration {
    let extension = this.#engine?.extension ?? ''
    if (this.#extension !== undefined) {
      extension = this.#extension.startsWith('.') ? this.#extension.slice(1) : this.#extension
      if (extension === '') {
        throw new ErrTemplatingConfiguration(
          errMessage(`Cannot set the extension of template engine "${name ?? 'default'}": it is empty`)
            .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
            .build(),
        )
      }
    }

    return {
      name,
      engine: this.#engine,
      loader: this.#loader,
      extension,
      layout: this.#layout,
      defaultContext: { ...this.#defaultContext } as TemplateData,
      transform: this.#transform,
    }
  }
}

/** Configures the templating feature. It needs at least one template engine. */
export class TemplatingBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'templating'

  readonly #builders = new Map<string | undefined, TemplateEngineBuilder>()
  #cache: boolean | undefined
  #cacheSize: number | undefined
  #config: Partial<TemplatingConfig> | undefined

  /** Adds the default template engine, the one a render uses when it names none. */
  add(configure: (engine: TemplateEngineBuilder) => void): this
  /** Adds a template engine under `name`, which a render picks with `{ engine: name }`. */
  add(name: string, configure: (engine: TemplateEngineBuilder) => void): this
  add(
    nameOrConfigure: string | ((engine: TemplateEngineBuilder) => void),
    maybeConfigure?: (engine: TemplateEngineBuilder) => void,
  ): this {
    const name = typeof nameOrConfigure === 'string' ? nameOrConfigure : undefined
    const configure = typeof nameOrConfigure === 'string' ? maybeConfigure! : nameOrConfigure

    if (name === '') {
      throw new ErrTemplatingConfiguration(
        errMessage('Cannot add a template engine named "": a name must not be empty')
          .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
          .build(),
      )
    }

    if (this.#builders.has(name)) {
      throw new ErrTemplatingConfiguration(
        errMessage(`Cannot add template engine "${name ?? 'default'}": one with that name is already added`)
          .solutions('Remove the second .add(...), or give it a name of its own')
          .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
          .build(),
      )
    }

    const builder = new TemplateEngineBuilder()
    configure(builder)
    this.#builders.set(name, builder)

    return this
  }

  /** Whether compiled templates are kept between renders. Default: `true`. */
  cache(enabled: boolean): this {
    this.#cache = enabled
    return this
  }

  /** How many compiled templates the cache keeps, across every engine: at least 1. Defaults to `100`. */
  cacheSize(size: number): this {
    this.#cacheSize = size
    return this
  }

  /** Fills in what `cache(...)` and `cacheSize(...)` did not set. */
  config(config: Partial<TemplatingConfig>): this {
    this.#config = config
    return this
  }

  protected override async configure(kit: FeatureConfigureKit<C>): Promise<void> {
    if (this.#builders.size === 0) {
      throw new ErrTemplatingConfiguration(
        errMessage('Cannot install templating: no template engine was added')
          .solutions(
            'Add one, such as Templating(t => t.add(e => e.engine(handlebarsEngine(handlebars)).loader(fileLoader("views"))))',
          )
          .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
          .build(),
      )
    }

    const registrations = [...this.#builders].map(([name, builder]) => builder[kRegistration](name))
    for (const registration of registrations) {
      const label = registration.name ?? 'default'
      if (registration.engine === undefined && registration.loader === undefined) {
        throw new ErrTemplatingConfiguration(
          errMessage(`Cannot add template engine "${label}": it has neither an engine nor a loader`)
            .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
            .build(),
        )
      }

      if (registration.layout !== undefined && registration.loader === undefined) {
        throw new ErrTemplatingConfiguration(
          errMessage(`Cannot add template engine "${label}": its layout "${registration.layout}" needs a loader`)
            .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
            .build(),
        )
      }
    }

    const size = this.#cacheSize ?? this.#config?.cacheSize ?? 100
    if (!Number.isInteger(size) || size < 1) {
      throw new ErrTemplatingConfiguration(
        errMessage(`Cannot set the template cache size to ${size}: it must be a whole number of at least 1`)
          .solutions('Turn the cache off with .cache(false) instead')
          .reference('@caffeinejs/templating', ErrTemplatingConfiguration)
          .build(),
      )
    }

    const enabled = this.#cache ?? this.#config?.cache ?? true

    for (const { name, layout, loader, extension } of registrations) {
      if (layout === undefined) {
        continue
      }

      const resolved = resolveTemplateName(layout, extension)
      if ((await loader!.load(resolved)) === undefined) {
        throw new ErrTemplateNotFound(layout, `template engine "${name ?? 'default'}" has no layout "${resolved}"`)
      }
    }

    kit.container.bind(Templates, t => t.toValue(new Templates(registrations, { enabled, size })))
  }
}
