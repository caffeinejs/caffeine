import { $aop, kAspectLabel, kAspectPointcuts, type Pointcut, type PointcutBuilders } from '../aop.js'
import { ErrInvalidDecorator } from '../errors.js'
import type { Injection, InjectionsFor } from '../injection.js'
import { errMessage } from '../internal/util/errutil/index.js'
import { Scopes } from '../scope.js'
import { Ctor } from '../types.js'
import { defineInjectable } from './registrar/index.js'

/**
 * Registers a class that implements {@link MethodAspect} as a singleton, without `@Injectable`. Of several aspects on
 * one method, the one with the lowest `@Order` is the outermost.
 *
 * @param deps - One injection per constructor parameter, in order.
 *
 * @example
 * ```ts
 * @Aspect(p => [p.forClass(UserService, 'findUser')], [Logger])
 * class LoggingAspect implements MethodAspect<UserService> {
 *   constructor(private readonly logger: Logger) {}
 * }
 * ```
 */
export function Aspect(
  pointcuts: Pointcut[] | ((p: PointcutBuilders) => Pointcut[]),
): (aspectClass: Ctor<unknown, []>, context: ClassDecoratorContext) => void
export function Aspect<A extends unknown[]>(
  pointcuts: Pointcut[] | ((p: PointcutBuilders) => Pointcut[]),
  deps: [...InjectionsFor<A>],
): (aspectClass: Ctor<unknown, A>, context: ClassDecoratorContext) => void
export function Aspect(arg: Pointcut[] | ((p: PointcutBuilders) => Pointcut[]), deps: Injection[] = []) {
  const pointcuts = typeof arg === 'function' ? arg($aop) : arg

  return (aspectClass: Ctor, context: ClassDecoratorContext): void => {
    if (pointcuts.length === 0) {
      throw new ErrInvalidDecorator(
        errMessage(`Cannot configure @Aspect on "${String(context.name)}": at least one pointcut is required`)
          .reference('@caffeinejs/di', ErrInvalidDecorator)
          .build(),
      )
    }

    defineInjectable(context.metadata, aspectClass, config => {
      config
        .type(aspectClass)
        .label(kAspectLabel)
        .dependencies(deps)
        .scope(Scopes.SINGLETON)
        .tag(kAspectPointcuts, pointcuts)
    })
  }
}
