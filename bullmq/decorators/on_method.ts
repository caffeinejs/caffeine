type Method<This, A extends unknown[], R> = (this: This, ...args: A) => R

/** A decorator for a public instance method that takes `A` and returns `R`. */
export type OnMethod<A extends unknown[], R> = <This>(
  target: Method<This, A, R>,
  context: ClassMethodDecoratorContext<This, Method<This, A, R>> & { readonly static: false; readonly private: false },
) => void
