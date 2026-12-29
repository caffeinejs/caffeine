/**
 * The label a transport gives every class whose methods it calls on a request. `Resilience()` refuses a retry, a
 * circuit breaker or a fallback on such a class unless an installed {@link ResilienceTransport} claims it.
 */
export const kEntrypoint = Symbol.for('@caffeinejs:entrypoint')

// The labels `Resilience()` finds request entrypoints by. A controller bound by hand may carry only the label the HTTP
// package serves it by, so that label counts too, read by its `Symbol.for` key without importing the HTTP package.
export const ENTRYPOINT_LABELS: readonly symbol[] = [kEntrypoint, Symbol.for('@caffeinejs/http:controller')]

/**
 * A transport's integration with the resilience annotations, which claims the entrypoint classes that carry its
 * `label`. Its feature binds a subclass with `.extends(ResilienceTransport)`, and must refuse the retries the transport
 * cannot replay.
 */
export abstract class ResilienceTransport {
  /** The label the transport gives its entrypoint classes, beside {@link kEntrypoint}. */
  abstract readonly label: symbol

  /**
   * Whether an error an entrypoint method throws is the client's own answer, such as a request for a missing record,
   * rather than a failing dependency. A retry, a circuit breaker and a fallback leave such an error alone.
   */
  abstract isClientError(error: unknown): boolean
}
