import { FeatureBuilder, kFeatureName, type BootstrapKit, type FeatureConfigureKit } from '@caffeinejs/application'
import { Scopes, token } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from '../../context.js'
import type { CatchByMap } from '../routing/route.js'
import { ErrConfiguration } from './common.js'
import { buildCatchByMap, ErrorHandlerProvider, type ErrorHandlerRef } from './handler.js'
import { kErrorHandlingOptions } from './keys.js'
import type { ProblemIssue } from './problem.js'
import {
  defaultProblemFormats,
  mediaTypeCharset,
  mediaTypeEssence,
  type ProblemFormat,
  type ProblemSerializer,
} from './serializer.js'

/** The handlers `globalHandlers` enrolled, by the error type each renders. */
const kGlobalCatchBy = token<CatchByMap>(Symbol('caffeine:http:global-catch-by'))

/**
 * Rewrites one entry of a validation problem before it is sent, such as to rename its code or translate its detail.
 * When one throws, that entry and the later ones go out as the framework built them.
 */
export type ProblemIssueMapper = (ctx: IContext, issue: ProblemIssue) => ProblemIssue

/** The problem a request that fails its schema answers with. */
export interface ValidationProblemOptions {
  /** URI reference naming the kind of problem. `about:blank` by default. */
  type?: string
  /** The status phrase by default: "Unprocessable Content" for the body, "Bad Request" for the other slots. */
  title?: string
  /** `ERR_VALIDATION` by default. */
  code?: string
  /** The most entries a problem lists, an integer of at least 1. 25 by default. */
  maxErrors?: number
  /** Rewrites each entry before it is sent. */
  issue?: ProblemIssueMapper
}

/** What the error-handling feature settled on, for the server's error handler. */
export interface GlobalErrorHandlerOptions {
  /**
   * Sends the stack and the causes behind it as `stacktrace` on every problem the error handler renders. Off by
   * default.
   */
  exposeStacktrace?: boolean
  /**
   * The formats a problem is offered in, keyed by {@link mediaTypeEssence}. The first is the one a request that names
   * none gets.
   */
  formats?: ReadonlyMap<string, ProblemFormat>
  /** The problem a request that fails its schema answers with, its defaults applied. */
  validation?: ValidationProblemOptions & Required<Pick<ValidationProblemOptions, 'type' | 'code' | 'maxErrors'>>
}

/**
 * Configures how the application answers errors: `.errorHandling(e => e.globalHandlers(HTTPErrorHandler))`. By default,
 * an unexpected error answers 500 and says nothing of its cause.
 */
export class ErrorHandlingBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'error-handling'

  readonly #handlers: ErrorHandlerRef[] = []
  // Filled at bootstrap: the handlers are bindings, and nothing is registered while features configure.
  readonly #catchBy: CatchByMap = new Map()
  #exposeStacktrace = false
  readonly #formats = defaultProblemFormats()
  #validation: ValidationProblemOptions = {}

  /**
   * Enrols `@Catch` handler classes to render their errors for the whole application. A handler not enrolled here
   * renders only where `@CatchWith` names it.
   *
   * @throws ErrConfiguration at start-up when a handler has no binding, is not decorated with `@Catch`, or handles an
   *   error type another enrolled handler already handles.
   */
  globalHandlers(...handlers: ErrorHandlerRef[]): this {
    this.#handlers.push(...handlers)
    return this
  }

  /**
   * Sends the stack and the causes behind it as `stacktrace` on every problem the error handler renders. Turn it on in
   * development only: a stack names source paths, and a cause can name hosts and driver detail.
   */
  exposeStacktrace(enabled = true): this {
    this.#exposeStacktrace = enabled
    return this
  }

  /**
   * Renders problems as `mediaType` for a client whose `Accept` asks for it, such as an HTML page for a browser. Escape
   * what you write into HTML: a problem can hold text the client sent.
   *
   * @throws ErrConfiguration when `mediaType` is not a `type/subtype` pair, holds a wildcard, or names a charset other
   *   than UTF-8.
   */
  serializer(mediaType: string, serialize: ProblemSerializer): this {
    const essence = mediaTypeEssence(mediaType)

    if (!/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(essence)) {
      throw new ErrConfiguration(
        errMessage(`Cannot serialize problems as "${mediaType}": it is not a media type`)
          .solutions('Pass a type and a subtype without a wildcard, such as "text/html"')
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    const charset = mediaTypeCharset(mediaType)
    if (charset !== undefined && charset !== 'utf-8') {
      throw new ErrConfiguration(
        errMessage(
          `Cannot serialize problems as "${mediaType}": a serializer's string is sent as UTF-8, not in the charset it names`,
        )
          .solutions(`Leave the charset out, or name it: "${essence}; charset=utf-8"`)
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    this.#formats.set(essence, { mediaType, serialize })
    return this
  }

  /**
   * Configures the problem a request that fails its schema answers with. A later call replaces only the options it
   * names.
   *
   * @throws ErrConfiguration when `maxErrors` is not an integer of at least 1.
   */
  validation(options: ValidationProblemOptions): this {
    const { maxErrors } = options
    if (maxErrors !== undefined && !(Number.isInteger(maxErrors) && maxErrors >= 1)) {
      throw new ErrConfiguration(
        errMessage(`Cannot set the validation "maxErrors" to "${maxErrors}": it is not an integer of at least 1`)
          .solutions('Pass an integer of at least 1, such as 25')
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    this.#validation = { ...this.#validation, ...options }
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    kit.container.bind(kGlobalCatchBy, t => t.toValue(this.#catchBy).lifetime(Scopes.SINGLETON).internal())
    kit.container.bind(ErrorHandlerProvider, t => t.toSelf([kGlobalCatchBy]).lifetime(Scopes.SINGLETON).internal())

    // What the engine installs the server's error handler with, ahead of everything `.use(...)` registers.
    kit.container.bind(kErrorHandlingOptions, t =>
      t
        .toValue({
          exposeStacktrace: this.#exposeStacktrace,
          formats: this.#formats,
          validation: {
            ...this.#validation,
            type: this.#validation.type ?? 'about:blank',
            code: this.#validation.code ?? 'ERR_VALIDATION',
            maxErrors: this.#validation.maxErrors ?? 25,
          },
        })
        .lifetime(Scopes.SINGLETON)
        .internal(),
    )
  }

  protected override bootstrap(kit: BootstrapKit<C>): void {
    const catchBy = buildCatchByMap(kit.container, this.#handlers, {
      owner: 'the application',
      declaredBy: '"globalHandlers"',
    })
    for (const [errorType, handler] of catchBy ?? []) {
      this.#catchBy.set(errorType, handler)
    }

    if (this.#exposeStacktrace) {
      kit.logger.warn(
        'Error handling is sending stack traces to clients: every error body carries "stacktrace", including ' +
          'the causes behind it. Leave this off outside a development deployment',
      )
    }
  }
}
