import { Binding } from './binding.js'
import { ContainerOps } from './container_interface.js'
import { InjectionToken } from './key.js'

/** What a {@link Factory}, an interceptor or a post-processor is told of the binding being resolved. */
export interface ResolutionContext {
  readonly container: ContainerOps

  readonly key: InjectionToken<unknown>

  readonly binding: Binding<any>
}
