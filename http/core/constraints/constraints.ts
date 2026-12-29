/** What a {@link ConstraintStrategy} reads of a request. */
export interface ConstraintRequest {
  /** A request header by name, in any case; several lines of one name are joined with `, `. */
  header(name: string): string | undefined
}

export interface ConstraintStrategy<T = string> {
  /**
   * The name a route declares the constraint under, with `constraint(name, value)` or `@Constraint(name, value)`. The
   * default matcher takes a JavaScript identifier only, such as `tenant`.
   */
  readonly name: string

  /** Whether a route that declares no value for this constraint is excluded once a request derives one. */
  readonly mustMatchWhenDerived?: boolean

  /** Builds the per-value handler store the router indexes routes into. */
  storage(): ConstraintStorage<T>

  /** Rejects an unusable value while the route is registered. */
  validate?(value: unknown): void

  /** Reads the constraint value off the request, `undefined` when it carries none. A throw fails the request. */
  deriveConstraint(req: ConstraintRequest): T | undefined
}

/** The handler store a {@link ConstraintStrategy} keeps, one entry per distinct constraint value. */
export interface ConstraintStorage<T = string> {
  get(value: T): unknown
  set(value: T, handler: unknown): void
  del?(value: T): void
  empty?(): void
}
