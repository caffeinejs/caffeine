export type Ctor<T = any, Arguments extends unknown[] = any[]> = new (...args: Arguments) => T

export type AbstractCtor<T = any, Arguments extends unknown[] = any[]> = abstract new (...args: Arguments) => T

/** Any class, an abstract one included. */
export type AnyClass = abstract new (...args: any[]) => any

/** A member name of `TClass`, for autocompletion. Any other name is accepted too. */
export type ClassMember<TClass extends AnyClass> = keyof InstanceType<TClass> | (string & {}) | (symbol & {})
