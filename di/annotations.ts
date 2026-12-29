import { ErrInvalidDecorator } from './errors.js'
import { errMessage } from './internal/util/errutil/index.js'
import {
  type Annotation,
  type AnnotationOptions,
  type AnnotationTarget,
  isWritten,
  kAnnotationOptions,
  reflect,
} from './reflect.js'
import type { AnyClass } from './types.js'

interface Targets {
  class: [target: AnyClass, context: ClassDecoratorContext]
  method: [target: Function, context: ClassMethodDecoratorContext]
  field: [target: undefined, context: ClassFieldDecoratorContext]
  accessor: [target: ClassAccessorDecoratorTarget<unknown, unknown>, context: ClassAccessorDecoratorContext]
  getter: [target: Function, context: ClassGetterDecoratorContext]
  setter: [target: Function, context: ClassSetterDecoratorContext]
}

interface Members<Static extends boolean, Private extends boolean> {
  /** `false` refuses a static member and `true` takes only those; left out, both are taken. */
  readonly static?: Static
  /** `false` refuses a `#`-private member and `true` takes only those; left out, both are taken. */
  readonly private?: Private
}

// A member's context carries the modifiers the annotation fixes; a class has none.
type ContextOf<K extends AnnotationTarget, Static extends boolean, Private extends boolean> = K extends 'class'
  ? Targets[K][1]
  : Targets[K][1] & { readonly static: Static; readonly private: Private }

type DecoratorOn<K extends AnnotationTarget, Static extends boolean = boolean, Private extends boolean = boolean> = (
  target: Targets[K][0],
  context: ContextOf<K, Static, Private>,
) => void

// `void` makes a marker; `any` does not.
type IsMarker<V> = 0 extends 1 & V ? false : [V] extends [void] ? true : false

type Args<V> = IsMarker<V> extends true ? [] : [value: V]

type Stored<V> = IsMarker<V> extends true ? true : V

type Annotator<
  A extends unknown[],
  S,
  K extends AnnotationTarget,
  Static extends boolean = boolean,
  Private extends boolean = boolean,
> = ((...args: A) => DecoratorOn<K, Static, Private>) & Annotation<S, K>

interface Repeatable {
  /** Collects every application's value, in source order, instead of refusing a second one. */
  readonly repeatable: true
}

interface Single {
  readonly repeatable?: false
}

// An accumulating annotation must say how two values combine.
type Policy<S> =
  | { readonly inherit?: 'nearest' | 'own'; readonly combine?: (outer: S, inner: S) => S }
  | { readonly inherit: 'accumulate'; readonly combine: (outer: S, inner: S) => S }

interface AnnotationFactory<K extends AnnotationTarget> {
  <V = void, Static extends boolean = boolean, Private extends boolean = boolean>(
    options: Repeatable & Policy<Stored<V>[]> & Members<Static, Private>,
  ): Annotator<Args<V>, Stored<V>[], K, Static, Private>
  <V = void, Static extends boolean = boolean, Private extends boolean = boolean>(
    options?: Single & Policy<Stored<V>> & Members<Static, Private>,
  ): Annotator<Args<V>, Stored<V>, K, Static, Private>
  <A extends unknown[], V, Static extends boolean = boolean, Private extends boolean = boolean>(
    transform: (...args: A) => V,
    options: Repeatable & Policy<V[]> & Members<Static, Private>,
  ): Annotator<A, V[], K, Static, Private>
  <A extends unknown[], V, Static extends boolean = boolean, Private extends boolean = boolean>(
    transform: (...args: A) => V,
    options?: Single & Policy<V> & Members<Static, Private>,
  ): Annotator<A, V, K, Static, Private>
}

type Transform = (...args: unknown[]) => unknown

interface FactoryOptions {
  readonly repeatable?: boolean
  readonly inherit?: 'nearest' | 'own' | 'accumulate'
  readonly combine?: (outer: unknown, inner: unknown) => unknown
  readonly static?: boolean
  readonly private?: boolean
}

// What one application stores: the transform's result, otherwise the argument, or `true` for a marker.
function valueFrom(transform: Transform | undefined, args: unknown[]): unknown {
  if (transform !== undefined) {
    return transform(...args)
  }

  return args.length === 0 ? true : args[0]
}

