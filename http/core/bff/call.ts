/** One downstream call, which must stop when `signal` aborts. */
export type Call<T> = (signal: AbortSignal) => Promise<T>
