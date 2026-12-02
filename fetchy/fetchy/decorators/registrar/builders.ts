import type { Duration } from '@caffeinejs/std/duration'

import type { ParamDescriptor } from '../../internal/param_descriptor.js'
import { normalizePath } from '../../internal/path_util.js'
import type { RequestBodyConverter } from '../../request_body_converter.js'
import type { ResponseConverter } from '../../response_converter.js'
import type { ResponseHandler } from '../../response_handler.js'
import type { RetryOptions } from '../../retry/options.js'
import type { ClassSpec, MethodSpec } from './builders.definition.js'

/** The settings a class and an operation both take. */
export abstract class SpecBuilder {
  #path?: string
  #headers?: Headers
  #formURLEncoded = false
  #multipart = false
  #responseConverter?: ResponseConverter
  #requestBodyConverter?: RequestBodyConverter
  #responseHandler?: ResponseHandler
  #retry?: RetryOptions
  #timeout?: Duration

  path(path: string): this {
    this.#path = path
    return this
  }

  header(name: string, value: string): this {
    this.#headers ??= new Headers()
    this.#headers.set(name, value)
    return this
  }

  formURLEncoded(): this {
    this.#formURLEncoded = true
    return this
  }

  multipart(): this {
    this.#multipart = true
    return this
  }

  responseConverter(converter: ResponseConverter): this {
    this.#responseConverter = converter
    return this
  }

  requestBodyConverter(converter: RequestBodyConverter): this {
    this.#requestBodyConverter = converter
    return this
  }

  responseHandler(handler: ResponseHandler): this {
    this.#responseHandler = handler
    return this
  }

  retry(options: RetryOptions): this {
    this.#retry = options
    return this
  }

  timeout(timeout: Duration): this {
    this.#timeout = timeout
    return this
  }

  protected shared(): ClassSpec {
    return {
      // Unset stays undefined, so a subclass that sets no path keeps its base class's, while `''` clears it.
      path: this.#path === undefined ? undefined : normalizePath(this.#path),
      headers: this.#headers ?? new Headers(),
      formURLEncoded: this.#formURLEncoded,
      multipart: this.#multipart,
      responseConverter: this.#responseConverter,
      requestBodyConverter: this.#requestBodyConverter,
      responseHandler: this.#responseHandler,
      retry: this.#retry,
      timeout: this.#timeout,
    }
  }
}

export class ClassBuilder extends SpecBuilder {
  #api = false

  api(): this {
    this.#api = true
    return this
  }

  isAPI(): boolean {
    return this.#api
  }

  toClassSpec(): ClassSpec {
    return this.shared()
  }
}

export class MethodBuilder extends SpecBuilder {
  /** The member that declares the operation. */
  readonly name: string | symbol
  /** The key under which a client built by `FetchyClient.create()` holds this operation's invoker. */
  readonly key: symbol

  #httpMethod?: string
  #params: ParamDescriptor[] = []
  #callback = false
  #noRetry = false

  constructor(name: string | symbol) {
    super()
    this.name = name
    this.key = Symbol(String(name))
  }

  httpMethod(method: string): this {
    this.#httpMethod = method
    return this
  }

  callback(value: boolean): this {
    this.#callback = value
    return this
  }

  noRetry(value: boolean): this {
    this.#noRetry = value
    return this
  }

  param(descriptor: ParamDescriptor): this {
    this.#params.push(descriptor)
    return this
  }

  toMethodSpec(): MethodSpec {
    const shared = this.shared()

    return {
      ...shared,
      name: String(this.name),
      httpMethod: this.#httpMethod ?? '',
      path: shared.path ?? '',
      params: [...this.#params],
      callback: this.#callback,
      noRetry: this.#noRetry,
    }
  }
}