// A getter and a setter of one name are one member, so an annotation goes on one of them. `kHalf`
// records, per member, the half that carries it.
function claimHalf(context: ClassGetterDecoratorContext | ClassSetterDecoratorContext, kHalf: symbol): void {
  const owner = reflect.get<string>(context, kHalf, context.name, { static: context.static })
  if (owner !== undefined && owner !== context.kind) {
    const name = String(context.name)
    throw new ErrInvalidDecorator(
      errMessage(`Cannot apply an annotation to ${context.kind} "${name}": ${owner} "${name}" already carries it`)
        .solutions('Apply it to either the getter or the setter: the two are one member')
        .reference('@caffeinejs/di', ErrInvalidDecorator)
        .build(),
    )
  }

  reflect.annotate(context, kHalf, context.kind)
}

function build(
  targets: readonly AnnotationTarget[] | undefined,
  first?: Transform | FactoryOptions,
  second?: FactoryOptions,
): unknown {
  const transform = typeof first === 'function' ? first : undefined
  const settings = (typeof first === 'function' ? second : first) ?? {}
  const repeatable = settings.repeatable === true

  if (settings.inherit === 'accumulate' && typeof settings.combine !== 'function') {
    throw new ErrInvalidDecorator(
      errMessage('Cannot create an annotation that accumulates: it has no combine rule')
        .solutions('Pass combine(outer, inner) together with inherit: "accumulate"')
        .reference('@caffeinejs/di', ErrInvalidDecorator)
        .build(),
    )
  }

  const kHalf = Symbol('half')

  const factory: ((...args: unknown[]) => DecoratorOn<AnnotationTarget>) & Annotation<unknown, AnnotationTarget> = (
    ...args
  ) => {
    const value = valueFrom(transform, args)

    return (_target, context) => {
      if (context.kind === 'getter' || context.kind === 'setter') {
        claimHalf(context, kHalf)
      }

      if (repeatable) {
        const previous =
          context.kind === 'class'
            ? reflect.get(context, factory)
            : reflect.get(context, factory, context.name, { static: context.static })

        // Decorators apply innermost first: prepending keeps the order they are written in.
        reflect.annotate(context, factory, [value, ...((previous as unknown[] | undefined) ?? [])])
        return
      }

      // A first application may have stored `undefined`, which reads as absent.
      if (isWritten(context, factory)) {
        throw new ErrInvalidDecorator(
          errMessage(`Cannot apply an annotation twice to ${context.kind} "${String(context.name)}"`)
            .solutions('Create the annotation with { repeatable: true } to collect every value')
            .reference('@caffeinejs/di', ErrInvalidDecorator)
            .build(),
        )
      }

      reflect.annotate(context, factory, value)
    }
  }

  const options: AnnotationOptions = {
    targets,
    inherit: settings.inherit,
    combine: settings.combine,
    static: settings.static,
    private: settings.private,
  }
  Object.defineProperty(factory, kAnnotationOptions, { value: Object.freeze(options) })

  return factory
}

/** Creates an annotation that applies only to `targets`: anywhere else is a type error. */
function on<const T extends readonly [AnnotationTarget, ...AnnotationTarget[]]>(
  ...targets: T
): AnnotationFactory<T[number]> {
  return ((first?: Transform | FactoryOptions, second?: FactoryOptions) =>
    build(targets, first, second)) as AnnotationFactory<T[number]>
}

interface CreateAnnotation extends AnnotationFactory<AnnotationTarget> {
  readonly on: typeof on
}

/**
 * Creates an annotation: a decorator factory whose value {@link reflect} reads back, with the factory as the key.
 * Applying one twice to a target throws `ErrInvalidDecorator`, unless it is created with `{ repeatable: true }`.
 *
 * @example
 * ```ts
 * const Entity = createAnnotation.on('class')<{ table: string }>()
 * const Route = createAnnotation.on('method')((path: string) => ({ path }))
 *
 * @Entity({ table: 'users' })
 * class Users {
 *   @Route('/users')
 *   list() {}
 * }
 *
 * reflect.get(Users, Route, 'list') // { path: '/users' }
 * ```
 */
export const createAnnotation = Object.assign(
  (first?: Transform | FactoryOptions, second?: FactoryOptions) => build(undefined, first, second),
  { on },
) as CreateAnnotation
