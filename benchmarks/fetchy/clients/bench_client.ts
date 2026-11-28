export interface BenchClient {
  name: string
  /** Sends the benchmark call with `signal` and resolves with the parsed response body. */
  request(signal: AbortSignal): Promise<unknown>
}
