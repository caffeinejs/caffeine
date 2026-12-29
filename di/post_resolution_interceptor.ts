import { ResolutionContext } from './resolution_context.js'

/** Receives each new instance and returns the one to use, itself or a replacement. */
export type PostResolutionInterceptor<T = any> = (ctx: ResolutionContext, instance: T) => T
