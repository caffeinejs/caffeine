import type { MethodSpec } from './decorators/registrar/index.js'

/** Turns an operation's call into another shape than `Promise<T>`, such as one that takes a callback. */
export interface CallAdapter<T extends (...args: never[]) => unknown = (...args: never[]) => unknown> {
  adapt(invoker: (...args: unknown[]) => Promise<unknown>): T
}

export interface CallAdapterFactory {
  provide(spec: MethodSpec): CallAdapter | null
}
