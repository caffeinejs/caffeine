import type { ExecutionContext } from './context.js'

/** Opens the request scopes that request-scoped components live in. */
export interface RequestScopeManager {
  /**
   * Runs `fn` in a request scope, which ends when `fn` settles. Keep `fn` pending while a response still streams: a
   * request-scoped component no longer resolves after that.
   *
   * @throws ErrIllegalScopeState when a request scope is already open here.
   * @throws ErrInvalidContainerState when the container has not initialized.
   * @throws ErrNoContextStorage when the container has no context storage.
   */
  run<T>(fn: () => T | Promise<T>): Promise<T>

  /**
   * Calls `fn` in a new request scope and returns what it returns. The scope ends only when you call `end`: do so even
   * when `fn` throws, and handle the promise it may return.
   *
   * @param context - The slots the scope's frame starts from, the caller's by default.
   *
   * @throws ErrIllegalScopeState when a request scope is already open here.
   * @throws ErrInvalidContainerState when the container has not initialized.
   * @throws ErrNoContextStorage when the container has no context storage.
   */
  enter<T>(fn: (end: () => void | Promise<void>) => T, context?: ExecutionContext): T
}
