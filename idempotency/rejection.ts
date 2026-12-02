import { isPromise } from 'node:util/types'

// `value`, with the rejection of a Promise handled: for what a user's callback returned and nothing will await, or Node
// ends the process on it.
export function handled<T>(value: T): T {
  if (isPromise(value)) {
    value.catch(() => undefined)
  }

  return value
}
