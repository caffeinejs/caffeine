import { getInjectionMetadata } from './registrar/index.js'

/** Marks the method called on each new instance, built and injected. A promise it returns is not awaited. */
export function PostConstruct() {
  return function (_target: Object, context: ClassMemberDecoratorContext) {
    getInjectionMetadata(context.metadata).postConstruct(context.name)
  }
}
