/** The reasons of the rejections nothing handled while `work` ran. Node ends the process on one by default. */
export async function unhandledDuring(work: () => unknown): Promise<unknown[]> {
  const unhandled: unknown[] = []
  const track = (reason: unknown) => void unhandled.push(reason)
  process.on('unhandledRejection', track)
  try {
    await work()
    // Reported once the microtasks of the turn that rejected have run.
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    process.off('unhandledRejection', track)
  }

  return unhandled
}

/** A new Promise that rejects, typed as whatever a synchronous callback should have returned. */
export function rejects<T>(): T {
  return Promise.reject(new Error('lookup failed')) as unknown as T
}
