import { expect, it, vi } from 'vitest'

/**
 * Without a global `Symbol.metadata`, as on Node 24, tsc's decorator emit hands every decorator
 * `context.metadata === undefined`, and fetchy's registries are keyed by that object: the class fails to define. So
 * every entry point has to install the polyfill before a decorated class is evaluated, `./decorators` included. And it
 * has to install the registered symbol, the one di's polyfill and the SWC and Babel helpers use, so that whichever
 * loads first, they all agree.
 *
 * Nothing is imported statically, and the symbol is removed before the entry loads, so the decorators entry is the only
 * thing that can install it.
 */
it('installs the registered Symbol.metadata when only the decorators entry is loaded', async () => {
  const before = Object.getOwnPropertyDescriptor(Symbol, 'metadata')
  delete (Symbol as { metadata?: symbol }).metadata

  try {
    vi.resetModules()
    await import('../decorators/index.js')

    expect((Symbol as { metadata?: symbol }).metadata).toBe(Symbol.for('Symbol.metadata'))
  } finally {
    if (before) {
      Object.defineProperty(Symbol, 'metadata', before)
    } else {
      delete (Symbol as { metadata?: symbol }).metadata
    }
  }
})

// A runtime with native decorator metadata, or a library loaded first, already owns the symbol. Replaced, every class
// it decorated would keep its metadata under a key nothing reads any more.
it('keeps a Symbol.metadata that something else installed first', async () => {
  const before = Object.getOwnPropertyDescriptor(Symbol, 'metadata')
  const installed = Symbol('installed first')
  Object.defineProperty(Symbol, 'metadata', { value: installed, configurable: true, writable: true })

  try {
    vi.resetModules()
    await import('../polyfill.js')

    expect((Symbol as { metadata?: symbol }).metadata).toBe(installed)
  } finally {
    if (before) {
      Object.defineProperty(Symbol, 'metadata', before)
    } else {
      delete (Symbol as { metadata?: symbol }).metadata
    }
  }
})
