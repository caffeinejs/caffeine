export function isPlainFunction(value: unknown): value is (...args: any[]) => unknown {
  // A class is a container key. Its `prototype` is the one that cannot be written: a function's can, and an arrow
  // function has none.
  return typeof value === 'function' && Object.getOwnPropertyDescriptor(value, 'prototype')?.writable !== false
}
