import { ResolutionContext } from './resolution_context.js'

/**
 * Sees the instances the container builds, and may replace them. Add one to `container.postProcessors` before the
 * container compiles.
 */
export interface PostProcessor {
  /** Called before the post-construct hook. Returns the instance to use. */
  beforeInit(ctx: ResolutionContext, instance: unknown): unknown

  /** Called after the post-construct hook. Returns the instance to use. */
  afterInit(ctx: ResolutionContext, instance: unknown): unknown
}
